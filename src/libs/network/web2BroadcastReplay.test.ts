/**
 * Broadcasting a web2Request tx makes one origin request, and of the headers
 * signed into the tx only the allow-listed ones are forwarded on it. Runs the
 * real execute path and web2 handler; only the DAHR session (the outbound
 * fetch) is replaced.
 *
 * Broadcasting an identity tx that is already confirmed, pending, or holding a
 * taken nonce is refused before its identity proofs are verified: a free
 * replay must not buy that work. The identity handler is replaced.
 */

import { beforeEach, describe, expect, it, jest, mock } from "bun:test"
import { createHash } from "node:crypto"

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
// The dry-run admission (chain, mempool, rpc edits) is covered by its own tests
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

// Headers of each request that reached the origin.
const originRequests: Record<string, string>[] = []
// What the origin answers this node
const FETCHED = {
    status: 200,
    statusText: "OK",
    headers: {},
    data: "ok",
    responseHash: createHash("sha256").update("ok").digest("hex"),
    responseHeadersHash: createHash("sha256").update("").digest("hex"),
}
const SIGNED = { ...FETCHED, targetUrl: "https://example.com/" }
let fetched: Record<string, unknown> = { ...FETCHED }
let createdSessions = 0
function fakeDahr(sessionId: string) {
    return {
        sessionId,
        web2Request: { raw: { action: "startProxy", method: "GET", url: "https://example.com/", headers: {} } },
        startProxy: async (params: { headers: Record<string, string> }) => {
            originRequests.push({ ...params.headers })
            return { ...fetched }
        },
        // No response attested earlier in the session, so each broadcast fetches
        takeAttestedResponse: () => null,
    }
}
mock.module("src/features/web2/dahr/DAHRFactory", () => ({
    DAHRFactory: {
        instance: {
            getDAHR: (sessionId: string) => fakeDahr(sessionId),
            createDAHR: async () => {
                createdSessions++
                return fakeDahr("created")
            },
        },
    },
}))

const { handleExecuteTransaction } = await import("./endpointExecution")

function web2Tx(
    from: string,
    headers: Record<string, string>,
    { action = "startProxy", result }: { action?: string; result?: Record<string, unknown> } = {},
): any {
    const payload = {
        message: {
            sessionId: "s",
            payload: "",
            authorization: "",
            web2Request: {
                raw: { action, method: "GET", url: "https://example.com/", headers },
                ...(result === undefined ? {} : { result }),
            },
        },
    }
    return {
        data: {
            valid: true,
            reference_block: 100,
            message: "",
            transaction: { hash: HASH, blockNumber: 101, content: { type: "web2Request", from, reference_block: 100, data: ["web2Request", payload] } },
        },
        signature: { type: "ed25519", data: "bb".repeat(64) },
        rpc_public_key: { type: "ed25519", data: OUR_KEY },
    }
}

function identityTx(): any {
    const assign = { method: "pqc_identity_assign", payload: [{ algorithm: "falcon", address: "ab", signature: "cd" }] }
    const tx = web2Tx("cc".repeat(32), {})
    tx.data.transaction.content = { type: "identity", from: "cc".repeat(32), reference_block: 100, data: ["identity", assign] }
    return tx
}

beforeEach(() => {
    onChain = false
    inPool = false
    nonceTaken = null
    handleIdentityRequest.mockClear()
    originRequests.length = 0
    fetched = { ...FETCHED }
    createdSessions = 0
})

