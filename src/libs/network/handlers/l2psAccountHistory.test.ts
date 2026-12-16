/**
 * The authenticated history reply used to carry only the message string, so a
 * member could not recover a structured payload sent to them through the
 * subnet. These pin the reply shape with the real payload resolver and only
 * the signature check, the table read and the subnet key stubbed.
 */

import { beforeEach, describe, expect, it, jest } from "bun:test"
import { MAX_HISTORY_AUTH_MESSAGE_BYTES } from "@/libs/l2ps/historyAuth"
import { PUBLIC_READ_PAGE_MAX_BYTES, READ_PAGE_MAX_BYTES } from "src/utilities/constants"

const getAccountTransactions = jest.fn()
const decryptTx = jest.fn()
const verify = jest.fn(() => true)

jest.mock("../../l2ps/L2PSTransactionExecutor", () => ({ __esModule: true, default: { getAccountTransactions } }))

jest.mock("../../blockchain/l2ps_mempool", () => ({
    __esModule: true,
    default: {},
    L2PS_STATUS: {},
}))

// The pure-JS verify must never run here: any caller can send these.
const forgeVerify = jest.fn(() => true)
jest.mock("../../crypto/cryptography", () => ({
    __esModule: true,
    default: { verify: forgeVerify },
}))
jest.mock("src/libs/crypto/ed25519Native", () => ({ verifyEd25519Native: verify }))

jest.mock("@/libs/l2ps/parallelNetworks", () => ({
    __esModule: true,
    default: {
        getInstance: () => ({
            getL2PS: async () => ({ decryptTx }),
            loadL2PS: async () => null,
        }),
    },
}))

const NODE_KEY = "0x" + "ab".repeat(32)
jest.mock("src/utilities/sharedState", () => ({ getSharedState: { publicKeyHex: NODE_KEY } }))

// Every log level is a no-op; the handler's logging is not under test here.
jest.mock("src/utilities/logger", () => ({ __esModule: true, default: new Proxy({}, { get: () => jest.fn() }) }))

const { l2psHandlers, verifyHistorySignature } = await import("./l2psHandlers")

const structured = {
    data: ["native", { message: "rfq", envelope: { id: "chan-1", sig: "0xabc" } }],
}

const row = (id: number, overrides: Record<string, unknown> = {}) => ({
    id,
    hash: `h-${id}`,
    encrypted_hash: `e-${id}`,
    l1_batch_hash: null,
    type: "native",
    from_address: "0xfrom",
    to_address: "0xto",
    amount: 5n,
    status: "executed",
    timestamp: 10n,
    l1_block_number: null,
    execution_message: null,
    content: null,
    encrypted_payload: { id },
    ...overrides,
})

const request = () => ({
    l2psUid: "subnet-1",
    address: "0x" + "f0".repeat(32),
    signature: "0x" + "51".repeat(64),
    timestamp: String(Date.now()),
})

beforeEach(() => {
    getAccountTransactions.mockReset()
    decryptTx.mockReset()
    verify.mockReset()
    verify.mockReturnValue(true)
})

