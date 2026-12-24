/**
 * An authenticated Omni message is good once. Its timestamp and opcode are
 * covered by the signature, so a captured frame cannot be given a fresh
 * timestamp or another opcode, and the same frame sent again inside the
 * freshness window is refused. The signature also names the network
 * (genesis hash), so a frame from another network does not verify.
 */

import { describe, expect, it, jest, mock } from "bun:test"
import { EventEmitter } from "events"
import forge from "node-forge"

jest.mock("src/utilities/logger", () => ({
    __esModule: true,
    default: {
        debug: jest.fn(),
        info: jest.fn(),
        warn: jest.fn(),
        warning: jest.fn(),
        error: jest.fn(),
        only: jest.fn(),
        custom: jest.fn(),
    },
}))

const OUR_GENESIS = "d5".repeat(32)
const OTHER_GENESIS = "e7".repeat(32)
const US = "0x" + "ab".repeat(32)
const sharedState: Record<string, unknown> = { genesisBlockHash: OUR_GENESIS, publicKeyHex: US }
jest.mock("src/utilities/sharedState", () => ({
    __esModule: true,
    default: { getInstance: () => sharedState },
    getSharedState: sharedState,
}))

const stakedKeys = new Set<string>()
mock.module("src/libs/peer/PeerManager", () => ({
    __esModule: true,
    default: {
        getInstance: () => ({
            isKnownValidator: (id: string) => stakedKeys.has(id.toLowerCase()),
        }),
    },
}))

const { PeerConnection } = await import("../transport/PeerConnection")
const { MessageFramer } = await import("../transport/MessageFramer")
const { SignatureVerifier } = await import("./verifier")
const { ReplayCache } = await import("./replayCache")
const { timestampedSignedData } = await import("./signedData")
const { SignatureAlgorithm, SignatureMode } = await import("./types")
const { OmniOpcode } = await import("../protocol/opcodes")

class FakeSocket extends EventEmitter {
    remoteAddress = "10.0.0.9"
    remotePort = 40000
    writable = true
    written: Buffer[] = []
    setNoDelay() {}
    setKeepAlive() {}
    write(buf: Buffer, cb?: (e?: Error) => void) {
        this.written.push(buf)
        cb?.()
        return true
    }
    end() {}
    destroy() {}
}

const keys = () => {
    const pair = forge.pki.ed25519.generateKeyPair()
    return {
        publicKey: Buffer.from(pair.publicKey),
        privateKey: Buffer.from(pair.privateKey),
    }
}

/** What the real sender writes on the wire for one authenticated request. */
async function sentFrame(opcode = OmniOpcode.NODE_CALL, payload = Buffer.from("hello"), to = US) {
    const socket = new FakeSocket()
    const conn = new PeerConnection(to, "", socket as any)
    ;(conn as any)._state = 11 // READY
    const { publicKey, privateKey } = keys()
    conn.sendAuthenticated(opcode, payload, privateKey, publicKey, { timeout: 20 }).catch(
        () => undefined,
    )
    await new Promise(r => setTimeout(r, 1))
    const framer = new MessageFramer()
    framer.addData(socket.written[0])
    return framer.extractMessage()!
}

function signedFrame(
    keyPair: { publicKey: Buffer; privateKey: Buffer },
    timestamp: number,
    payload: Buffer,
    sequence: number,
    opcode = OmniOpcode.PROTO_PING,
) {
    const header = { version: 1, opcode, sequence, payloadLength: payload.length }
    const signedData = timestampedSignedData(
        OUR_GENESIS,
        US,
        opcode,
        sequence,
        timestamp,
        payload,
    )
    const signature = Buffer.from(
        forge.pki.ed25519.sign({
            message: signedData,
            privateKey: keyPair.privateKey,
        }),
    )
    return {
        header,
        payload,
        auth: {
            algorithm: SignatureAlgorithm.ED25519,
            signatureMode: SignatureMode.SIGN_TIMESTAMPED_PAYLOAD_HASH,
            timestamp,
            identity: keyPair.publicKey,
            signature,
        },
    }
}

const verify = (m: any) => SignatureVerifier.verify(m.auth, m.header, m.payload, true)

