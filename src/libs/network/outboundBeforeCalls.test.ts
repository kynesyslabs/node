/**
 * A cross-chain or DemosWork broadcast runs every refusal that does not
 * depend on its outbound calls before making them, and a re-broadcast of the
 * same tx never makes them a second time.
 */

import { beforeEach, describe, expect, it, jest, mock } from "bun:test"

// Loaded before the partial mocks below, which its imports could not link against.
const realAdmission = await import("./outboundAdmission")

const OUR_KEY = "aa".repeat(32)
const sharedState = { PROD: false, signingAlgorithm: "ed25519", lastBlockNumber: 100 }
let admissionRefusal: string | null = null
let simulateOk = true
let staked = true

const submitValidatedTx = jest.fn(async (..._args: unknown[]) => ({
    ok: true,
    published: true,
    confirmationBlock: 102,
    error: undefined as string | undefined,
}))
const quietLog = { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), warning: jest.fn(), error: jest.fn(), only: jest.fn() }

mock.module("src/utilities/logger", () => ({ __esModule: true, default: quietLog }))
mock.module("@/utilities/logger", () => ({ __esModule: true, default: quietLog }))
mock.module("src/utilities/sharedState", () => ({ getSharedState: sharedState }))
mock.module("src/libs/blockchain/chain", () => ({ __esModule: true, default: { getLastBlockNumber: async () => 100 } }))
mock.module("@kynesyslabs/demosdk/encryption", () => ({
    ucrypto: { getIdentity: async () => ({ publicKey: new Uint8Array(32).fill(0xaa) }) },
    uint8ArrayToHex: (bytes: Uint8Array) => Buffer.from(bytes).toString("hex"),
    hexToUint8Array: (hex: string) => new Uint8Array(Buffer.from(hex.replace(/^0x/, ""), "hex")),
}))
mock.module("@/libs/blockchain/validation/validityData", () => ({ verifyValidityDataSignature: async () => true }))
mock.module("../blockchain/gcr/handleGCR", () => ({
    __esModule: true,
    default: {
        prepareEntities: async () => ({}),
        applyTransaction: async () => ({ success: simulateOk, message: "insufficient balance" }),
    },
    withDerivedFeeEdits: (tx: unknown) => tx,
}))
mock.module("./txSubmission", () => ({ submitValidatedTx, gossipSizeRefusal: () => null }))
mock.module("./outboundAdmission", () => ({
    ...realAdmission,
    outboundAdmissionRefusal: async () => admissionRefusal,
}))
mock.module("src/libs/gossip/GossipManager", () => ({ __esModule: true, default: { isEnabled: () => true } }))
mock.module("src/libs/blockchain/mempool", () => ({ __esModule: true, default: { nextBlockRef: () => 101 } }))
mock.module("src/libs/consensus/stakedSet", () => ({ isSelfStaked: async () => staked }))
const handleDemosWorkRequest = jest.fn(async (..._args: unknown[]) => ({ result: 200, response: {} }))
mock.module("./routines/transactions/demosWork/handleDemosWorkRequest", () => ({
    __esModule: true,
    default: handleDemosWorkRequest,
}))
let digestReply: any = { success: true, message: "all_ops_ok", results: {} }
const digest = jest.fn(async (..._args: unknown[]) => digestReply)
mock.module("src/features/multichain/XMDispatcher", () => ({ __esModule: true, default: { digest } }))
let web2Status = 200
const handleWeb2ProxyRequest = jest.fn(async (..._args: unknown[]) => ({ result: web2Status, response: {} }))
mock.module("./routines/transactions/handleWeb2ProxyRequest", () => ({ handleWeb2ProxyRequest }))
mock.module("../utils/web2RequestUtils", () => ({
    parseWeb2ProxyRequest: () => ({ web2Request: { raw: { action: "startProxy", headers: {} } } }),
}))
let attestedReply: any = null
const attestedWeb2Response = jest.fn((..._args: unknown[]) => attestedReply)
const realAttested = await import("./routines/transactions/web2AttestedResponse")
mock.module("./routines/transactions/web2AttestedResponse", () => ({ ...realAttested, attestedWeb2Response }))
mock.module("./routines/transactions/handleIdentityRequest", () => ({ __esModule: true, default: jest.fn() }))
mock.module("./routines/transactions/handleNativeBridgeTx", () => ({ __esModule: true, default: jest.fn() }))
mock.module("./routines/transactions/handleL2PS", () => ({ __esModule: true, default: jest.fn() }))

const { handleExecuteTransaction, OUTBOUND_ALREADY_RUN } = await import("./endpointExecution")
const { resetXmRunBudget, XM_OP_BURST } = await import("src/features/multichain/xmRunBudget")

