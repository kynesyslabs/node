/**
 * A forged tx envelope costs its transport origin, never the publisher it
 * claims, and an origin that keeps forging runs out of signature checks.
 */

import { afterEach, beforeEach, describe, expect, it, jest, setSystemTime, spyOn } from "bun:test"

const PUBLISHER = "aa".repeat(32)

const verify = jest.fn(async (_vd: unknown) => false)
const quietLog = { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), warning: jest.fn(), error: jest.fn(), only: jest.fn() }

jest.mock("src/utilities/logger", () => ({ __esModule: true, default: quietLog }))
jest.mock("@/utilities/sharedState", () => ({ getSharedState: { signingAlgorithm: "ed25519", lastBlockNumber: 100 } }))
jest.mock("src/libs/consensus/stakedSet", () => ({
    isStaked: async () => true,
    getStakedSet: async () => new Set([PUBLISHER]),
    getStakedSetHeight: () => 100,
}))
jest.mock("src/libs/blockchain/validation/validityData", () => ({ verifyValidityDataSignature: verify }))
const relayVerify = jest.fn(async (_vd: unknown, _onUnavailable?: () => void) => true)
jest.mock("src/libs/blockchain/validation/txRelay", () => ({ verifyTxRelay: relayVerify }))
jest.mock("src/libs/blockchain/validation/verifyBlock", () => ({ verifyBlock: async () => ({ valid: true }), checkKnownBlockOwnSignature: async () => {} }))
jest.mock("src/libs/blockchain/chain", () => ({ __esModule: true, default: { getBlockByHash: async () => null } }))
jest.mock("@/forks", () => ({ serializeBlockContent: () => "" }))
jest.mock("src/libs/crypto/hashing", () => ({ __esModule: true, default: { sha256: () => "" } }))
jest.mock("./records", () => ({ isHeightsRecordShape: () => false, isCanonicalPubkey: () => true, verifyHeightsRecord: async () => false }))
jest.mock("./metrics", () => ({ countTxRateLimited: jest.fn(), recordVerdict: jest.fn() }))

const { validateTxMessage, __resetTxEnvelopes, __setTxEnvelopeMemoryCap } = await import(
    "./validators?tx-validator-test" as "./validators"
)
const { TXS_MAX_KEY_NAMES, TXS_ORIGIN_BURST, TXS_UNKNOWN_ORIGIN_BYTES_BURST } = await import("./topics")

function envelope(n: number): Uint8Array {
    return new TextEncoder().encode(
        JSON.stringify({
            data: { valid: true, reference_block: 100, transaction: { hash: "0x" + n.toString(16).padStart(64, "0"), content: { reference_block: 100 } } },
            signature: { type: "ed25519", data: "0x" + "bb".repeat(64) },
            rpc_public_key: { type: "ed25519", data: PUBLISHER },
            relay_signature: { type: "ed25519", data: "0x" + "dd".repeat(64) },
        }),
    )
}

beforeEach(() => {
    verify.mockClear()
    verify.mockImplementation(async () => false)
    relayVerify.mockClear()
    relayVerify.mockImplementation(async () => true)
    // The budgets refill with the clock; a slow loop would earn the forger
    // fresh checks and the burst would never run out.
    setSystemTime(new Date(1_800_000_000_000))
})

afterEach(() => {
    setSystemTime()
})