describe("Omni auth replay", () => {
    it("hashes a payload to the same Keccak-256 as before", async () => {
        const { payloadHash } = await import("./signedData")
        const { keccak_256 } = await import("@noble/hashes/sha3.js")
        for (const size of [0, 1, 135, 136, 137, 200_000]) {
            const payload = Buffer.alloc(size, 7)
            expect(payloadHash(payload).equals(Buffer.from(keccak_256(payload)))).toBe(true)
        }
    })

    it("accepts a frame from the real sender once", async () => {
        const m = await sentFrame()
        expect((await verify(m)).valid).toBe(true)
    })

    it("refuses the same frame a second time", async () => {
        const m = await sentFrame()
        expect((await verify(m)).valid).toBe(true)
        const again = await verify(m)
        expect(again.valid).toBe(false)
        expect(again.error).toMatch(/replay/i)
    })

    it("refuses a captured frame given a fresh timestamp", async () => {
        const m = await sentFrame()
        const moved = { ...m, auth: { ...m.auth, timestamp: m.auth.timestamp + 1 } }
        expect((await verify(moved)).valid).toBe(false)
    })

    it("refuses a captured frame replayed under another opcode", async () => {
        const m = await sentFrame(OmniOpcode.NODE_CALL)
        const other = { ...m, header: { ...m.header, opcode: OmniOpcode.PROTO_PING } }
        expect((await verify(other)).valid).toBe(false)
    })

    it("refuses the old signature modes that leave the timestamp unsigned", async () => {
        const m = await sentFrame()
        for (const mode of [
            SignatureMode.SIGN_FULL_PAYLOAD,
            SignatureMode.SIGN_MESSAGE_ID_PAYLOAD_HASH,
        ]) {
            const legacy = { ...m, auth: { ...m.auth, signatureMode: mode } }
            const result = await verify(legacy)
            expect(result.valid).toBe(false)
            expect(result.error).toMatch(/timestamp/i)
        }
    })
})

describe("Omni auth replay cache under a flood of free keys", () => {
    it("still takes a staked validator's frame once every sender slot is held, and only once", async () => {
        const verifier = SignatureVerifier as any
        const real = verifier.replayCache
        verifier.replayCache = new ReplayCache(5 * 60_000, 100, 1)
        try {
            expect((await verify(await sentFrame())).valid).toBe(true)
            const outsider = await verify(await sentFrame())
            expect(outsider.valid).toBe(false)
            expect(outsider.error).toMatch(/full/i)

            const m = await sentFrame()
            stakedKeys.add("0x" + m.auth!.identity.toString("hex"))
            expect((await verify(m)).valid).toBe(true)
            const again = await verify(m)
            expect(again.valid).toBe(false)
            expect(again.error).toMatch(/replay/i)
        } finally {
            verifier.replayCache = real
            stakedKeys.clear()
        }
    })

    it("admits concurrent same-millisecond frames from a key after future-dated traffic from other keys", async () => {
        const verifier = SignatureVerifier as any
        const real = verifier.replayCache
        verifier.replayCache = new ReplayCache(5 * 60_000, 4, 4, 8)
        try {
            const now = Date.now()
            const other = keys()
            const peer = keys()
            stakedKeys.add("0x" + peer.publicKey.toString("hex"))

            for (let i = 0; i < 20; i++) {
                const f = signedFrame(other, now + 290_000 + i, Buffer.from(`f-${i}`), i + 1)
                expect((await verify(f)).valid).toBe(true)
            }

            const first = signedFrame(peer, now, Buffer.from("p-1"), 101)
            const second = signedFrame(peer, now, Buffer.from("p-2"), 102)
            const earlier = signedFrame(peer, now - 5, Buffer.from("p-0"), 100)
            expect((await verify(first)).valid).toBe(true)
            expect((await verify(second)).valid).toBe(true)
            expect((await verify(earlier)).valid).toBe(true)

            const replay = await verify(first)
            expect(replay.valid).toBe(false)
            expect(replay.error).toMatch(/replay/i)
        } finally {
            verifier.replayCache = real
            stakedKeys.clear()
        }
    })
})