function tx(type: string, payload: unknown, hash = "0x" + "11".repeat(32)): any {
    return {
        data: {
            valid: true,
            reference_block: 100,
            message: "",
            transaction: { hash, blockNumber: 101, content: { type, from: "0xaa", data: [type, payload], reference_block: 100 } },
        },
        signature: { type: "ed25519", data: "bb".repeat(64) },
        rpc_public_key: { type: "ed25519", data: OUR_KEY },
    }
}

const OUTBOUND = [
    ["crosschainOperation", { operations: {} }, digest],
    ["demoswork", { steps: {}, operations: {}, operationOrder: [] }, handleDemosWorkRequest],
] as const

beforeEach(() => {
    resetXmRunBudget()
    realAdmission.__resetOutboundClaims()
    admissionRefusal = null
    simulateOk = true
    staked = true
    sharedState.PROD = false
    digestReply = { success: true, message: "all_ops_ok", results: {} }
    submitValidatedTx.mockClear()
    digest.mockClear()
    handleDemosWorkRequest.mockClear()
    handleDemosWorkRequest.mockImplementation(async () => ({ result: 200, response: {} }))
    handleWeb2ProxyRequest.mockClear()
    web2Status = 200
    attestedReply = null
    attestedWeb2Response.mockClear()
})

describe("an account's XM runs", () => {
    it("are refused past the burst, before any call, until the budget refills", async () => {
        // Every run fails, so none charges a fee
        digestReply = { success: false, message: "all_ops_failed", results: { read: { result: "error" } } }
        const replies = []
        for (let i = 0; i <= XM_OP_BURST; i++) {
            const hash = "0x" + i.toString(16).padStart(64, "0")
            replies.push(await handleExecuteTransaction(tx("crosschainOperation", { operations: {} }, hash), "s"))
        }

        expect(digest).toHaveBeenCalledTimes(XM_OP_BURST)
        expect(replies[XM_OP_BURST].success).toBe(false)
        expect(replies[XM_OP_BURST].extra).toMatchObject({ error: "XM_RATE_LIMITED" })
    })

    it("are counted per account", async () => {
        for (let i = 0; i < XM_OP_BURST; i++) {
            const hash = "0x" + i.toString(16).padStart(64, "0")
            await handleExecuteTransaction(tx("crosschainOperation", { operations: {} }, hash), "s")
        }
        const other = tx("crosschainOperation", { operations: {} }, "0x" + "ff".repeat(32))
        other.data.transaction.content.from = "0xbb"

        const reply = await handleExecuteTransaction(other, "s")

        expect(reply.extra?.error).not.toBe("XM_RATE_LIMITED")
        expect(digest).toHaveBeenCalledTimes(XM_OP_BURST + 1)
    })

    it("count each operation a run carries", async () => {
        const ops = (n: number) => ({
            operations: Object.fromEntries(Array.from({ length: n }, (_, i) => [`read${i}`, {}])),
        })
        const first = await handleExecuteTransaction(tx("crosschainOperation", ops(XM_OP_BURST - 1), "0x" + "01".repeat(32)), "s")
        const second = await handleExecuteTransaction(tx("crosschainOperation", ops(2), "0x" + "02".repeat(32)), "s")

        expect(first.extra?.error).not.toBe("XM_RATE_LIMITED")
        expect(second.extra).toMatchObject({ error: "XM_RATE_LIMITED" })
        expect(digest).toHaveBeenCalledTimes(1)
    })

    it("are spent by the xm steps of a DemosWork script too, before it runs", async () => {
        const xmStep = (id: string, n: number) => ({
            id,
            context: "xm",
            description: id,
            content: { operations: Object.fromEntries(Array.from({ length: n }, (_, i) => [`read${i}`, {}])) },
            output: {},
        })
        const script = (n: number) => ({
            operationOrder: ["op"],
            operations: { op: { operationType: "base", id: ["a"] } },
            steps: { a: xmStep("a", n) },
        })
        // DemosWork steps whose run fails after the reads charge no fee either
        handleDemosWorkRequest.mockImplementation(async () => ({ result: 400, response: {} }))

        const spent = await handleExecuteTransaction(tx("demoswork", script(XM_OP_BURST), "0x" + "03".repeat(32)), "s")
        const demoswork = await handleExecuteTransaction(tx("demoswork", script(1), "0x" + "04".repeat(32)), "s")
        const crosschain = await handleExecuteTransaction(tx("crosschainOperation", { operations: { read: {} } }, "0x" + "05".repeat(32)), "s")

        expect(spent.extra?.error).not.toBe("XM_RATE_LIMITED")
        expect(demoswork.extra).toMatchObject({ error: "XM_RATE_LIMITED" })
        expect(crosschain.extra).toMatchObject({ error: "XM_RATE_LIMITED" })
        expect(handleDemosWorkRequest).toHaveBeenCalledTimes(1)
        expect(digest).not.toHaveBeenCalled()
    })

    it("refuse a tx carrying more operations than the burst outright", async () => {
        const many = {
            operationOrder: ["op"],
            operations: { op: { operationType: "base", id: ["a", "b"] } },
            steps: Object.fromEntries(
                ["a", "b"].map(id => [id, {
                    id,
                    context: "xm",
                    content: { operations: Object.fromEntries(Array.from({ length: XM_OP_BURST / 2 + 1 }, (_, i) => [`r${i}`, {}])) },
                    output: {},
                }]),
            ),
        }

        const reply = await handleExecuteTransaction(tx("demoswork", many), "s")

        expect(reply.extra).toMatchObject({ error: "XM_RATE_LIMITED" })
        expect(reply.extra?.retryAfterMs).toBeUndefined()
        expect(handleDemosWorkRequest).not.toHaveBeenCalled()
    })

    it("leave a DemosWork script without xm steps alone", async () => {
        for (let i = 0; i <= XM_OP_BURST; i++) {
            const hash = "0x" + (i + 0x100).toString(16).padStart(64, "0")
            const reply = await handleExecuteTransaction(tx("demoswork", { steps: {}, operations: {}, operationOrder: [] }, hash), "s")
            expect(reply.extra?.error).not.toBe("XM_RATE_LIMITED")
        }
    })
})