describe("validateTxMessage origin budget", () => {
    it("stops checking signatures for an origin that keeps forging, and leaves the publisher's budget alone", async () => {
        for (let i = 0; i < TXS_ORIGIN_BURST; i++) {
            expect((await validateTxMessage(envelope(i), "forger")).result).toBe("reject")
        }
        expect(verify).toHaveBeenCalledTimes(TXS_ORIGIN_BURST)

        const parse = spyOn(JSON, "parse")
        try {
            expect((await validateTxMessage(envelope(TXS_ORIGIN_BURST), "forger")).result).toBe("ignore")
            expect((await validateTxMessage(envelope(TXS_ORIGIN_BURST + 1), "forger")).result).toBe("ignore")
            expect(parse).not.toHaveBeenCalled()
        } finally {
            parse.mockRestore()
        }
        expect(verify).toHaveBeenCalledTimes(TXS_ORIGIN_BURST)

        verify.mockImplementation(async () => true)
        expect((await validateTxMessage(envelope(TXS_ORIGIN_BURST + 1), "honest")).result).toBe("accept")
    })

    it("charges the origin before parsing, so messages refused after the parse still use it up", async () => {
        // Each refused for a reason found only after parsing: a known envelope
        verify.mockImplementation(async () => true)
        expect((await validateTxMessage(envelope(0), "replayer")).result).toBe("accept")
        for (let i = 1; i < TXS_ORIGIN_BURST; i++) {
            expect((await validateTxMessage(envelope(0), "replayer")).result).toBe("ignore")
        }
        const parse = spyOn(JSON, "parse")
        try {
            expect((await validateTxMessage(envelope(0), "replayer")).result).toBe("ignore")
            expect(parse).not.toHaveBeenCalled()
        } finally {
            parse.mockRestore()
        }
    })

    it("rejects a tx with no signed reference block, so the peer that sent it loses score", async () => {
        const bare = new TextEncoder().encode(
            JSON.stringify({
                data: { valid: true, reference_block: 100, transaction: { hash: "0x" + "ee".repeat(32), content: {} } },
                signature: { type: "ed25519", data: "0x" + "bb".repeat(64) },
                rpc_public_key: { type: "ed25519", data: PUBLISHER },
                relay_signature: { type: "ed25519", data: "0x" + "dd".repeat(64) },
            }),
        )
        expect((await validateTxMessage(bare, "sloppy")).result).toBe("reject")
        expect(verify).not.toHaveBeenCalled()
    })
})

function signedEnvelope(
    sig: string,
    extra: Record<string, unknown> = {},
    space?: number,
    tx: { hash?: string; reference?: number; valid?: unknown; publisher?: string } = {},
): Uint8Array {
    const reference = tx.reference ?? 100
    return new TextEncoder().encode(
        JSON.stringify(
            {
                data: {
                    valid: "valid" in tx ? tx.valid : true,
                    reference_block: 100,
                    transaction: { hash: tx.hash ?? "0x" + "cd".repeat(32), content: { reference_block: reference } },
                },
                signature: { type: "ed25519", data: sig },
                rpc_public_key: { type: "ed25519", data: tx.publisher ?? PUBLISHER },
                relay_signature: { type: "ed25519", data: "0x" + "dd".repeat(64) },
                ...extra,
            },
            null,
            space,
        ),
    )
}