describe("Omni auth network binding", () => {
    it("refuses a frame signed on another network", async () => {
        sharedState.genesisBlockHash = OTHER_GENESIS
        const m = await sentFrame()
        sharedState.genesisBlockHash = OUR_GENESIS
        const result = await verify(m)
        expect(result.valid).toBe(false)
    })

    it("refuses a frame sent to another node", async () => {
        const m = await sentFrame(OmniOpcode.NODE_CALL, Buffer.from("hello"), "0x" + "0f".repeat(32))
        const result = await verify(m)
        expect(result.valid).toBe(false)
        expect(result.error).toMatch(/signature/i)
    })

    it("accepts a frame sent to us under another spelling of our identity", async () => {
        const m = await sentFrame(OmniOpcode.NODE_CALL, Buffer.from("hello"), US.slice(2).toUpperCase())
        expect((await verify(m)).valid).toBe(true)
    })

    it("refuses to verify before the node knows its own identity", async () => {
        const m = await sentFrame()
        sharedState.publicKeyHex = null
        try {
            expect((await verify(m)).valid).toBe(false)
        } finally {
            sharedState.publicKeyHex = US
        }
    })

    it("refuses to verify before the node knows its network", async () => {
        const m = await sentFrame()
        sharedState.genesisBlockHash = null
        try {
            expect((await verify(m)).valid).toBe(false)
        } finally {
            sharedState.genesisBlockHash = OUR_GENESIS
        }
    })
})