describe("getL2PSAccountTransactions", () => {
    it("counts an oversized row in the offset but omits it from transactions", async () => {
        const rows = [
            row(3), row(2, { encrypted_payload: { data: "x".repeat(READ_PAGE_MAX_BYTES) } }), row(1),
        ]
        getAccountTransactions.mockImplementation(async (_uid, _keys, take, offset) =>
            rows.slice(offset, offset + take),
        )
        decryptTx.mockResolvedValue({ content: structured })
        const read = async (offset: number) => {
            const reply: any = {}
            await l2psHandlers.getL2PSAccountTransactions({ ...request(), limit: 2, offset } as any, reply)
            expect(reply.result).toBe(200)
            return reply.response
        }
        const first = await read(0)
        expect(first).toMatchObject({ count: 1, hasMore: true, nextOffset: 1 })
        const last = await read(first.nextOffset)
        expect(last).toMatchObject({ count: 1, unrecoverable: 1, hasMore: false, nextOffset: 3 })
        expect(last.transactions[0].encrypted_payload).toEqual({ id: 1 })
    })

    it("returns a bounded page with the offset for the next page", async () => {
        const rows = Array.from({ length: 100 }, (_, index) =>
            row(100 - index, { encrypted_payload: { data: "x".repeat(200_000) } }),
        )
        getAccountTransactions.mockImplementation(async (_uid: string, _key: string[], take: number, offset: number,
            _since: number, after?: { id: number }) =>
            rows.filter(tx => !after || tx.id < after.id).slice(offset, offset + take),
        )
        decryptTx.mockResolvedValue({ content: structured })

        // An outside caller's page is held to PUBLIC_READ_PAGE_MAX_BYTES
        const seen: string[] = []
        let offset = 0
        let pages = 0
        for (;;) {
            const response: any = {}
            await l2psHandlers.getL2PSAccountTransactions({ ...request(), limit: 100, offset } as any, response)
            expect(response.result).toBe(200)
            expect(Buffer.byteLength(JSON.stringify(response))).toBeLessThanOrEqual(PUBLIC_READ_PAGE_MAX_BYTES)
            expect(response.response.count).toBeGreaterThan(0)
            expect(response.response.nextOffset).toBe(offset + response.response.count)
            seen.push(...response.response.transactions.map((tx: any) => tx.hash))
            offset = response.response.nextOffset
            pages++
            if (!response.response.hasMore) break
            expect(pages).toBeLessThan(100)
        }
        expect(pages).toBeGreaterThan(1)
        expect(seen).toEqual(rows.map(tx => tx.hash))
    })
    it("keeps a page in order when a newer row arrives between batches", async () => {
        const rows = Array.from({ length: 120 }, (_, index) => row(120 - index))
        getAccountTransactions.mockImplementation(async (_uid: string, _key: string[], take: number, offset: number,
            _since: number, after?: { timestamp: bigint; id: number }) => {
            const page = rows.filter(tx => !after || tx.timestamp < after.timestamp ||
                (tx.timestamp === after.timestamp && tx.id < after.id)).slice(offset, offset + take)
            if (!after && rows.length === 120) rows.unshift(row(121))
            return page
        })
        decryptTx.mockResolvedValue({ content: structured })

        const response: any = {}
        await l2psHandlers.getL2PSAccountTransactions({ ...request(), limit: 100 } as any, response)

        expect(response.result).toBe(200)
        expect(response.response.transactions.map((tx: { hash: string }) => tx.hash)).toEqual(
            Array.from({ length: 100 }, (_, index) => `h-${120 - index}`),
        )
        expect(response.response.nextOffset).toBe(100)
    })
    it("returns the decrypted content next to the existing fields", async () => {
        getAccountTransactions.mockResolvedValue([row(1)])
        decryptTx.mockResolvedValue({ content: structured })

        const response: any = {}
        await l2psHandlers.getL2PSAccountTransactions(request() as any, response)

        expect(response.result).toBe(200)
        expect(response.response.transactions).toEqual([
            {
                hash: "h-1",
                encrypted_hash: "e-1",
                l1_batch_hash: null,
                type: "native",
                from: "0xfrom",
                to: "0xto",
                amount: "5",
                status: "executed",
                timestamp: "10",
                l1_block_number: null,
                execution_message: "rfq",
                content: structured,
                encrypted_payload: { id: 1 },
            },
        ])
        expect(decryptTx).toHaveBeenCalledTimes(1)
    })

    it("answers null content for an unreadable row without failing the page", async () => {
        getAccountTransactions.mockResolvedValue([row(1), row(2)])
        decryptTx
            .mockRejectedValueOnce(new Error("wrong subnet key"))
            .mockResolvedValueOnce({ content: structured })

        const response: any = {}
        await l2psHandlers.getL2PSAccountTransactions(request() as any, response)

        expect(response.result).toBe(200)
        expect(response.response.transactions[0].content).toBeNull()
        expect(response.response.transactions[0].execution_message).toBeNull()
        expect(response.response.transactions[1].content).toEqual(structured)
    })

    it("returns no content to a caller whose signature does not verify", async () => {
        verify.mockReturnValue(false)

        const response: any = {}
        await l2psHandlers.getL2PSAccountTransactions(request() as any, response)

        expect(response.result).toBe(403)
        expect(getAccountTransactions).not.toHaveBeenCalled()
        expect(decryptTx).not.toHaveBeenCalled()
    })

    it("refuses padded, leading-zero and trailing-character timestamps before signature verification", async () => {
        const now = Date.now()
        const ts = now.toString()
        const invalidTimestamps = [
            ts + "A".repeat(100_000),
            "0".repeat(100_000) + ts,
            "0" + ts,
            ts + "abc",
            ts + ":extra",
        ]
        for (const timestamp of invalidTimestamps) {
            for (const extra of [{}, { signatureVersion: 2, host: NODE_KEY }]) {
                verify.mockClear()
                const response: any = {}
                await l2psHandlers.getL2PSAccountTransactions(
                    { ...request(), ...extra, timestamp } as any,
                    response,
                    "",
                )
                expect(response.result).toBe(400)
                expect(verify).not.toHaveBeenCalled()
                expect(getAccountTransactions).not.toHaveBeenCalled()
            }
        }
    })

    it("passes bounded signed messages to verify for honest v1 and v2 requests", async () => {
        getAccountTransactions.mockResolvedValue([])
        const ts = Date.now().toString()
        for (const extra of [{}, { signatureVersion: 2, host: NODE_KEY }]) {
            verify.mockClear()
            const response: any = {}
            await l2psHandlers.getL2PSAccountTransactions(
                { ...request(), ...extra, timestamp: ts } as any,
                response,
                "",
            )
            expect(response.result).toBe(200)
            expect(verify).toHaveBeenCalledTimes(1)
            const [signedMessage] = verify.mock.calls[0] as unknown as [string]
            expect(Buffer.byteLength(signedMessage, "utf8")).toBeLessThanOrEqual(MAX_HISTORY_AUTH_MESSAGE_BYTES)
        }
    })

    it("refuses a signed message exceeding the byte bound before calling verify", async () => {
        const req = request()
        const oversized = "a".repeat(MAX_HISTORY_AUTH_MESSAGE_BYTES + 1)
        const okOversized = await verifyHistorySignature(oversized, req.signature, req.address)
        expect(okOversized).toBe(false)
        expect(verify).not.toHaveBeenCalled()

        const atLimit = "a".repeat(MAX_HISTORY_AUTH_MESSAGE_BYTES)
        const okAtLimit = await verifyHistorySignature(atLimit, req.signature, req.address)
        expect(okAtLimit).toBe(true)
        expect(verify).toHaveBeenCalledTimes(1)
    })

    it("checks the signature natively, refusing malformed hex before it", async () => {
        const req = request()
        expect(await verifyHistorySignature("m", req.signature, req.address)).toBe(true)
        expect(await verifyHistorySignature("m", "0x" + "51".repeat(63), req.address)).toBe(false)
        expect(await verifyHistorySignature("m", req.signature, "0x" + "zz".repeat(32))).toBe(false)
        expect(verify).toHaveBeenCalledTimes(1)
        expect(forgeVerify).not.toHaveBeenCalled()
    })
})