describe("validateTxMessage relaying peer and origin lanes", () => {
    const padded = (n: number, pad: number) =>
        new TextEncoder().encode(
            JSON.stringify({ ...JSON.parse(new TextDecoder().decode(envelope(n))), pad: "x".repeat(pad) }),
        )

    it("charges the relaying peer, however many authors it makes up", async () => {
        __resetTxEnvelopes()
        for (let i = 0; i < TXS_ORIGIN_BURST; i++) {
            expect((await validateTxMessage(envelope(5000 + i), `made-up-${i}`, "relay")).result).toBe("reject")
        }
        const parse = spyOn(JSON, "parse")
        try {
            expect((await validateTxMessage(envelope(9000), "made-up-new", "relay")).result).toBe("ignore")
            expect(parse).not.toHaveBeenCalled()
        } finally {
            parse.mockRestore()
        }
        expect((await validateTxMessage(envelope(9001), "made-up-new", "other-relay")).result).toBe("reject")
    })

    it("holds unknown authors to one shared byte budget, and leaves a validator's lane open", async () => {
        __resetTxEnvelopes()
        const { rememberKnownOrigin, __resetKnownOrigins } = await import("./knownOrigins")
        let ignored = 0
        for (let i = 0; i < 64; i++) {
            const { result } = await validateTxMessage(padded(10_000 + i, 200_000), `fresh-${i}`, `peer-${i}`)
            if (result === "ignore") ignored++
        }
        // 8 MiB of 200 kB messages is 41
        expect(ignored).toBe(64 - Math.floor(TXS_UNKNOWN_ORIGIN_BYTES_BURST / padded(0, 200_000).length))
        rememberKnownOrigin(PUBLISHER, "validator-peer")
        try {
            expect((await validateTxMessage(padded(20_000, 200_000), "validator-peer", "peer-x")).result).toBe("reject")
        } finally {
            __resetKnownOrigins()
            __resetTxEnvelopes()
        }
    })

    it("refuses a message past the member name bound before parsing it", async () => {
        const names = Object.fromEntries(Array.from({ length: TXS_MAX_KEY_NAMES + 1 }, (_, i) => [`k${i}`, 0]))
        const message = new TextEncoder().encode(
            JSON.stringify({ ...JSON.parse(new TextDecoder().decode(envelope(30_000))), names }),
        )
        expect(message.length).toBeLessThan(256 * 1024)
        const parse = spyOn(JSON, "parse")
        try {
            expect((await validateTxMessage(message, "named", "named-peer")).result).toBe("reject")
            expect(parse).not.toHaveBeenCalled()
        } finally {
            parse.mockRestore()
        }
    })
})

describe("validateTxMessage relay signature", () => {
    it("ignores an envelope with no relay signature, as a client's confirm envelope is, and charges no publisher budget", async () => {
        verify.mockImplementation(async () => true)
        const sig = "0xc5" + "c5".repeat(63)
        const tx = { hash: "0x" + "c5".repeat(32) }
        expect((await validateTxMessage(signedEnvelope(sig, { relay_signature: undefined }, undefined, tx), "client")).result).toBe("ignore")
        expect(relayVerify).not.toHaveBeenCalled()
        // The relayed copy of the same envelope is still taken
        expect((await validateTxMessage(signedEnvelope(sig, {}, undefined, tx), "node")).result).toBe("accept")
    })

    it("rejects an envelope whose relay signature does not verify", async () => {
        verify.mockImplementation(async () => true)
        relayVerify.mockImplementation(async () => false)
        const sig = "0xc6" + "c6".repeat(63)
        expect((await validateTxMessage(signedEnvelope(sig, {}, undefined, { hash: "0x" + "c6".repeat(32) }), "relay-forger")).result).toBe("reject")
    })

    it("ignores, without holding it against the peer, an envelope whose relay check cannot run", async () => {
        verify.mockImplementation(async () => true)
        relayVerify.mockImplementation(async (_vd: unknown, onUnavailable?: () => void) => {
            onUnavailable?.()
            return false
        })
        const sig = "0xc7" + "c7".repeat(63)
        expect((await validateTxMessage(signedEnvelope(sig, {}, undefined, { hash: "0x" + "c7".repeat(32) }), "busy")).result).toBe("ignore")
    })
})

describe("validateTxMessage byte-distinct copies", () => {
    it("accepts one envelope once, and ignores padded or re-spaced copies without a signature check", async () => {
        verify.mockImplementation(async () => true)
        const sig = "0xc1" + "c1".repeat(63)
        expect((await validateTxMessage(signedEnvelope(sig), "a")).result).toBe("accept")
        expect(verify).toHaveBeenCalledTimes(1)

        const copies = [
            signedEnvelope(sig, { pad: "x".repeat(200_000) }),
            signedEnvelope(sig, {}, 2),
            signedEnvelope(sig, { other: 1 }),
        ]
        for (const copy of copies) {
            expect((await validateTxMessage(copy, "b")).result).toBe("ignore")
        }
        expect(verify).toHaveBeenCalledTimes(1)
    })

    it("does not remember an envelope whose signature failed", async () => {
        const sig = "0xc2" + "c2".repeat(63)
        const tx = { hash: "0x" + "c2".repeat(32) }
        verify.mockImplementation(async () => false)
        expect((await validateTxMessage(signedEnvelope(sig, {}, undefined, tx), "c")).result).toBe("reject")
        verify.mockImplementation(async () => true)
        expect((await validateTxMessage(signedEnvelope(sig, {}, undefined, tx), "d")).result).toBe("accept")
    })
})