describe("ReplayCache", () => {
    const WINDOW = 1000

    it("forgets entries once their timestamp is out of the window", () => {
        const cache = new ReplayCache(WINDOW, 10)
        expect(cache.admit("a", "d1", 1000, 1000)).toBe("admitted")
        expect(cache.admit("a", "d1", 1000, 1500)).toBe("replayed")
        // Out of the window the verifier refuses the timestamp itself.
        cache.admit("a", "d2", 2600, 2600)
        expect(cache.size).toBe(1)
        expect(cache.senders).toBe(1)
    })

    it("stays bounded and refuses what it had to forget early", () => {
        const cache = new ReplayCache(WINDOW, 3)
        for (let i = 0; i < 5; i++) {
            expect(cache.admit("a", `d${i}`, 1000 + i, 1000 + i)).toBe("admitted")
        }
        expect(cache.size).toBe(3)
        // d0 and d1 were evicted early: a replay of either is still refused.
        expect(cache.admit("a", "d0", 1000, 1010)).toBe("replayed")
        expect(cache.admit("a", "d1", 1001, 1010)).toBe("replayed")
        // Another identity is not affected by a's evictions.
        expect(cache.admit("b", "d0", 1000, 1010)).toBe("admitted")
        // a's fresh traffic still passes.
        expect(cache.admit("a", "d9", 1010, 1010)).toBe("admitted")
    })

    it("still refuses a replay of an early-evicted frame when every sender slot is taken", () => {
        const cache = new ReplayCache(WINDOW, 1, 2)
        expect(cache.admit("a", "da", 1000, 1000)).toBe("admitted")
        expect(cache.admit("a", "da2", 1001, 1001)).toBe("admitted")
        expect(cache.admit("b", "db", 1001, 1001)).toBe("admitted")
        // A third sender would need a slot while a's floor and b's entry are live:
        // refused, not made room for by dropping a live record.
        expect(cache.admit("c", "dc", 1002, 1002)).toBe("full")
        expect(cache.admit("a", "da", 1000, 1010)).toBe("replayed")
        expect(cache.admit("a", "da2", 1001, 1010)).toBe("replayed")
        expect(cache.admit("b", "db", 1001, 1010)).toBe("replayed")
        expect(cache.admit("a", "dn", 1005, 1010)).toBe("admitted")
    })

    it("lets no sender's future timestamps block another sender's fresh message", () => {
        const cache = new ReplayCache(WINDOW, 2, 4)
        expect(cache.admit("honest", "h1", 1000, 1000)).toBe("admitted")
        // Many identities, each dated as far ahead as the verifier allows.
        for (let i = 0; i < 20; i++) {
            cache.admit(`attacker${i}`, `x${i}`, 1001 + i + WINDOW, 1001 + i)
        }
        expect(cache.admit("honest", "h2", 1030, 1030)).toBe("admitted")
        // The early-evicted honest frame is still refused.
        expect(cache.admit("honest", "h1", 1000, 1030)).toBe("replayed")
        // So is every attacker frame that made it in.
        expect(cache.admit("attacker0", "x0", 1001 + WINDOW, 1030)).toBe("replayed")
    })

    it("never refuses a reserved sender for room, and keeps its records", () => {
        const cache = new ReplayCache(WINDOW, 10, 1)
        expect(cache.admit("free", "df", 1000, 1000)).toBe("admitted")
        expect(cache.admit("validator", "dv", 1001, 1001)).toBe("full")
        expect(cache.admit("validator", "dv", 1001, 1001, true)).toBe("admitted")
        expect(cache.admit("validator", "dv", 1001, 1002, true)).toBe("replayed")
        expect(cache.senders).toBe(2)
    })

    it("frees a sender slot once that sender's records leave the window", () => {
        const cache = new ReplayCache(WINDOW, 1, 1)
        expect(cache.admit("a", "da", 1000 + WINDOW, 1000)).toBe("admitted")
        expect(cache.admit("b", "db", 1001, 1001)).toBe("full")
        // a's future-dated record lives until its own timestamp leaves the
        // window, then b gets the slot.
        expect(cache.admit("b", "db", 2000, 2000 + WINDOW)).toBe("full")
        expect(cache.admit("b", "db", 2001 + WINDOW, 2001 + WINDOW)).toBe("admitted")
        expect(cache.senders).toBe(1)
    })

    it("frees an expired sender's slot even behind a future-dated record", () => {
        const cache = new ReplayCache(WINDOW, 10, 2)
        expect(cache.admit("a", "da", 2000, 1000)).toBe("admitted")
        expect(cache.admit("b", "db", 1000, 1001)).toBe("admitted")
        // b's record left the window; a's, admitted before it, has not.
        expect(cache.admit("c", "dc", 2001, 2001)).toBe("admitted")
        expect(cache.admit("a", "da", 2000, 2001)).toBe("replayed")
        expect(cache.senders).toBe(2)
    })

    it("frees an expired floor's slot even behind a later-expiring floor", () => {
        const cache = new ReplayCache(WINDOW, 1, 3)
        expect(cache.admit("a", "da", 2000, 1000)).toBe("admitted")
        expect(cache.admit("b", "db", 1001, 1001)).toBe("admitted")
        expect(cache.admit("c", "dc", 1002, 1002)).toBe("admitted")
        // Whatever the evictions left as floors, b's own record is out of the
        // window here, so its slot is free.
        expect(cache.admit("d", "dd", 2002, 2002)).toBe("admitted")
        expect(cache.admit("a", "da", 2000, 2002)).toBe("replayed")
        expect(cache.admit("c", "dc", 1002, 2002)).toBe("replayed")
    })

    it("never drops a live record however the timestamps arrive", () => {
        const cache = new ReplayCache(WINDOW, 8, 6)
        const live: Array<[string, string, number]> = []
        let now = 10_000
        // Timestamps anywhere in [now - WINDOW, now + WINDOW], out of order.
        for (let i = 0; i < 400; i++) {
            now += 3
            const ts = now - WINDOW + ((i * 7919) % (2 * WINDOW + 1))
            const id = `s${i % 9}`
            if (cache.admit(id, `m${i}`, ts, now) === "admitted") live.push([id, `m${i}`, ts])
            for (const [lid, digest, lts] of live) {
                if (lts >= now - WINDOW) expect(cache.admit(lid, digest, lts, now)).toBe("replayed")
            }
            expect(cache.size).toBeLessThanOrEqual(6 * 2 * 8)
            expect(cache.senders).toBeLessThanOrEqual(6)
        }
    })

    it("isolates each sender's entries and floor from future-dated entries of other keys", () => {
        const cache = new ReplayCache(WINDOW, 4, 4, 8)
        const now = 10_000

        // Fill other keys with future-dated entries well past the per-sender bound.
        for (let k = 0; k < 4; k++) {
            for (let i = 0; i < 12; i++) {
                cache.admit(`other-${k}`, `x-${k}-${i}`, now + WINDOW - 1, now)
            }
        }

        // Both a reserved sender and an active unreserved sender keep their own present state.
        expect(cache.admit("peer", "p1", now, now, true)).toBe("admitted")
        expect(cache.admit("peer", "p2", now, now, true)).toBe("admitted")
        expect(cache.admit("peer", "p0", now - 5, now, true)).toBe("admitted")
        expect(cache.admit("other-0", "o1", now, now)).toBe("replayed") // other-0 overflowed its own future cap
        // Replays from every sender remain refused.
        expect(cache.admit("peer", "p1", now, now, true)).toBe("replayed")
        expect(cache.admit("peer", "p2", now, now, true)).toBe("replayed")
        expect(cache.admit("other-0", "x-0-0", now + WINDOW - 1, now)).toBe("replayed")
        expect(cache.admit("other-0", "x-0-11", now + WINDOW - 1, now)).toBe("replayed")
    })

    it("isolates an active unreserved sender from other keys' future-dated entries", () => {
        const cache = new ReplayCache(WINDOW, 4, 5)
        const now = 10_000

        expect(cache.admit("active", "a1", now, now)).toBe("admitted")
        for (let k = 0; k < 4; k++) {
            for (let i = 0; i < 12; i++) {
                cache.admit(`other-${k}`, `x-${k}-${i}`, now + WINDOW - 1, now)
            }
        }

        expect(cache.admit("active", "a2", now, now)).toBe("admitted")
        expect(cache.admit("active", "a0", now - 5, now)).toBe("admitted")
        expect(cache.admit("active", "a1", now, now)).toBe("replayed")
    })

    it("does not count future-dated entries toward eviction of a sender's present entries", () => {
        const cache = new ReplayCache(WINDOW, 3, 4)
        const now = 10_000

        for (let i = 0; i < 3; i++) {
            expect(cache.admit("a", `f${i}`, now + WINDOW - 1, now)).toBe("admitted")
        }
        // Present entries use their own per-sender cap and are not evicted by future ones.
        expect(cache.admit("a", "p1", now, now)).toBe("admitted")
        expect(cache.admit("a", "p2", now, now)).toBe("admitted")
        expect(cache.admit("a", "p0", now - 2, now)).toBe("admitted")
        // Every recorded present and future digest is still refused on replay.
        expect(cache.admit("a", "p1", now, now)).toBe("replayed")
        expect(cache.admit("a", "f0", now + WINDOW - 1, now)).toBe("replayed")
    })

    it("keeps tracked keys and entries bounded across many keys while keeping reserved keys admitted", () => {
        const cache = new ReplayCache(WINDOW, 4, 5, 8)
        const now = 10_000

        let refusedFull = 0
        for (let k = 0; k < 40; k++) {
            for (let i = 0; i < 10; i++) {
                const ts = i % 2 === 0 ? now + i : now + WINDOW - 1
                const res = cache.admit(`key-${k}`, `d-${k}-${i}`, ts, now)
                if (res === "full") refusedFull++
            }
        }

        expect(refusedFull).toBeGreaterThan(0)
        expect(cache.senders).toBe(5)
        expect(cache.size).toBeLessThanOrEqual(5 * 2 * 4)

        // Reserved keys remain admitted with their own bound even when unreserved slots are full.
        for (let i = 0; i < 8; i++) {
            expect(cache.admit("validator", `v-${i}`, now, now, true)).toBe("admitted")
        }
        expect(cache.senders).toBe(6)
        expect(cache.admit("validator", "v-0", now, now, true)).toBe("replayed")
        expect(cache.admit("new-unreserved", "u-0", now, now, false)).toBe("full")

        // Promoting an existing unreserved sender to reserved releases its unreserved slot.
        expect(cache.admit("key-0", "promoted", now + WINDOW, now, true)).toBe("admitted")
        expect(cache.admit("new-unreserved", "u-0", now, now, false)).toBe("admitted")
        expect(cache.senders).toBe(7)
        expect(cache.admit("still-full", "u-1", now, now, false)).toBe("full")

        // Once the window passes, expired senders and entries are released.
        const later = now + 2 * WINDOW + 1
        expect(cache.admit("fresh", "m0", later, later)).toBe("admitted")
        expect(cache.senders).toBe(1)
        expect(cache.size).toBe(1)
    })
})
