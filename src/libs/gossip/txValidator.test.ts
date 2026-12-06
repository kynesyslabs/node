/**
 * A forged tx envelope costs its transport origin, never the publisher it
 * claims, and an origin that keeps forging runs out of signature checks.
 */

import { afterEach, beforeEach, describe, expect, it, jest, setSystemTime } from "bun:test"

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
jest.mock("src/libs/blockchain/validation/verifyBlock", () => ({ verifyBlock: async () => ({ valid: true }), checkKnownBlockOwnSignature: async () => {} }))
jest.mock("src/libs/blockchain/chain", () => ({ __esModule: true, default: { getBlockByHash: async () => null } }))
jest.mock("@/forks", () => ({ serializeBlockContent: () => "" }))
jest.mock("src/libs/crypto/hashing", () => ({ __esModule: true, default: { sha256: () => "" } }))
jest.mock("./records", () => ({ isHeightsRecordShape: () => false, verifyHeightsRecord: async () => false }))
jest.mock("./metrics", () => ({ countTxRateLimited: jest.fn(), recordVerdict: jest.fn() }))

const { validateTxMessage } = await import("./validators?tx-validator-test" as "./validators")
const { TXS_ORIGIN_BURST } = await import("./topics")

function envelope(n: number): Uint8Array {
    return new TextEncoder().encode(
        JSON.stringify({
            data: { reference_block: 100, transaction: { hash: "0x" + n.toString(16).padStart(64, "0") } },
            signature: { type: "ed25519", data: "bb".repeat(64) },
            rpc_public_key: { type: "ed25519", data: PUBLISHER },
        }),
    )
}

beforeEach(() => {
    verify.mockClear()
    verify.mockImplementation(async () => false)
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

        expect((await validateTxMessage(envelope(TXS_ORIGIN_BURST), "forger")).result).toBe("ignore")
        expect((await validateTxMessage(envelope(TXS_ORIGIN_BURST + 1), "forger")).result).toBe("ignore")
        expect(verify).toHaveBeenCalledTimes(TXS_ORIGIN_BURST)

        verify.mockImplementation(async () => true)
        expect((await validateTxMessage(envelope(TXS_ORIGIN_BURST + 1), "honest")).result).toBe("accept")
    })
})

function signedEnvelope(sig: string, extra: Record<string, unknown> = {}, space?: number): Uint8Array {
    return new TextEncoder().encode(
        JSON.stringify(
            {
                data: { reference_block: 100, transaction: { hash: "0x" + "cd".repeat(32) } },
                signature: { type: "ed25519", data: sig },
                rpc_public_key: { type: "ed25519", data: PUBLISHER },
                ...extra,
            },
            null,
            space,
        ),
    )
}

describe("validateTxMessage byte-distinct copies", () => {
    it("accepts one envelope once, and ignores padded or re-spaced copies without a signature check", async () => {
        verify.mockImplementation(async () => true)
        const sig = "c1".repeat(64)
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
        const sig = "c2".repeat(64)
        verify.mockImplementation(async () => false)
        expect((await validateTxMessage(signedEnvelope(sig), "c")).result).toBe("reject")
        verify.mockImplementation(async () => true)
        expect((await validateTxMessage(signedEnvelope(sig), "d")).result).toBe("accept")
    })
})
