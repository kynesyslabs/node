/**
 * Serving subnet history to a syncing peer.
 *
 * Rows recorded before the ciphertext was stored in `l2ps_transactions` can
 * only be served from the aggregation queue. Batching moves a queue row out of
 * "executed" long before the sweep deletes it, so the fallback has to look at
 * every status that still holds the envelope.
 */

import { generateKeyPairSync } from "node:crypto"
import { beforeEach, describe, expect, it, jest } from "bun:test"
import { mockLogger } from "@/libs/blockchain/testSupport/mockMempoolDeps"
import { callerKey, pageReads } from "../routines/nodecalls/inFlightCap"
import { READ_PAGE_MAX_BYTES } from "src/utilities/constants"

const getByUID = jest.fn(async (..._args: unknown[]) => [] as any[])
const getByOriginalHashes = jest.fn(async (..._args: unknown[]) => [] as any[])
const getSummaryByUIDAndStatus = jest.fn(async (..._args: unknown[]) => ({
    count: 0,
    oldestTimestamp: null as string | null,
    newestTimestamp: null as string | null,
}))
const getSubnetTransactions = jest.fn()

jest.mock("../../blockchain/l2ps_mempool", () => ({
    __esModule: true,
    default: { getByUID, getByOriginalHashes, getSummaryByUIDAndStatus },
    L2PS_STATUS: {
        PENDING: "pending",
        PROCESSED: "processed",
        EXECUTED: "executed",
        FAILED: "failed",
        BATCHED: "batched",
        CONFIRMED: "confirmed",
    },
}))

jest.mock("../../l2ps/L2PSTransactionExecutor", () => ({
    __esModule: true,
    default: { getSubnetTransactions },
}))

jest.mock("@/libs/l2ps/historyPayload", () => ({
    resolveHistoryEntry: jest.fn(),
    subnetDecryptor: jest.fn(),
}))

jest.mock("src/utilities/sharedState", () => ({ getSharedState: {} }))

const readL2PSNonce = jest.fn(async (..._args: unknown[]) => 0)
jest.mock("@/libs/l2ps/settlement/tipState", () => ({ readL2PSNonce }))

mockLogger("src/utilities/logger")

// Imported once the mocks are registered: a static import is evaluated first,
// loads the real mempool, and cycles back through the handler index.
const validator = "0x" + "ab".repeat(32)
const cachedKeys = new Set<string>()
const refreshValidatorKeys = jest.fn(async () => { cachedKeys.add(validator) })
jest.mock("../middleware/rateLimiter", () => ({
    RateLimiter: {
        getInstance: () => ({
            refreshValidatorKeys,
            isTrustedPeerKey: (key: string) => cachedKeys.has(key),
            isWhitelistedIP: () => false,
            isWhitelistedKey: () => false,
        }),
    },
}))

const { l2psHandlers } = await import("./l2psHandlers")

const legacyRow = (id: number) => ({
    id,
    hash: `orig-${id}`,
    encrypted_hash: `enc-${id}`,
    l2ps_uid: "subnet-1",
    encrypted_payload: null,
    timestamp: "1",
    l1_block_number: null,
})

beforeEach(() => {
    getByUID.mockReset()
    getByOriginalHashes.mockReset()
    getByOriginalHashes.mockResolvedValue([])
    getSummaryByUIDAndStatus.mockReset()
    getSummaryByUIDAndStatus.mockResolvedValue({ count: 0, oldestTimestamp: null, newestTimestamp: null })
    getSubnetTransactions.mockReset()
})

