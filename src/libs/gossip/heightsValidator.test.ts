/**
 * A forged heights record costs its transport origin, never the key it
 * claims; an origin that keeps forging runs out of signature checks, and an
 * exact replay of a forged record is dropped without one.
 */

import { afterEach, beforeEach, describe, expect, it, jest, setSystemTime } from "bun:test"

const KEY = "aa".repeat(32)

const verify = jest.fn(async (_record: unknown) => false)
const quietLog = { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), warning: jest.fn(), error: jest.fn(), only: jest.fn() }

jest.mock("src/utilities/logger", () => ({ __esModule: true, default: quietLog }))
jest.mock("@/utilities/sharedState", () => ({ getSharedState: { signingAlgorithm: "ed25519", lastBlockNumber: 100 } }))
// Every key is staked unless a case unstakes it.
const unstaked = new Set<string>()
jest.mock("src/libs/consensus/stakedSet", () => ({
    isStaked: async (key: string) => !unstaked.has(key),
    getStakedSet: async () => ({ size: 1, has: (key: string) => !unstaked.has(key) }),
    getStakedSetHeight: () => 100,
}))
jest.mock("src/libs/blockchain/validation/validityData", () => ({ verifyValidityDataSignature: async () => false }))
jest.mock("src/libs/blockchain/validation/verifyBlock", () => ({ verifyBlock: async () => ({ valid: true }), checkKnownBlockOwnSignature: async () => {} }))
jest.mock("src/libs/blockchain/chain", () => ({ __esModule: true, default: { getBlockByHash: async () => null } }))
jest.mock("@/forks", () => ({ serializeBlockContent: () => "" }))
jest.mock("src/libs/crypto/hashing", () => ({ __esModule: true, default: { sha256: () => "" } }))
const canonical = jest.fn((_key: string) => true)
jest.mock("./records", () => ({ isHeightsRecordShape: () => true, isCanonicalPubkey: canonical, verifyHeightsRecord: verify }))
jest.mock("./metrics", () => ({ countTxRateLimited: jest.fn(), recordVerdict: jest.fn() }))

const { validateHeightsMessage, validateBlockMessage, resetBlockOriginBudgets } = await import("./validators?heights-validator-test" as "./validators")
const { BLOCKS_UNKNOWN_BURST, HEIGHTS_ORIGIN_BURST, HEIGHTS_PUBKEY_BURST, HEIGHTS_UNVERIFIED_BURST } = await import("./topics")

let nextSeq = 1
function record(seq = nextSeq++, key = KEY, peerId?: string): Uint8Array {
    return new TextEncoder().encode(JSON.stringify({ pubkey: key, seq, height: 100, peerId, signature: "bb".repeat(64) }))
}

beforeEach(() => {
    verify.mockClear()
    verify.mockImplementation(async () => false)
    // The budgets refill with the clock; keep it still so a burst runs out.
    setSystemTime(new Date(1_800_000_000_000 + nextSeq * 60_000))
})

afterEach(() => {
    setSystemTime()
})

describe("validateHeightsMessage budgets", () => {
    it("stops checking signatures for an origin that keeps forging, and leaves the key's budget alone", async () => {
        for (let i = 0; i < HEIGHTS_ORIGIN_BURST; i++) {
            expect((await validateHeightsMessage(record(), "forger")).result).toBe("reject")
        }
        expect(verify).toHaveBeenCalledTimes(HEIGHTS_ORIGIN_BURST)

        expect((await validateHeightsMessage(record(), "forger")).result).toBe("ignore")
        expect(verify).toHaveBeenCalledTimes(HEIGHTS_ORIGIN_BURST)

        verify.mockImplementation(async () => true)
        expect((await validateHeightsMessage(record(), "honest")).result).toBe("accept")
    })

    it("drops an exact replay of a forged record without a second check, whatever its sequence", async () => {
        const forged = record(1_000_000_000)
        expect((await validateHeightsMessage(forged, "a")).result).toBe("reject")
        expect((await validateHeightsMessage(forged, "b")).result).toBe("ignore")
        expect((await validateHeightsMessage(forged, "c")).result).toBe("ignore")
        expect(verify).toHaveBeenCalledTimes(1)
    })

    it("caps how many valid records one key gets accepted", async () => {
        verify.mockImplementation(async () => true)
        const key = "cc".repeat(32)
        for (let i = 0; i < HEIGHTS_PUBKEY_BURST; i++) {
            expect((await validateHeightsMessage(record(nextSeq++, key), `node-${i}`)).result).toBe("accept")
        }
        expect((await validateHeightsMessage(record(nextSeq++, key), "node-x")).result).toBe("ignore")
        expect(verify).toHaveBeenCalledTimes(HEIGHTS_PUBKEY_BURST)
    })

    it("accepts one record per second from a validator indefinitely", async () => {
        verify.mockImplementation(async () => true)
        const key = "dd".repeat(32)
        const start = Date.now()
        for (let i = 0; i < 120; i++) {
            setSystemTime(new Date(start + i * 1000))
            expect((await validateHeightsMessage(record(nextSeq++, key), "dd-node")).result).toBe("accept")
        }
    })
})

