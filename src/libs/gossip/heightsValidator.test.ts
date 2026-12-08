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
jest.mock("src/libs/consensus/stakedSet", () => ({
    isStaked: async () => true,
    getStakedSet: async () => new Set([KEY]),
    getStakedSetHeight: () => 100,
}))
jest.mock("src/libs/blockchain/validation/validityData", () => ({ verifyValidityDataSignature: async () => false }))
jest.mock("src/libs/blockchain/validation/verifyBlock", () => ({ verifyBlock: async () => ({ valid: true }), checkKnownBlockOwnSignature: async () => {} }))
jest.mock("src/libs/blockchain/chain", () => ({ __esModule: true, default: { getBlockByHash: async () => null } }))
jest.mock("@/forks", () => ({ serializeBlockContent: () => "" }))
jest.mock("src/libs/crypto/hashing", () => ({ __esModule: true, default: { sha256: () => "" } }))
jest.mock("./records", () => ({ isHeightsRecordShape: () => true, verifyHeightsRecord: verify }))
jest.mock("./metrics", () => ({ countTxRateLimited: jest.fn(), recordVerdict: jest.fn() }))

const { validateHeightsMessage } = await import("./validators?heights-validator-test" as "./validators")
const { HEIGHTS_ORIGIN_BURST, HEIGHTS_PUBKEY_BURST } = await import("./topics")

let nextSeq = 1
function record(seq = nextSeq++, key = KEY): Uint8Array {
    return new TextEncoder().encode(JSON.stringify({ pubkey: key, seq, height: 100, signature: "bb".repeat(64) }))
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