describe("getL2PSNonce", () => {
    const ADDRESS = "0x" + "ab".repeat(32)
    const call = async (data: unknown) => {
        const response: any = {}
        await l2psHandlers.getL2PSNonce(data as any, response)
        return response
    }

    beforeEach(() => {
        readL2PSNonce.mockReset()
        readL2PSNonce.mockResolvedValue(0)
    })

    it("answers the account's L2PS nonce in the subnet, as a number", async () => {
        readL2PSNonce.mockResolvedValue(7)
        const response = await call({ l2psUid: "subnet-1", address: ADDRESS })
        expect(response.result).toBe(200)
        expect(response.response).toBe(7)
        expect(readL2PSNonce).toHaveBeenCalledWith(ADDRESS, "subnet-1")
    })

    it("reads an address given without 0x or in upper case as the stored key", async () => {
        await call({ l2psUid: "subnet-1", address: "AB".repeat(32) })
        expect(readL2PSNonce).toHaveBeenCalledWith(ADDRESS, "subnet-1")
    })

    it("answers 0 for an account that never settled in the subnet", async () => {
        const response = await call({ l2psUid: "subnet-1", address: ADDRESS })
        expect(response.response).toBe(0)
    })

    it("refuses a missing or malformed uid or address before reading anything", async () => {
        const bad = [
            {},
            { address: ADDRESS },
            { l2psUid: "", address: ADDRESS },
            { l2psUid: 5, address: ADDRESS },
            { l2psUid: "a:b", address: ADDRESS },
            { l2psUid: "x".repeat(129), address: ADDRESS },
            { l2psUid: "subnet-1" },
            { l2psUid: "subnet-1", address: "0x1234" },
            { l2psUid: "subnet-1", address: { length: 66 } },
            { l2psUid: "subnet-1", address: ADDRESS + "00" },
        ]
        for (const data of bad) expect((await call(data)).result).toBe(400)
        expect(readL2PSNonce).not.toHaveBeenCalled()
    })

    it("answers 500 without the database's words when the read fails", async () => {
        readL2PSNonce.mockRejectedValue(new Error("connection refused at 10.0.0.5"))
        const response = await call({ l2psUid: "subnet-1", address: ADDRESS })
        expect(response.result).toBe(500)
        expect(JSON.stringify(response)).not.toContain("10.0.0.5")
    })
})

describe("getL2PSMempoolInfo", () => {
    it("reports the backlog from a summary, never by loading the queue", async () => {
        getSummaryByUIDAndStatus.mockResolvedValue({
            count: 250_000,
            oldestTimestamp: "1700000000000",
            newestTimestamp: "1700000900000",
        })

        // The endpoint is reachable by any peer, so repeated calls must stay cheap.
        for (let call = 0; call < 50; call++) {
            const response: any = {}
            await l2psHandlers.getL2PSMempoolInfo({ l2psUid: "subnet-1" } as any, response)
            expect(response.result).toBe(200)
            expect(response.response).toEqual({
                l2psUid: "subnet-1",
                transactionCount: 250_000,
                lastTimestamp: "1700000900000",
                oldestTimestamp: "1700000000000",
            })
        }
        expect(getByUID).not.toHaveBeenCalled()
    })

    it("reports an empty queue as zero timestamps", async () => {
        const response: any = {}
        await l2psHandlers.getL2PSMempoolInfo({ l2psUid: "subnet-1" } as any, response)

        expect(response.response.transactionCount).toBe(0)
        expect(response.response.lastTimestamp).toBe(0)
        expect(response.response.oldestTimestamp).toBe(0)
    })
})

