/**
 * Verifies peer address-change verification, per-key address-change rate
 * limiting, and per-host stored peer bounds across hello, hello reply,
 * peer list merge, and direct peer additions.
 */

import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from "bun:test"
import { mockCore } from "src/utilities/testSupport/coreMocks"
import { mockHelloDeps } from "./testSupport/helloMocks"

const OUR_KEY = "0x" + "aa".repeat(32)
const GENESIS = "d5".repeat(32)
const VALIDATOR = "0x" + "f1".repeat(32)

const sharedState: Record<string, unknown> = {
    publicKeyHex: OUR_KEY,
    signingAlgorithm: "ed25519",
    exposedUrl: "http://us.example:53550",
    lastBlockNumber: 100,
    lastBlockHash: "h100",
    syncStatus: true,
    genesisBlockHash: GENESIS,
    getConsensusTime: () => 10,
    markPeerOmniCapable: () => {},
    forgetPeerOmni: () => {},
}

mockCore(sharedState)
mockHelloDeps()

const validators: { address: string; connection_url: string | null }[] = []
mock.module("src/libs/blockchain/gcr/gcr", () => ({
    __esModule: true,
    default: { getGCRValidatorsAtBlockOrThrow: async () => validators },
}))

const { default: peerManagerClass } = await import("./PeerManager")
const { Peer: peerClass } = await import("./index")
const { manageHelloPeer } = await import("src/libs/network/manageHelloPeer")
const slots = await import("./helloBackSlots")
const { __resetPeerHostAddresses, rememberPeerHostAddress } = await import("./peerHostAddress")
const {
    ADDRESS_CHANGE_MAX_PER_WINDOW,
    MAX_ADDRESS_HISTORY_ENTRIES,
    ADDRESS_CHANGE_RATE_LIMITED,
    ADDRESS_CHANGE_UNVERIFIED,
    ADDRESS_CHANGE_WINDOW_MS,
    PEER_HOST_FULL,
    PEERS_PER_HOST_MAX,
    peerDestinationHost,
} = await import("./peerTableLimits")

type PendingDial = { identity: string; url: string; finish: () => void }
let inFlight: PendingDial[] = []
let started: PendingDial[] = []
let seq = 0
let clockMs = 1_700_000_000_000
let clockSpy: ReturnType<typeof spyOn> | undefined

const freshKey = () => "0x" + (++seq).toString(16).padStart(64, "0")
const settle = () => new Promise(resolve => setTimeout(resolve, 0))

function helloFrom(identity: string, url: string): any {
    return {
        url,
        publicKey: identity,
        signature: { type: "ed25519", data: "cc".repeat(64) },
        syncData: { status: true, block: 100, block_hash: "h100" },
        genesisHash: GENESIS,
    }
}

function signedReply(identity: string, url: string): any {
    return {
        result: 200,
        response: true,
        require_reply: false,
        extra: {
            msg: "Peer connected",
            identity,
            url,
            signature: { type: "ed25519", data: "cc".repeat(64) },
            genesisHash: GENESIS,
        },
    }
}

function seed(identity: string, url: string) {
    const peer = new peerClass(url, identity)
    peer.sync = { status: true, block: 100, block_hash: "h100" }
    peer.status = { online: true, ready: true, timestamp: Date.now() }
    const res = peerManagerClass.getInstance().addPeer(peer, true, true)
    expect(res[0]).toBe(true)
}

function finishAllDials() {
    for (const d of inFlight) d.finish()
    inFlight = []
}

beforeEach(async () => {
    finishAllDials()
    await settle()
    started = []
    clockMs = 1_700_000_000_000
    clockSpy = spyOn(Date, "now").mockImplementation(() => clockMs)
    validators.length = 0
    validators.push({ address: VALIDATOR, connection_url: "http://val.example:53550" })

    const manager = peerManagerClass.getInstance() as any
    for (const peer of manager.getPeers()) manager.removeOnlinePeer(peer.identity)
    for (const identity of Object.keys(manager.getOfflinePeers())) {
        manager.removeOfflinePeer(identity)
    }
    manager.resetAddressChanges()
    manager.setValidatorKeys([VALIDATOR])
    seed(OUR_KEY, sharedState.exposedUrl as string)

    ;(peerManagerClass as any).sayHelloToPeer = (peer: InstanceType<typeof peerClass>) =>
        new Promise<string>(resolve => {
            const dial: PendingDial = {
                identity: peer.identity,
                url: peer.connection.string,
                finish: () => resolve("unreachable"),
            }
            inFlight.push(dial)
            started.push(dial)
        })
})