describe("refusals run before outbound calls", () => {
    for (const [type, payload, effect] of OUTBOUND) {
        it(`${type}: a dry-run admission refusal stops it before any call`, async () => {
            admissionRefusal = "Transaction already in mempool"
            const reply = await handleExecuteTransaction(tx(type, payload), "s")
            expect(reply.success).toBe(false)
            expect(reply.response).toEqual({ message: "Failed to add transaction to mempool" })
            expect(reply.extra).toMatchObject({ error: "Transaction already in mempool" })
            expect(effect).not.toHaveBeenCalled()
            expect(submitValidatedTx).not.toHaveBeenCalled()
        })

        it(`${type}: a failed GCR simulation stops it before any call`, async () => {
            simulateOk = false
            const reply = await handleExecuteTransaction(tx(type, payload), "s")
            expect(reply.success).toBe(false)
            expect(JSON.stringify(reply.extra)).toContain("insufficient balance")
            expect(effect).not.toHaveBeenCalled()
        })

        it(`${type}: an unstaked production node refuses it before any call`, async () => {
            sharedState.PROD = true
            staked = false
            const reply = await handleExecuteTransaction(tx(type, payload), "s")
            expect(reply.success).toBe(false)
            expect(reply.extra).toMatchObject({ error: "NOT_A_VALIDATOR" })
            expect(effect).not.toHaveBeenCalled()
        })

        it(`${type}: a re-broadcast does not run the calls again`, async () => {
            const first = await handleExecuteTransaction(tx(type, payload), "s")
            expect(first.success).toBe(true)
            const again = await handleExecuteTransaction(tx(type, payload), "s")
            expect(again.success).toBe(false)
            expect(again.extra).toMatchObject({ error: OUTBOUND_ALREADY_RUN })
            expect(effect).toHaveBeenCalledTimes(1)
            expect(submitValidatedTx).toHaveBeenCalledTimes(1)

            const other = await handleExecuteTransaction(tx(type, payload, "0x" + "22".repeat(32)), "s")
            expect(other.success).toBe(true)
            expect(effect).toHaveBeenCalledTimes(2)
        })

        it(`${type}: a refused tx does not use up its claim`, async () => {
            admissionRefusal = "busy"
            await handleExecuteTransaction(tx(type, payload), "s")
            admissionRefusal = null
            const reply = await handleExecuteTransaction(tx(type, payload), "s")
            expect(reply.success).toBe(true)
            expect(effect).toHaveBeenCalledTimes(1)
        })
    }
})

describe("XM verdict", () => {
    it("a partly executed script is submitted, and the reply lists what was sent", async () => {
        digestReply = {
            success: true,
            message: "partial_success",
            results: { a: { result: "success", hash: "0xabc" }, b: { result: "error" } },
        }
        const reply = await handleExecuteTransaction(tx("crosschainOperation", { operations: {} }), "s")
        expect(reply.success).toBe(true)
        expect(JSON.stringify(reply.response)).toContain("0xabc")
        expect(submitValidatedTx).toHaveBeenCalledTimes(1)
    })

    it("a script whose operations all failed is not submitted and keeps its claim", async () => {
        digestReply = { success: false, message: "all_ops_failed", results: { a: { result: "error" } } }
        const reply = await handleExecuteTransaction(tx("crosschainOperation", { operations: {} }), "s")
        expect(reply.success).toBe(false)
        expect(submitValidatedTx).not.toHaveBeenCalled()
        const again = await handleExecuteTransaction(tx("crosschainOperation", { operations: {} }), "s")
        expect(again.extra).toMatchObject({ error: OUTBOUND_ALREADY_RUN })
        expect(digest).toHaveBeenCalledTimes(1)
    })

    it("a script that ran no operation is not submitted and can be broadcast again", async () => {
        digestReply = { success: false, message: "XM script has no operations", results: {} }
        const reply = await handleExecuteTransaction(tx("crosschainOperation", { operations: {} }), "s")
        expect(reply.success).toBe(false)
        expect(submitValidatedTx).not.toHaveBeenCalled()

        digestReply = { success: true, message: "all_ops_ok", results: { a: { result: "success", hash: "0x1" } } }
        const again = await handleExecuteTransaction(tx("crosschainOperation", { operations: {} }), "s")
        expect(again.success).toBe(true)
        expect(digest).toHaveBeenCalledTimes(2)
    })
})