function hashOf(n: number): string {
    return "0x" + (0xe000 + n).toString(16).padStart(64, "0")
}

describe("validateTxMessage admission", () => {
    beforeEach(() => verify.mockImplementation(async () => true))

    it("rejects an envelope that does not approve its tx, before any signature check", async () => {
        for (const valid of [false, undefined, "true", 1]) {
            const message = signedEnvelope("0x" + "d1".repeat(64), {}, undefined, { hash: hashOf(1), valid })
            expect((await validateTxMessage(message, "e")).result).toBe("reject")
        }
        expect(verify).not.toHaveBeenCalled()
    })

    it("parses a dense envelope once within the topic byte limit", async () => {
        const message = signedEnvelope("0x" + "ef".repeat(64), {
            values: Array.from({ length: 5000 }, () => []),
        }, undefined, { hash: hashOf(82) })
        const parse = spyOn(JSON, "parse")
        try {
            expect((await validateTxMessage(message, "dense")).result).toBe("accept")
            expect(parse).toHaveBeenCalledTimes(1)
        } finally {
            parse.mockRestore()
        }
    })

    // Exercise the node independently of the sidecar. Even a direct IPC delivery
    // must stop before JSON.parse and signature verification above the limit.
    it("enforces the tx depth bound independently on the main thread", async () => {
        const { TX_MAX_NESTING } = await import("src/libs/blockchain/validation/postgresStorable")
        // A tx whose content.data nests `levels` arrays, as raw JSON text: a
        // value this deep cannot be built and stringified in the test.
        const nested = (levels: number, n: number) =>
            new TextEncoder().encode(
                '{"data":{"valid":true,"reference_block":100,"transaction":{"hash":"' +
                    hashOf(n) +
                    '","content":{"reference_block":100,"data":' +
                    "[".repeat(levels) +
                    '"x"' +
                    "]".repeat(levels) +
                    '}}},"signature":{"type":"ed25519","data":"0x' +
                    "d3".repeat(64) +
                    '"},"rpc_public_key":{"type":"ed25519","data":"' +
                    PUBLISHER +
                    '"},"relay_signature":{"type":"ed25519","data":"0x' +
                    "d4".repeat(64) +
                    '"}}',
            )
        expect((await validateTxMessage(nested(100_000, 30), "e")).result).toBe("reject")
        const parse = spyOn(JSON, "parse")
        try {
            expect((await validateTxMessage(nested(TX_MAX_NESTING - 1, 30), "e")).result).toBe("reject")
            expect(parse).not.toHaveBeenCalled()
        } finally {
            parse.mockRestore()
        }
        expect(quietLog.debug).toHaveBeenCalledWith(
            expect.stringContaining(`nested deeper than ${TX_MAX_NESTING + 2}`),
        )
        expect(verify).not.toHaveBeenCalled()
        // tx (1) > content (2) > data arrays: the deepest tx admission takes
        expect((await validateTxMessage(nested(TX_MAX_NESTING - 2, 31), "e")).result).toBe("accept")
        expect(verify).toHaveBeenCalledTimes(1)
    })

    it("rejects signature text that is not 0x and lowercase hex", async () => {
        const hex = "d2".repeat(64)
        for (const sig of [hex, "0X" + hex, "0x" + hex.toUpperCase(), "0x" + hex + " "]) {
            const message = signedEnvelope(sig, {}, undefined, { hash: hashOf(2) })
            expect((await validateTxMessage(message, "e")).result).toBe("reject")
        }
        expect(verify).not.toHaveBeenCalled()
    })

    it("ignores a tx whose signed reference block is outside the deep window", async () => {
        for (const reference of [0, 1, 200]) {
            const message = signedEnvelope("0x" + "d3".repeat(64), {}, undefined, { hash: hashOf(3), reference })
            expect(await validateTxMessage(message, "e")).toStrictEqual({ result: "ignore", stale: true })
        }
        expect(verify).not.toHaveBeenCalled()
        const fresh = signedEnvelope("0x" + "d3".repeat(64), {}, undefined, { hash: hashOf(3), reference: 99 })
        const accepted = await validateTxMessage(fresh, "e")
        expect(accepted.result).toBe("accept")
        expect(accepted.stale).toBeUndefined()
    })

    it("accepts one of several concurrent copies", async () => {
        let release: () => void = () => {}
        const gate = new Promise<void>(resolve => {
            release = resolve
        })
        verify.mockImplementation(async () => {
            await gate
            return true
        })
        const message = signedEnvelope("0x" + "d4".repeat(64), {}, undefined, { hash: hashOf(4) })
        const verdicts = [1, 2, 3].map(i => validateTxMessage(message, `o${i}`))
        release()
        const results = (await Promise.all(verdicts)).map(v => v.result).sort()
        expect(results).toEqual(["accept", "ignore", "ignore"])
        expect(verify).toHaveBeenCalledTimes(1)
    })

    it("treats a respelled publisher key as the same envelope", async () => {
        const tx = { hash: hashOf(5) }
        expect((await validateTxMessage(signedEnvelope("0x" + "d5".repeat(64), {}, undefined, tx), "e")).result).toBe("accept")
        const respelled = signedEnvelope("0x" + "d5".repeat(64), {}, undefined, { ...tx, publisher: "0x" + PUBLISHER.toUpperCase() })
        expect((await validateTxMessage(respelled, "f")).result).toBe("ignore")
        expect(verify).toHaveBeenCalledTimes(1)
    })

    it("does not let a forged copy in flight shut out the real one", async () => {
        let release: () => void = () => {}
        const gate = new Promise<void>(resolve => {
            release = resolve
        })
        verify.mockImplementation(async (vd: unknown) => {
            await gate
            return (vd as { signature: { data: string } }).signature.data.startsWith("0xd6")
        })
        const tx = { hash: hashOf(6) }
        const forged = validateTxMessage(signedEnvelope("0x" + "ee".repeat(64), {}, undefined, tx), "racer")
        const real = validateTxMessage(signedEnvelope("0x" + "d6".repeat(64), {}, undefined, tx), "honest")
        release()
        expect((await forged).result).toBe("reject")
        expect((await real).result).toBe("accept")
    })
})