describe("getL2PSTransactions", () => {
    it("reserves reads for a validator with a cold Omni cache and a warm HTTP cache", async () => {
        let release!: () => void
        const held = new Promise<void>(resolve => { release = resolve })
        getSubnetTransactions.mockImplementation(async () => {
            await held
            return { rows: [], nextCursor: 0, hasMore: false }
        })
        const read = (sender: string, ip = "192.0.2.1") =>
            l2psHandlers.getL2PSTransactions({ l2psUid: "subnet-1" } as any, {} as any, sender, ip)
        // The handler receives the verified sender from the transport.
        const keys = Array.from({ length: 32 }, () => {
            const { publicKey } = generateKeyPairSync("ed25519")
            return "0x" + publicKey.export({ type: "spki", format: "der" }).subarray(-32).toString("hex")
        })
        jest.mock("../server_rpc", () => ({ emptyResponse: {} }))
        jest.mock("./index", () => ({ handlerRegistry: l2psHandlers }))
        const { handleNodeCall } = await import("../../omniprotocol/protocol/handlers/control")
        const { encodeNodeCallRequest, decodeNodeCallResponse } = await import("../../omniprotocol/serialization/control")
        const payload = encodeNodeCallRequest({
            method: "nodeCall", params: [{ message: "getL2PSTransactions", data: { l2psUid: "subnet-1" } }],
        })
        const omniRead = async (peerIdentity: string) => decodeNodeCallResponse(await handleNodeCall({
            message: { payload }, context: { peerIdentity, isAuthenticated: true, remoteAddress: "192.0.2.2" },
        } as any) as Buffer)
        const signed = keys.map((key, i) => read(key, `203.0.113.${i + 1}`))
        await new Promise(resolve => setTimeout(resolve, 10))
        const active = getSubnetTransactions.mock.calls.length
        refreshValidatorKeys.mockClear()
        const anonymous = Array.from({ length: 6 + 192 - keys.length }, (_, i) =>
            read("", `198.51.100.${i + 1}`),
        )
        await new Promise(resolve => setTimeout(resolve, 10))
        const anonymousRefreshes = refreshValidatorKeys.mock.calls.length
        cachedKeys.clear()
        const peer = omniRead(validator)
        const overflow = omniRead(keys[0])
        await new Promise(resolve => setTimeout(resolve, 10))
        const withValidator = getSubnetTransactions.mock.calls.length
        refreshValidatorKeys.mockRejectedValueOnce(new Error("refresh failed"))
        const failed = read(validator)
        const http = read(validator)
        await Bun.sleep(10)
        const withHttp = getSubnetTransactions.mock.calls.length
        release()
        const replies = await Promise.all([...signed, ...anonymous])
        expect(active).toBe(6)
        expect(withValidator).toBe(7)
        expect((await failed).result).toBe(503)
        expect(withHttp).toBe(8)
        expect((await http).result).toBe(200)
        expect(anonymousRefreshes).toBe(0)
        expect((await peer).status).toBe(200)
        expect((await overflow).status).toBe(503)
        expect(replies.every(reply => reply.result === 200)).toBe(true)
    })

    it("leaves a block pool slot free for a caller with ten outstanding history reads", async () => {
        let release!: () => void
        const held = new Promise<void>(resolve => { release = resolve })
        getSubnetTransactions.mockImplementation(async () => {
            await held
            return { rows: [], nextCursor: 0, hasMore: false }
        })
        const sender = "0xabc"
        const calls = Array.from({ length: 10 }, () => {
            const response: any = {}
            return l2psHandlers.getL2PSTransactions({ l2psUid: "subnet-1" } as any, response, sender, "192.0.2.1")
        })
        await new Promise(resolve => setTimeout(resolve, 20))
        expect(getSubnetTransactions).toHaveBeenCalledTimes(2)
        const otherResponse: any = {}
        const otherCaller = l2psHandlers.getL2PSTransactions(
            { l2psUid: "subnet-1" } as any, otherResponse, "", "192.0.2.2",
        )
        await new Promise(resolve => setTimeout(resolve, 20))
        expect(getSubnetTransactions).toHaveBeenCalledTimes(3)
        // Two active reads and eight queued reads fill the caller's history allowance.
        const getBlocks = async () => ({ result: 200, response: [], extra: {} })
        const blockReply = await pageReads.run(callerKey(sender, "192.0.2.1"), getBlocks)
        release()
        const replies = await Promise.all([...calls, otherCaller])
        expect(blockReply.result).toBe(200)
        expect(replies.map(reply => reply.result)).toEqual(Array(11).fill(200))
        expect(getSubnetTransactions).toHaveBeenCalledTimes(11)
    })

    it("returns the requested small rows across database batches", async () => {
        const rows = Array.from({ length: 70 }, (_, index) => ({
            ...legacyRow(index + 1), encrypted_payload: { id: index + 1 },
        }))
        getSubnetTransactions.mockImplementation(async (_uid: string, limit: number, from: { afterId: number }) => {
            const remaining = rows.slice(from.afterId)
            const batch = remaining.slice(0, limit)
            return { rows: batch, nextCursor: batch.at(-1)?.id ?? from.afterId, hasMore: remaining.length > limit }
        })
        const response: any = {}
        await l2psHandlers.getL2PSTransactions({ l2psUid: "subnet-1", limit: 70 } as any, response)
        expect(response.result).toBe(200)
        expect(response.response.count).toBe(70)
        expect(response.response.nextCursor).toBe(70)
        expect(response.response.hasMore).toBe(false)
        expect(getSubnetTransactions).toHaveBeenCalledTimes(3)
    })

    it("ends a full history page at the reply byte limit and provides a continuation cursor", async () => {
        const rows = Array.from({ length: 100 }, (_, index) => ({
            ...legacyRow(index + 1),
            encrypted_payload: { data: "x".repeat(200_000) },
        }))
        getSubnetTransactions.mockImplementation(async (_uid: string, limit: number, from: { afterId: number }) => {
            const remaining = rows.slice(from.afterId)
            return {
                rows: remaining.slice(0, limit),
                nextCursor: Math.min(from.afterId + limit, rows.length),
                hasMore: remaining.length > limit,
            }
        })
        const response: any = {}
        await l2psHandlers.getL2PSTransactions({ l2psUid: "subnet-1", limit: 100 } as any, response)
        expect(response.result).toBe(200)
        expect(Buffer.byteLength(JSON.stringify(response))).toBeLessThanOrEqual(READ_PAGE_MAX_BYTES)
        expect(response.response.hasMore).toBe(true)
        expect(response.response.nextCursor).toBe(response.response.count)
    })
    it("recovers a legacy row's ciphertext from the queue after it has been batched", async () => {
        getSubnetTransactions.mockResolvedValue({
            rows: [legacyRow(1), legacyRow(2)],
            nextCursor: 2,
            hasMore: false,
        })
        const queue = [
            { original_hash: "orig-1", status: "batched", encrypted_tx: { hash: "enc-1" } },
            { original_hash: "orig-2", status: "confirmed", encrypted_tx: { hash: "enc-2" } },
        ]
        getByOriginalHashes.mockImplementation(
            async (_uid: unknown, hashes: unknown, statuses: unknown) =>
                queue.filter(
                    tx => (hashes as string[]).includes(tx.original_hash) && (statuses as string[]).includes(tx.status),
                ),
        )

        const response: any = {}
        await l2psHandlers.getL2PSTransactions({ l2psUid: "subnet-1" } as any, response)

        expect(response.result).toBe(200)
        expect(response.response.transactions.map((t: any) => t.encrypted_tx.hash)).toEqual([
            "enc-1",
            "enc-2",
        ])
        expect(response.response.unrecoverable).toBe(0)
        expect(getByUID).not.toHaveBeenCalled()
    })

    it("looks up only the legacy rows of the page, never the subnet's whole queue", async () => {
        getSubnetTransactions.mockResolvedValue({
            rows: [
                { ...legacyRow(1), encrypted_payload: { hash: "enc-1" } },
                legacyRow(2),
                { ...legacyRow(3), encrypted_payload: { hash: "enc-3" } },
            ],
            nextCursor: 3,
            hasMore: false,
        })

        const response: any = {}
        await l2psHandlers.getL2PSTransactions({ l2psUid: "subnet-1" } as any, response)

        expect(getByUID).not.toHaveBeenCalled()
        expect(getByOriginalHashes).toHaveBeenCalledTimes(1)
        expect(getByOriginalHashes.mock.calls[0][1]).toEqual(["orig-2"])
    })

    it("does not touch the queue when every row carries its ciphertext", async () => {
        getSubnetTransactions.mockResolvedValue({
            rows: [{ ...legacyRow(1), encrypted_payload: { hash: "enc-1" } }],
            nextCursor: 1,
            hasMore: false,
        })

        const response: any = {}
        await l2psHandlers.getL2PSTransactions({ l2psUid: "subnet-1" } as any, response)

        expect(response.response.transactions).toHaveLength(1)
        expect(getByUID).not.toHaveBeenCalled()
    })
})