describe("heights key spelling", () => {
    it("ignores a record whose key is not in canonical spelling, before any budget or signature check", async () => {
        canonical.mockImplementation(() => false)
        try {
            verify.mockImplementation(async () => true)
            for (let i = 0; i < HEIGHTS_PUBKEY_BURST + 2; i++) {
                expect((await validateHeightsMessage(record(undefined, KEY.toUpperCase(), "p-spell"), "p-spell")).result).toBe("ignore")
            }
            expect(verify).not.toHaveBeenCalled()
        } finally {
            canonical.mockImplementation(() => true)
        }
        // The key's own budget and sequence were not touched
        verify.mockImplementation(async () => true)
        expect((await validateHeightsMessage(record(undefined, KEY, "p-spell"), "p-spell")).result).toBe("accept")
    })
})

describe("a forged flood under fresh origins", () => {
    // Genuine records verify; forged ones are the attacker's own records
    const GENUINE_SIG = "genuine"
    const genuine = (key: string, peerId: string) => {
        const bytes = JSON.parse(new TextDecoder().decode(record(nextSeq++, key, peerId)))
        return new TextEncoder().encode(JSON.stringify({ ...bytes, signature: GENUINE_SIG }))
    }
    const flood = async () => {
        // Past the pool-wide unverified burst, 20 records per fresh origin
        for (let i = 0; i < HEIGHTS_UNVERIFIED_BURST + 40; i++) {
            await validateHeightsMessage(record(nextSeq++, "dd".repeat(32)), `forger-${nextSeq}-${Math.floor(i / 20)}`)
        }
    }

    beforeEach(() => {
        verify.mockImplementation(async (r: any) => r.signature === GENUINE_SIG)
    })

    it("still accepts a validator heard before from its own peer id", async () => {
        const key = "e1".repeat(32)
        expect((await validateHeightsMessage(genuine(key, "peer-e1"), "peer-e1")).result).toBe("accept")
        await flood()
        // The unknown-origin lane is spent
        const stranger = "e2".repeat(32)
        expect((await validateHeightsMessage(genuine(stranger, "peer-e2"), "peer-e2")).result).toBe("ignore")
        for (let i = 0; i < 5; i++) {
            expect((await validateHeightsMessage(genuine(key, "peer-e1"), "peer-e1")).result).toBe("accept")
        }
    })

    it("keeps a validator's own origin out of the blocks budget strangers share", async () => {
        resetBlockOriginBudgets()
        const key = "e4".repeat(32)
        expect((await validateHeightsMessage(genuine(key, "peer-e4"), "peer-e4")).result).toBe("accept")
        // Not JSON: a parsed message is a reject, one over budget an ignore
        const junk = new TextEncoder().encode("{not json")
        for (let i = 0; i < BLOCKS_UNKNOWN_BURST; i++) {
            expect((await validateBlockMessage(junk, `stranger-${i}`)).result).toBe("reject")
        }
        expect((await validateBlockMessage(junk, "stranger-last")).result).toBe("ignore")
        expect((await validateBlockMessage(junk, "peer-e4")).result).toBe("reject")
    })

    it("moves an origin back to the shared blocks budget once its key unstakes", async () => {
        resetBlockOriginBudgets()
        const key = "e5".repeat(32)
        expect((await validateHeightsMessage(genuine(key, "peer-e5"), "peer-e5")).result).toBe("accept")
        unstaked.add(key)
        try {
            const junk = new TextEncoder().encode("{not json")
            for (let i = 0; i < BLOCKS_UNKNOWN_BURST; i++) {
                expect((await validateBlockMessage(junk, `stranger-u${i}`)).result).toBe("reject")
            }
            expect((await validateBlockMessage(junk, "peer-e5")).result).toBe("ignore")
        } finally {
            unstaked.delete(key)
        }
    })

    it("learns an origin only from a verified record sent from its own signed peer id", async () => {
        const key = "e3".repeat(32)
        // Relayed under another origin: verified, but not the publisher's own
        expect((await validateHeightsMessage(genuine(key, "peer-e3"), "relay")).result).toBe("accept")
        await flood()
        expect((await validateHeightsMessage(genuine(key, "peer-e3"), "peer-e3")).result).toBe("ignore")
        // The relay gained no lane of its own for the key
        const calls = verify.mock.calls.length
        expect((await validateHeightsMessage(record(nextSeq++, key, "peer-e3"), "relay")).result).toBe("ignore")
        expect(verify.mock.calls.length).toBe(calls)
    })

    it("charges the shared lane for a record that claims a known key from another origin", async () => {
        const key = "e4".repeat(32)
        expect((await validateHeightsMessage(genuine(key, "peer-e4"), "peer-e4")).result).toBe("accept")
        await flood()
        const calls = verify.mock.calls.length
        // The attacker names the key and its peer id, but cannot send from it
        expect((await validateHeightsMessage(record(nextSeq++, key, "peer-e4"), "forger-x")).result).toBe("ignore")
        expect(verify.mock.calls.length).toBe(calls)
    })

    it("accepts every validator of a large staked set at one record a second", async () => {
        const keys = Array.from({ length: 400 }, (_, i) => i.toString(16).padStart(4, "0").repeat(16))
        for (const [i, key] of keys.entries()) {
            expect((await validateHeightsMessage(genuine(key, `peer-${i}`), `peer-${i}`)).result).toBe("accept")
        }
        setSystemTime(new Date(Date.now() + 1_000))
        for (const [i, key] of keys.entries()) {
            expect((await validateHeightsMessage(genuine(key, `peer-${i}`), `peer-${i}`)).result).toBe("accept")
        }
    })
})