describe("validateTxMessage envelope memory at its cap", () => {
    beforeEach(() => {
        verify.mockImplementation(async () => true)
        __resetTxEnvelopes()
        __setTxEnvelopeMemoryCap(2)
    })
    afterEach(() => {
        __setTxEnvelopeMemoryCap()
        __resetTxEnvelopes()
    })

    const at = (n: number, reference: number) =>
        signedEnvelope("0x" + n.toString(16).padStart(2, "0").repeat(64), {}, undefined, {
            hash: hashOf(500 + n),
            reference,
        })

    it("never accepts again an envelope it forgot while its reference block was still in the window", async () => {
        const first = at(1, 99)
        expect((await validateTxMessage(first, "e")).result).toBe("accept")
        expect((await validateTxMessage(at(2, 100), "e")).result).toBe("accept")
        // A third pushes the memory past its cap: block 99 is forgotten whole
        expect((await validateTxMessage(at(3, 100), "e")).result).toBe("accept")

        const checks = verify.mock.calls.length
        expect((await validateTxMessage(first, "e2")).result).toBe("ignore")
        // Nor is a new envelope at the forgotten block taken, which could be one forgotten earlier
        expect((await validateTxMessage(at(4, 99), "e2")).result).toBe("ignore")
        expect(verify.mock.calls.length).toBe(checks)
        // Envelopes at later blocks still pass
        expect((await validateTxMessage(at(5, 101), "e")).result).toBe("accept")
    })
})