afterEach(async () => {
    finishAllDials()
    await settle()
    clockSpy?.mockRestore()
    __resetPeerHostAddresses()
})

describe("peer address change verification", () => {
    it("keeps dialing the verified address until the new address answers for the same key", async () => {
        const key = freshKey()
        const oldUrl = "http://203.0.113.10:53550"
        const newUrl = "http://new-host.example:53550"
        seed(key, oldUrl)

        const reply = await manageHelloPeer(helloFrom(key, newUrl), key)
        expect(reply.result).toBe(200)

        const manager = peerManagerClass.getInstance()
        expect(manager.getPeer(key)?.connection.string).toBe(oldUrl)
        expect(started.map(d => [d.identity, d.url])).toEqual([[key, newUrl]])

        // A failing, unsigned, invalid, or unauthenticated-409 probe to the new URL
        // leaves the peer online at its verified address.
        await peerManagerClass.helloPeerCallback(
            { result: 504, response: false, require_reply: false, extra: {} } as any,
            new peerClass(newUrl, key),
            "nonce",
        )
        expect(manager.getPeer(key)?.connection.string).toBe(oldUrl)
        expect(manager.getOfflinePeer(key)).toBeUndefined()

        await peerManagerClass.helloPeerCallback(
            { result: 409, response: false, require_reply: false, extra: {} } as any,
            new peerClass(newUrl, key),
            "nonce",
        )
        expect(manager.getPeer(key)?.connection.string).toBe(oldUrl)

        await peerManagerClass.helloPeerCallback(
            { result: 200, response: true, require_reply: false, extra: { genesisHash: GENESIS } } as any,
            new peerClass(newUrl, key),
            "nonce",
        )
        expect(manager.getPeer(key)?.connection.string).toBe(oldUrl)

        await peerManagerClass.helloPeerCallback(
            {
                result: 200,
                response: true,
                require_reply: false,
                extra: {
                    identity: freshKey(),
                    url: newUrl,
                    signature: { type: "ed25519", data: "cc".repeat(64) },
                    genesisHash: GENESIS,
                },
            } as any,
            new peerClass(newUrl, key),
            "nonce",
        )
        expect(manager.getPeer(key)?.connection.string).toBe(oldUrl)

        // Only a verified reply from the new address for the same key updates the stored URL.
        const { verdict } = await peerManagerClass.helloPeerCallback(
            signedReply(key, newUrl),
            new peerClass(newUrl, key),
            "nonce",
        )
        expect(verdict).toBe("verified")
        expect(manager.getPeer(key)?.connection.string).toBe(newUrl)
    })

    it("requires the local genesis before replacing an online or offline address", async () => {
        const manager = peerManagerClass.getInstance()
        const key = freshKey()
        const original = "http://original.example"
        const candidate = "http://candidate.example"
        seed(key, original)

        for (const offline of [false, true]) {
            if (offline) peerManagerClass.markPeerOffline(manager.getPeer(key))
            for (const genesisHash of [undefined, "00".repeat(32)]) {
                const reply = signedReply(key, candidate)
                reply.extra.genesisHash = genesisHash
                await peerManagerClass.helloPeerCallback(reply, new peerClass(candidate, key), "nonce")
                const retained = offline ? manager.getOfflinePeer(key) : manager.getPeer(key)
                expect(retained?.connection.string).toBe(original)
            }
        }
    })

    it("refuses unverified address changes in direct addPeer calls for online and offline peers", () => {
        const manager = peerManagerClass.getInstance()
        const key = freshKey()
        const oldUrl = "http://203.0.113.11:53550"
        const newUrl = "http://unverified.example:53550"
        seed(key, oldUrl)

        expect(manager.addPeer(new peerClass(newUrl, key), true, false)).toEqual([
            false,
            ADDRESS_CHANGE_UNVERIFIED,
        ])
        expect(manager.getPeer(key)?.connection.string).toBe(oldUrl)

        peerManagerClass.markPeerOffline(manager.getPeer(key))
        expect(manager.getPeer(key)).toBeUndefined()
        expect(manager.addPeer(new peerClass(newUrl, key), false, false)).toEqual([
            false,
            ADDRESS_CHANGE_UNVERIFIED,
        ])
        expect(manager.getPeer(key)).toBeUndefined()
        expect(manager.getOfflinePeer(key)?.connection.string).toBe(oldUrl)
    })

    it("slots known non-validator address-change verification hellos while allowing staked validators", async () => {
        // Fill every stranger slot.
        for (let i = 0; i < slots.MAX_PENDING_STRANGER_HELLOS; i++) {
            const k = freshKey()
            const res = await manageHelloPeer(
                helloFrom(k, `http://198.51.100.${i + 1}:53550`),
                k,
            )
            expect(res.result).toBe(200)
        }
        expect(slots.pendingStrangerHellos()).toBe(slots.MAX_PENDING_STRANGER_HELLOS)

        const unstaked = freshKey()
        const oldUrl = "http://203.0.113.20:53550"
        seed(unstaked, oldUrl)
        seed(VALIDATOR, "http://val-old.example:53550")

        const blocked = await manageHelloPeer(
            helloFrom(unstaked, "http://unstaked-new.example:53550"),
            unstaked,
        )
        expect(blocked.result).toBe(400)
        expect((blocked.extra as any).msg).toContain("Too many peers being verified")
        expect(peerManagerClass.getInstance().getPeer(unstaked)?.connection.string).toBe(oldUrl)
        expect(started.some(d => d.identity === unstaked)).toBe(false)

        const valReply = await manageHelloPeer(
            helloFrom(VALIDATOR, "http://val-new.example:53550"),
            VALIDATOR,
        )
        expect(valReply.result).toBe(200)
        expect(started.some(d => d.identity === VALIDATOR && d.url === "http://val-new.example:53550")).toBe(true)
    })
})