describe("an outbound call's result decides submission", () => {
    it("web2Request: a fetch with no response to record is not submitted", async () => {
        web2Status = 502
        const reply = await handleExecuteTransaction(tx("web2Request", { message: { web2Request: { raw: { action: "startProxy" } } } }), "s")
        expect(reply.success).toBe(false)
        expect(handleWeb2ProxyRequest).toHaveBeenCalledTimes(1)
        expect(submitValidatedTx).not.toHaveBeenCalled()
    })

    it("web2Request: a 200 fetch is submitted", async () => {
        const reply = await handleExecuteTransaction(tx("web2Request", { message: { web2Request: { raw: { action: "startProxy" } } } }), "s")
        expect(reply.success).toBe(true)
        expect(submitValidatedTx).toHaveBeenCalledTimes(1)
    })

    it("demoswork: a run with a failed step is submitted, and the reply keeps the results", async () => {
        handleDemosWorkRequest.mockImplementation(async () => ({
            result: 200,
            extra: "step failed",
            response: { operationsResults: [{ success: false, error: "step failed" }] },
        }))
        const reply = await handleExecuteTransaction(tx("demoswork", { steps: {}, operations: {}, operationOrder: [] }), "s")
        expect(reply.success).toBe(true)
        expect(JSON.stringify(reply.response)).toContain("step failed")
        expect(submitValidatedTx).toHaveBeenCalledTimes(1)
    })

    it("demoswork: a script that could not run is not submitted", async () => {
        handleDemosWorkRequest.mockImplementation(async () => ({ result: 400, response: null }))
        const reply = await handleExecuteTransaction(tx("demoswork", { steps: {}, operations: {}, operationOrder: [] }), "s")
        expect(reply.success).toBe(false)
        expect(submitValidatedTx).not.toHaveBeenCalled()
    })
})

describe("web2Request broadcast reuses the attested response", () => {
    const response = {
        status: 200,
        statusText: "OK",
        headers: {},
        data: "ok",
        responseHash: "2689367b205c16ce32ed4200942b8b8b1e262dfc70d9bc9fbc77c49699a4f1df",
        responseHeadersHash: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    }
    const recorded = { raw: { action: "startProxy", url: "https://example.com/a", method: "GET" }, result: { ...response, targetUrl: "https://example.com/a" } }

    it("does not fetch again when the session attested the recorded response", async () => {
        attestedReply = { result: 200, response: { responseHash: "aa" }, require_reply: false, extra: null }
        const reply = await handleExecuteTransaction(
            tx("web2Request", { message: { sessionId: "s1", web2Request: recorded } }),
            "s",
        )
        expect(reply.success).toBe(true)
        expect(attestedWeb2Response).toHaveBeenCalledWith("s1", recorded.raw, recorded.result)
        expect(handleWeb2ProxyRequest).not.toHaveBeenCalled()
        expect(submitValidatedTx).toHaveBeenCalledTimes(1)
    })

    it("fetches again when there is no attested response", async () => {
        // The fetch returns the response the tx records
        handleWeb2ProxyRequest.mockImplementationOnce(async () => ({
            result: 200,
            response,
        }))
        const reply = await handleExecuteTransaction(
            tx("web2Request", { message: { sessionId: "s1", web2Request: recorded } }),
            "s",
        )
        expect(reply.success).toBe(true)
        expect(handleWeb2ProxyRequest).toHaveBeenCalledTimes(1)
    })

    it("still runs the admission refusals first", async () => {
        attestedReply = { result: 200, response: {}, require_reply: false, extra: null }
        admissionRefusal = "Transaction already in mempool"
        const reply = await handleExecuteTransaction(
            tx("web2Request", { message: { sessionId: "s1", web2Request: recorded } }),
            "s",
        )
        expect(reply.success).toBe(false)
        expect(attestedWeb2Response).not.toHaveBeenCalled()
    })
})