describe("web2Request broadcast", () => {
    it("makes one origin request per broadcast, with only allow-listed headers", async () => {
        const sender = "0x" + "e1".repeat(32)
        const headers = {
            Accept: "application/json",
            "Content-Type": "application/json",
            "User-Agent": "demos-test",
            "X-Extra": "1",
            Referer: "https://example.org/",
        }
        for (let i = 1; i <= 2; i++) {
            const reply = await handleExecuteTransaction(web2Tx(sender, headers), "rpc")
            expect(reply.success).toBe(true)
            expect(reply.response?.result).toBe(200)
            expect(originRequests).toHaveLength(i)
        }
        for (const sent of originRequests) {
            expect(sent).toEqual({
                Accept: "application/json",
                "Content-Type": "application/json",
                "User-Agent": "demos-test",
            })
        }
    })

    it("matches allow-listed names in any casing and forwards nothing else", async () => {
        const sender = "0x" + "e2".repeat(32)
        await handleExecuteTransaction(
            web2Tx(sender, { ACCEPT: "text/plain", "accept-language": "en", "X-EXTRA": "1" }),
            "rpc",
        )
        await handleExecuteTransaction(web2Tx(sender, { "X-Extra": "1" }), "rpc")

        expect(originRequests).toEqual([{ ACCEPT: "text/plain", "accept-language": "en" }, {}])
    })

    it("forwards the idempotency, conditional and range headers, not custom credential headers", async () => {
        const sender = "0x" + "e3".repeat(32)
        const forwarded = {
            "Idempotency-Key": "order-7f3a",
            "If-Match": "\"etag-1\"",
            "if-none-match": "\"etag-2\"",
            "If-Modified-Since": "Wed, 21 Oct 2026 07:28:00 GMT",
            "IF-UNMODIFIED-SINCE": "Wed, 21 Oct 2026 07:28:00 GMT",
            "If-Range": "\"etag-1\"",
            Range: "bytes=0-1023",
        }
        const reply = await handleExecuteTransaction(
            web2Tx(sender, { ...forwarded, "X-Goog-Api-Key": "k", "X-Custom-Token": "t", "PRIVATE-TOKEN": "p" }),
            "rpc",
        )

        expect(reply.success).toBe(true)
        expect(originRequests).toEqual([forwarded])
    })
})

describe("a web2Request broadcast with no attested response behind it", () => {
    const sender = "0x" + "e2".repeat(32)
    const invented = { status: 200, data: "1000000", responseHash: "cc".repeat(32), responseHeadersHash: "dd".repeat(32) }

    it("is refused for a create, which fetches nothing, with or without a result", async () => {
        for (const result of [invented, undefined]) {
            const reply = await handleExecuteTransaction(web2Tx(sender, {}, { action: "create", result }), "rpc")
            expect(reply.success).toBe(false)
            // Refused as a create, before any session is opened for it
            expect(String(reply.response?.extra)).toContain("not for a create")
            expect(createdSessions).toBe(0)
            expect(originRequests).toHaveLength(0)
        }
    })

    it("is refused when the result it carries is not the response fetched now", async () => {
        const reply = await handleExecuteTransaction(web2Tx(sender, {}, { result: invented }), "rpc")
        expect(reply.success).toBe(false)
        expect(reply.response?.result).toBe(409)
        expect(originRequests).toHaveLength(1)
    })

    it("is admitted when the result it carries is the response fetched now", async () => {
        const { data: _data, ...claimed } = SIGNED
        const reply = await handleExecuteTransaction(web2Tx(sender, {}, { result: claimed }), "rpc")
        expect(reply.success).toBe(true)
        expect(originRequests).toHaveLength(1)
    })

    it("admits a re-fetch when only the origin's Date header changes", async () => {
        const signed = { ...SIGNED, headers: { date: "Thu, 01 Jan 2026 00:00:00 GMT" } }
        fetched = { ...FETCHED, headers: { date: "Thu, 01 Jan 2026 00:00:09 GMT" } }
        const reply = await handleExecuteTransaction(web2Tx(sender, {}, { result: signed }), "rpc")
        expect(reply.success).toBe(true)
        expect(originRequests).toHaveLength(1)
    })

    it("requires any claimed body and the status text to match the fetched response", async () => {
        for (const result of [
            { ...SIGNED, data: "different" },
            { ...SIGNED, data: { forged: true } },
            { ...SIGNED, statusText: "Different" },
        ]) {
            const reply = await handleExecuteTransaction(web2Tx(sender, {}, { result }), "rpc")
            expect(reply.success).toBe(false)
            expect(reply.response?.result).toBe(409)
        }
    })

    it("is refused when the origin's answer cannot be attested", async () => {
        fetched = { status: 200, statusText: "OK", headers: {}, data: "ok" }
        const reply = await handleExecuteTransaction(web2Tx(sender, {}, { result: invented }), "rpc")
        expect(reply.success).toBe(false)
    })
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