describe("per-key address change rate limiting", () => {
    it("bounds address changes per key within the window across hello, hello reply, and case variants", async () => {
        const manager = peerManagerClass.getInstance()
        const key = freshKey()
        const baseUrl = "http://203.0.113.30:53550"
        seed(key, baseUrl)

        for (let i = 1; i <= ADDRESS_CHANGE_MAX_PER_WINDOW; i++) {
            const nextUrl = `http://move-${i}.example:53550`
            const reply = await manageHelloPeer(helloFrom(key, nextUrl), key)
            expect(reply.result).toBe(200)
            finishAllDials()
            await settle()

            const { verdict } = await peerManagerClass.helloPeerCallback(
                signedReply(key, nextUrl),
                new peerClass(nextUrl, key),
                "nonce",
            )
            expect(verdict).toBe("verified")
            expect(manager.getPeer(key)?.connection.string).toBe(nextUrl)
        }

        const latestUrl = `http://move-${ADDRESS_CHANGE_MAX_PER_WINDOW}.example:53550`
        const dialsBefore = started.length

        // Next change via manageHelloPeer (including upper-case key spelling) is refused without dialing.
        const upperKey = "0x" + key.slice(2).toUpperCase()
        const limited = await manageHelloPeer(
            helloFrom(upperKey, "http://move-extra.example:53550"),
            upperKey,
        )
        expect(limited.result).toBe(429)
        expect((limited.extra as any).msg).toContain(ADDRESS_CHANGE_RATE_LIMITED)
        expect(started).toHaveLength(dialsBefore)
        expect(manager.getPeer(key)?.connection.string).toBe(latestUrl)

        // Direct verified hello reply is also refused by the same policy check.
        await peerManagerClass.helloPeerCallback(
            signedReply(key, "http://move-direct.example:53550"),
            new peerClass("http://move-direct.example:53550", key),
            "nonce",
        )
        expect(manager.getPeer(key)?.connection.string).toBe(latestUrl)

        // Same-origin keepalive hello still succeeds while rate-limited.
        const keepalive = await manageHelloPeer(helloFrom(key, latestUrl), key)
        expect(keepalive.result).toBe(200)

        // After the window elapses, the key may change its address again.
        clockMs += ADDRESS_CHANGE_WINDOW_MS
        const afterWindowUrl = "http://move-after.example:53550"
        const allowed = await manageHelloPeer(helloFrom(key, afterWindowUrl), key)
        expect(allowed.result).toBe(200)
        expect(started.at(-1)).toMatchObject({ identity: key, url: afterWindowUrl })
    })

    it("keeps live histories at capacity and reclaims expired changes", () => {
        const manager = peerManagerClass.getInstance()
        const original = "http://original.example"
        const candidate = "http://candidate.example"
        for (let i = 0; i < MAX_ADDRESS_HISTORY_ENTRIES; i++) {
            const key = freshKey()
            seed(key, original)
            manager.recordAddressChange(key, candidate, false)
            manager.removeOnlinePeer(key)
        }
        const key = freshKey()
        seed(key, original)
        const move = new peerClass(candidate, key)
        expect(manager.canAddPeer(move)).toEqual([false, ADDRESS_CHANGE_RATE_LIMITED])
        expect(manager.addPeer(move, true, true)).toEqual([false, ADDRESS_CHANGE_RATE_LIMITED])
        expect(manager.getPeer(key)?.connection.string).toBe(original)
        clockMs += ADDRESS_CHANGE_WINDOW_MS
        expect(manager.canAddPeer(move)[0]).toBe(true)
        expect(manager.addPeer(move, true, true)[0]).toBe(true)
    })

    it("counts failed address-change attempts and retains history after offline/drop", async () => {
        const manager = peerManagerClass.getInstance()
        const key = freshKey()
        const baseUrl = "http://203.0.113.31:53550"
        seed(key, baseUrl)

        for (let i = 1; i <= ADDRESS_CHANGE_MAX_PER_WINDOW; i++) {
            const reply = await manageHelloPeer(
                helloFrom(key, `http://unreachable-${i}.example:53550`),
                key,
            )
            expect(reply.result).toBe(200)
            finishAllDials()
            await settle()
        }

        // Dropping the peer via wrong genesis does not reset its rate-limit history.
        const wrongGenesis = await manageHelloPeer(
            { ...helloFrom(key, baseUrl), genesisHash: "00".repeat(32) },
            key,
        )
        expect(wrongGenesis.result).toBe(409)
        expect(manager.getPeer(key)).toBeUndefined()

        const dialsBefore = started.length
        const rejoinNewUrl = await manageHelloPeer(
            helloFrom(key, "http://rejoin-new.example:53550"),
            key,
        )
        expect(rejoinNewUrl.result).toBe(429)
        expect(started).toHaveLength(dialsBefore)
    })
})

