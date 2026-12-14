/**
 * broadcastTx is unauthenticated: it checks who signed the envelope, and
 * that the signature holds, before it copies or otherwise works on the
 * transaction, and an outside request does not queue behind a full verifier.
 */

import { beforeEach, describe, expect, it, jest, spyOn } from "bun:test"

const OUR_KEY = "aa".repeat(32)
const HASH = "0x" + "11".repeat(32)
const HEAD = 100

const sharedState = {
    PROD: false,
    signingAlgorithm: "ed25519",
    lastBlockNumber: HEAD,
    referenceBlockRoom: 1,
}
// What Mempool.nextBlockRef() answers: the block a tx admitted now is queued for.
const queued = { block: HEAD + 1 }

const submitValidatedTx = jest.fn(async (..._args: unknown[]) => ({ ok: true, published: true, confirmationBlock: queued.block }))
const quietLog = { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), warning: jest.fn(), error: jest.fn(), only: jest.fn() }

jest.mock("src/utilities/logger", () => ({ __esModule: true, default: quietLog }))
jest.mock("src/utilities/sharedState", () => ({ getSharedState: sharedState }))
jest.mock("src/libs/blockchain/chain", () => ({
    __esModule: true,
    default: { getLastBlockNumber: async () => HEAD, checkTxExists: async () => false },
}))
jest.mock("src/libs/blockchain/mempool", () => ({
    __esModule: true,
    default: { nextBlockRef: () => queued.block, checkTransactionByHash: async () => null },
}))
jest.mock("@kynesyslabs/demosdk/encryption", () => ({
    ucrypto: { getIdentity: async () => ({ publicKey: new Uint8Array(32).fill(0xaa) }) },
    uint8ArrayToHex: (bytes: Uint8Array) => Buffer.from(bytes).toString("hex"),
    hexToUint8Array: (hex: string) => new Uint8Array(Buffer.from(hex.replace(/^0x/, ""), "hex")),
}))
const verifySignature = jest.fn(async (_vd: unknown, _onUnavailable?: () => void, _options?: unknown) => true)
jest.mock("@/libs/blockchain/validation/validityData", () => ({ verifyValidityDataSignature: verifySignature }))
jest.mock("../blockchain/gcr/handleGCR", () => ({
    __esModule: true,
    default: { prepareEntities: async () => ({}), applyTransaction: async () => ({ success: true }) },
    withDerivedFeeEdits: (tx: unknown) => tx,
}))
jest.mock("./txSubmission", () => ({ submitValidatedTx, gossipSizeRefusal: () => null }))
// The dry-run admission and replay claims are covered in outboundAdmission tests.
jest.mock("./outboundAdmission", () => ({
    outboundAdmissionRefusal: async () => null,
    claimOutboundRun: () => true,
    releaseOutboundRun: () => undefined,
}))
// Reusing an attested response is covered in web2AttestedResponse tests.
jest.mock("./routines/transactions/web2AttestedResponse", () => ({
    attestedWeb2Response: () => null,
    claimedResultMatches: () => true,
}))
jest.mock("src/libs/gossip/GossipManager", () => ({
    __esModule: true,
    default: { isEnabled: () => true },
}))
jest.mock("src/libs/consensus/stakedSet", () => ({ isSelfStaked: async () => true }))
jest.mock("./routines/transactions/demosWork/handleDemosWorkRequest", () => ({ __esModule: true, default: jest.fn() }))
jest.mock("src/features/multichain/XMDispatcher", () => ({ __esModule: true, default: {} }))
jest.mock("./routines/transactions/handleWeb2ProxyRequest", () => ({ handleWeb2ProxyRequest: jest.fn() }))
jest.mock("../utils/web2RequestUtils", () => ({ parseWeb2ProxyRequest: jest.fn() }))
jest.mock("./routines/transactions/handleIdentityRequest", () => ({ __esModule: true, default: jest.fn() }))
jest.mock("./routines/transactions/handleNativeBridgeTx", () => ({ __esModule: true, default: jest.fn() }))
jest.mock("./routines/transactions/handleL2PS", () => ({ __esModule: true, default: jest.fn() }))

const _ = (await import("lodash")).default
const { handleExecuteTransaction } = await import("./endpointExecution")

function validityData(key = OUR_KEY): any {
    return {
        data: {
            valid: true,
            reference_block: HEAD,
            message: "",
            transaction: { hash: HASH, blockNumber: HEAD + 1, content: { type: "native", data: ["native", {}], reference_block: HEAD } },
        },
        signature: { type: "ed25519", data: "bb".repeat(64) },
        rpc_public_key: { type: "ed25519", data: key },
    }
}

let clone: ReturnType<typeof spyOn>

beforeEach(() => {
    submitValidatedTx.mockClear()
    verifySignature.mockReset()
    verifySignature.mockImplementation(async () => true)
    clone?.mockRestore()
    clone = spyOn(_, "cloneDeep")
})

describe("broadcastTx authenticates before any work on the transaction", () => {
    it("refuses an envelope another key signed without verifying or copying it", async () => {
        const reply = await handleExecuteTransaction(validityData("cc".repeat(32)), "sender")
        expect(reply).toMatchObject({ success: false, extra: "Invalid signature key" })
        expect(verifySignature).not.toHaveBeenCalled()
        expect(clone).not.toHaveBeenCalled()
    })

    it("refuses a bad signature without copying the transaction", async () => {
        verifySignature.mockImplementation(async () => false)
        const reply = await handleExecuteTransaction(validityData(), "sender")
        expect(reply).toMatchObject({ success: false, extra: "Invalid signature" })
        expect(clone).not.toHaveBeenCalled()
    })

    it("tells the client to come back when the verifier lane is full, not that the signature is bad", async () => {
        verifySignature.mockImplementation(async (_vd, onUnavailable) => {
            onUnavailable?.()
            return false
        })
        const reply = await handleExecuteTransaction(validityData(), "sender")
        expect(reply.success).toBe(false)
        expect(String(reply.extra)).toContain("busy")
        expect(verifySignature.mock.calls[0][2]).toEqual({ unlessBusy: true })
        expect(clone).not.toHaveBeenCalled()
        expect(submitValidatedTx).not.toHaveBeenCalled()
    })

    it("copies and submits once the signature holds", async () => {
        const reply = await handleExecuteTransaction(validityData(), "sender")
        expect(reply.success).toBe(true)
        expect(clone).toHaveBeenCalled()
        expect(submitValidatedTx).toHaveBeenCalledTimes(1)
    })
})
