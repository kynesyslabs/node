/**
 * Broadcasting an identity tx that is already confirmed or pending is refused
 * before its identity proofs are verified: a free replay must not buy that
 * work. Runs the real execute path; the admission dry run and the identity
 * handler are replaced.
 */

import { beforeEach, describe, expect, it, jest, mock } from "bun:test"

const OUR_KEY = "aa".repeat(32)
const HASH = "0x" + "11".repeat(32)

const sharedState = {
    PROD: false,
    signingAlgorithm: "ed25519",
    lastBlockNumber: 100,
}

const quietLog = { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), warning: jest.fn(), error: jest.fn(), only: jest.fn() }
mock.module("src/utilities/logger", () => ({ __esModule: true, default: quietLog }))
mock.module("@/utilities/logger", () => ({ __esModule: true, default: quietLog }))
mock.module("src/utilities/sharedState", () => ({
    __esModule: true,
    default: { getInstance: () => sharedState },
    getSharedState: sharedState,
}))
let onChain = false
let inPool = false
let nonceTaken: string | null = null
mock.module("src/libs/blockchain/chain", () => ({
    __esModule: true,
    default: { getLastBlockNumber: async () => 100, checkTxExists: async () => onChain },
}))
mock.module("src/libs/blockchain/mempool", () => ({
    __esModule: true,
    default: {
        checkTransactionByHash: async () => inPool,
        pendingNonceRefusal: async () => nonceTaken,
        nextBlockRef: () => 101,
    },
}))
const encryption = await import("@kynesyslabs/demosdk/encryption")
mock.module("@kynesyslabs/demosdk/encryption", () => ({
    ...encryption,
    ucrypto: { getIdentity: async () => ({ publicKey: new Uint8Array(32).fill(0xaa) }) },
    uint8ArrayToHex: (bytes: Uint8Array) => Buffer.from(bytes).toString("hex"),
}))
const validityData = await import("@/libs/blockchain/validation/validityData")
mock.module("@/libs/blockchain/validation/validityData", () => ({
    ...validityData,
    verifyValidityDataSignature: async () => true,
}))
const handleGCR = await import("../blockchain/gcr/handleGCR")
mock.module("../blockchain/gcr/handleGCR", () => ({
    ...handleGCR,
    __esModule: true,
    default: { prepareEntities: async () => ({}), applyTransaction: async () => ({ success: true }) },
}))
mock.module("./txSubmission", () => ({
    submitValidatedTx: async () => ({ ok: true, published: true, confirmationBlock: 102 }),
}))
const realAdmission = await import("./outboundAdmission")
mock.module("./outboundAdmission", () => ({
    ...realAdmission,
    outboundAdmissionRefusal: async () => null,
}))
mock.module("src/libs/consensus/stakedSet", () => ({
    getStakedSet: async () => new Set<string>(),
    getStakedSetHeight: () => 0,
    isStaked: async () => false,
    isSelfStaked: async () => true,
    onSelfStakeChange: () => () => undefined,
    invalidateStakedSet: () => undefined,
}))
mock.module("src/features/multichain/XMDispatcher", () => ({ __esModule: true, default: { digest: jest.fn() } }))
const handleIdentityRequest = jest.fn(async () => ({ success: true, message: "verified" }))
mock.module("./routines/transactions/handleIdentityRequest", () => ({ __esModule: true, default: handleIdentityRequest }))
mock.module("./routines/transactions/handleNativeBridgeTx", () => ({ __esModule: true, default: jest.fn() }))
mock.module("./routines/transactions/handleL2PS", () => ({ __esModule: true, default: jest.fn() }))

const { handleExecuteTransaction } = await import("./endpointExecution")

function identityTx(): any {
    const assign = { method: "pqc_identity_assign", payload: [{ algorithm: "falcon", address: "ab", signature: "cd" }] }
    return {
        data: {
            valid: true,
            reference_block: 100,
            message: "",
            transaction: {
                hash: HASH,
                blockNumber: 101,
                content: { type: "identity", from: "cc".repeat(32), reference_block: 100, data: ["identity", assign] },
            },
        },
        signature: { type: "ed25519", data: "bb".repeat(64) },
        rpc_public_key: { type: "ed25519", data: OUR_KEY },
    }
}

beforeEach(() => {
    onChain = false
    inPool = false
    nonceTaken = null
    handleIdentityRequest.mockClear()
})

describe("identity broadcast replay", () => {
    const cases: [string, () => void, string][] = [
        ["on chain", () => { onChain = true }, "Transaction already executed"],
        ["in the pool", () => { inPool = true }, "Transaction already in mempool"],
        ["holding a taken nonce", () => { nonceTaken = "Invalid nonce for transaction" }, "Invalid nonce for transaction"],
    ]
    for (const [name, set, error] of cases) {
        it(`refuses a tx ${name} without verifying its identity proofs`, async () => {
            set()
            const result = await handleExecuteTransaction(identityTx(), "cc".repeat(32))
            expect(result.success).toBe(false)
            expect(result.extra).toMatchObject({ error })
            expect(handleIdentityRequest).not.toHaveBeenCalled()
        })
    }

    it("verifies the proofs of a tx not yet admitted", async () => {
        await handleExecuteTransaction(identityTx(), "cc".repeat(32))
        expect(handleIdentityRequest).toHaveBeenCalledTimes(1)
    })
})