describe("per-host stored peer bound", () => {
    it("normalizes destination host across case, trailing dots, IPv6, and IPv4-mapped IPv6", () => {
        expect(peerDestinationHost(new URL("http://Example.COM.:53550"))).toBe("example.com")
        expect(peerDestinationHost(new URL("http://[::ffff:198.51.100.9]:10001"))).toBe("198.51.100.9")
        expect(peerDestinationHost(new URL("http://198.51.100.9:10002"))).toBe("198.51.100.9")
    })

    it("bounds stored non-validator peers per destination host across all write paths while admitting staked validators", async () => {
        const manager = peerManagerClass.getInstance()
        const host = "198.51.100.50"
        const storedKeys: string[] = []

        for (let i = 0; i < PEERS_PER_HOST_MAX; i++) {
            const k = freshKey()
            storedKeys.push(k)
            seed(k, `http://${host}:${10_000 + i}`)
        }

        // Direct addPeer / hello reply refuses an extra non-validator on the same host (including IPv4-mapped IPv6).
        const extraA = freshKey()
        expect(manager.addPeer(new peerClass(`http://${host}:19999`, extraA), true, true)).toEqual([
            false,
            PEER_HOST_FULL,
        ])
        expect(
            manager.addPeer(new peerClass(`http://[::ffff:${host}]:19998`, extraA), true, true),
        ).toEqual([false, PEER_HOST_FULL])

        // Inbound hello from a stranger on the full host is refused without dialing.
        const dialsBefore = started.length
        const strangerReply = await manageHelloPeer(
            helloFrom(extraA, `http://${host}:19997`),
            extraA,
        )
        expect(strangerReply.result).toBe(400)
        expect((strangerReply.extra as any).msg).toContain(PEER_HOST_FULL)
        expect(started).toHaveLength(dialsBefore)

        // Known peer on another host attempting to move onto the full host is refused without dialing.
        const mover = freshKey()
        const moverOldUrl = "http://203.0.113.80:53550"
        seed(mover, moverOldUrl)
        const moveReply = await manageHelloPeer(
            helloFrom(mover, `http://${host}:19996`),
            mover,
        )
        expect(moveReply.result).toBe(400)
        expect((moveReply.extra as any).msg).toContain(PEER_HOST_FULL)
        expect(manager.getPeer(mover)?.connection.string).toBe(moverOldUrl)
        expect(started).toHaveLength(dialsBefore)

        // Peer list merge (setPeers) skips entries on the full host without dialing.
        await manager.setPeers([
            new peerClass(`http://${host}:19995`, freshKey()),
            new peerClass(`http://[::ffff:${host}]:19994`, freshKey()),
        ])
        expect(started).toHaveLength(dialsBefore)

        // Moving one of the stored peers to the offline table still counts against the host bound.
        peerManagerClass.markPeerOffline(manager.getPeer(storedKeys[0]))
        expect(manager.addPeer(new peerClass(`http://${host}:19993`, extraA), true, true)).toEqual([
            false,
            PEER_HOST_FULL,
        ])
        // An offline peer whose verified reply for a full host is refused stays in the offline table.
        peerManagerClass.markPeerOffline(manager.getPeer(mover))
        await peerManagerClass.helloPeerCallback(
            signedReply(mover, `http://${host}:19992`),
            new peerClass(`http://${host}:19992`, mover),
            "nonce",
        )
        expect(manager.getPeer(mover)).toBeUndefined()
        expect(manager.getOfflinePeer(mover)?.connection.string).toBe(moverOldUrl)

        // A peer already stored on that host may still change ports on the same host.
        const [sameHostMove] = manager.addPeer(
            new peerClass(`http://${host}:20001`, storedKeys[1]),
            true,
            true,
        )
        expect(sameHostMove).toBe(true)
        expect(manager.getPeer(storedKeys[1])?.connection.string).toBe(`http://${host}:20001`)

        // A staked validator is never refused by the per-host non-validator bound.
        expect(manager.addPeer(new peerClass(`http://${host}:53550`, VALIDATOR), true, true)).toEqual([
            true,
            "",
        ])
    })

    it("keeps the existing address when an offline insertion names a different one", () => {
        const manager = peerManagerClass.getInstance()
        const key = freshKey()
        const url = "http://original.example"
        seed(key, url)
        peerManagerClass.markPeerOffline(manager.getPeer(key))
        manager.addOfflinePeer(new peerClass("http://different.example", key))
        expect(manager.getOfflinePeer(key)?.connection.string).toBe(url)
    })

    it("checks direct offline insertions and trims former validators on a validator refresh", () => {
        const manager = peerManagerClass.getInstance()
        const host = "offline.example"
        for (let i = 0; i < PEERS_PER_HOST_MAX; i++) {
            seed(freshKey(), `http://${host}:${12000 + i}`)
        }
        const extra = freshKey()
        manager.addOfflinePeer(new peerClass(`http://${host}:13000`, extra))
        expect(manager.getOfflinePeer(extra)).toBeUndefined()
        seed(VALIDATOR, `http://${host}:14000`)
        peerManagerClass.markPeerOffline(manager.getPeer(VALIDATOR))
        expect(manager.getOfflinePeer(VALIDATOR)).toBeDefined()
        manager.setValidatorKeys([freshKey()])
        expect(manager.getOfflinePeer(VALIDATOR)).toBeUndefined()
    })

    it("counts host names that resolved to one address as one host", () => {
        const manager = peerManagerClass.getInstance()
        for (let i = 0; i < PEERS_PER_HOST_MAX; i++) {
            rememberPeerHostAddress(`n${i}.wild.example`, "198.51.100.77")
            seed(freshKey(), `http://n${i}.wild.example:${15000 + i}`)
        }
        rememberPeerHostAddress("extra.wild.example", "198.51.100.77")
        expect(manager.addPeer(new peerClass("http://extra.wild.example:15999", freshKey()), true, true)).toEqual([
            false,
            PEER_HOST_FULL,
        ])
        expect(manager.addPeer(new peerClass("http://198.51.100.77:15998", freshKey()), true, true)).toEqual([
            false,
            PEER_HOST_FULL,
        ])
        rememberPeerHostAddress("other.wild.example", "198.51.100.78")
        expect(manager.addPeer(new peerClass("http://other.wild.example:15997", freshKey()), true, true)[0]).toBe(true)
    })

    it("bounds unknown entries per destination host within a single setPeers batch", async () => {
        const manager = peerManagerClass.getInstance()
        const host = "batch-host.example"
        // Pre-fill host with PEERS_PER_HOST_MAX - 1 entries; only 1 entry from the batch may dial.
        for (let i = 0; i < PEERS_PER_HOST_MAX - 1; i++) {
            seed(freshKey(), `http://${host}:${11_000 + i}`)
        }
        const entries = Array.from({ length: 6 }, (_, i) =>
            new peerClass(`http://${host}:${12_000 + i}`, freshKey()),
        )
        await manager.setPeers(entries)
        expect(started).toHaveLength(1)
    })
})
