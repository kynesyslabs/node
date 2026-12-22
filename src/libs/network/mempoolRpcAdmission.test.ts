/**
 * The `mempool` method is the validators' mempool merge, which admits txs
 * without the nonce, balance and fee checks of a submit. It is therefore
 * open only to a signed request from a merge-eligible validator, over every
 * transport that reaches it, and a payload that cannot be a pool is refused
 * before any validation work.
 */

import { beforeEach, describe, expect, it, jest, mock } from "bun:test"

const STAKED = "0x" + "11".repeat(32)
const OUTSIDER = "0x" + "22".repeat(32)

const quietLog = { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), warning: jest.fn(), error: jest.fn(), only: jest.fn() }
const receive = jest.fn(async (..._args: unknown[]) => ({
    success: true,
    mempool: [{ hash: "0xdiff" }],
}))
const contributePeerlist = jest.fn()

mock.module("src/utilities/logger", () => ({ __esModule: true, default: quietLog }))
mock.module("src/utilities/sharedState", () => ({ getSharedState: { publicKeyHex: "0xself" } }))
mock.module("src/libs/consensus/mergePeerEligibility", () => ({
    isMergePeerEligible: async (key: string) => key.toLowerCase() === STAKED,
}))
const unpooledAtRound = jest.fn(async (hashes: string[]) => hashes.filter(hash => hash !== "0xheld"))
mock.module("src/libs/blockchain/mempool", () => ({ __esModule: true, default: { receive, unpooledAtRound } }))
mock.module("src/libs/consensus/v2/routines/peerlistMerge", () => ({
    contributePeerlist,
    localPeerlistContribution: async () => ["obs"],
}))
mock.module("src/libs/peer/PeerManager", () => ({ __esModule: true, default: {} }))
mock.module("./routines/transactions/handleL2PS", () => ({ __esModule: true, default: jest.fn() }))
mock.module("./routines/transactions/demosWork/handleDemosWorkRequest", () => ({ __esModule: true, default: jest.fn() }))
mock.module("src/features/multichain/XMDispatcher", () => ({ __esModule: true, default: {} }))
mock.module("./routines/transactions/handleWeb2ProxyRequest", () => ({ handleWeb2ProxyRequest: jest.fn() }))
mock.module("../utils/web2RequestUtils", () => ({ parseWeb2ProxyRequest: jest.fn() }))
mock.module("../peer", () => ({ Peer: class {} }))
mock.module("./rpcDispatch", () => ({ emptyResponse: { result: 0, response: "", require_reply: false, extra: null } }))
mock.module("./endpointValidation", () => ({ handleValidateTransaction: jest.fn() }))
mock.module("./endpointExecution", () => ({ handleExecuteTransaction: jest.fn() }))
mock.module("./endpointConsensus", () => ({ handleConsensusRequest: jest.fn() }))
mock.module("./endpointL2PSHash", () => ({ handleL2PSHashUpdate: jest.fn() }))

const { default: ServerHandlers } = await import("./endpointHandlers")
const { __resetMergeBudget, chargeMerge, reserveMergeBytes } = await import("./mergeBudget")
const { MERGE_BYTES_BURST } = await import("src/utilities/constants")

const envelope = (txs: unknown[]) => [{ txs, peerlist: [], blockRef: 5 }]

beforeEach(() => {
    __resetMergeBudget()
    receive.mockClear()
    contributePeerlist.mockClear()
})

describe("handleMempool sender gate", () => {
    it("refuses an anonymous caller and does no validation work", async () => {
        const res = await ServerHandlers.handleMempool(envelope([{ hash: "0x1" }]), "")
        expect(res.result).toBe(401)
        expect(receive).not.toHaveBeenCalled()
        expect(contributePeerlist).not.toHaveBeenCalled()
    })

    it("refuses an authenticated key that is not merge-eligible", async () => {
        const res = await ServerHandlers.handleMempool(envelope([{ hash: "0x1" }]), OUTSIDER)
        expect(res.result).toBe(401)
        expect(res.response).toMatch(/limited to validators/)
        expect(receive).not.toHaveBeenCalled()
    })

    it("merges for an eligible validator", async () => {
        const res = await ServerHandlers.handleMempool(envelope([{ hash: "0x1" }]), STAKED)
        expect(res.result).toBe(200)
        expect(receive).toHaveBeenCalledTimes(1)
        // The proof checks the merge starts are taken from this sender's bucket.
        expect(receive).toHaveBeenCalledWith([{ hash: "0x1" }], true, { from: STAKED, round: 5, mergePeer: STAKED })
        expect(res.response).toEqual({
            txs: [{ hash: "0xdiff" }],
            peerlist: ["obs"],
        })
        expect(contributePeerlist).toHaveBeenCalledTimes(1)
    })

    it("passes on who sent the request and for which round, so its identity txs count as vouched for", async () => {
        await ServerHandlers.handleMempool(envelope([{ hash: "0x1" }]), STAKED)
        expect(receive.mock.calls[0]).toEqual([[{ hash: "0x1" }], true, { from: STAKED, round: 5, mergePeer: STAKED }])
        receive.mockClear()
        await ServerHandlers.handleMempool([{ hash: "0x1" }], STAKED)
        expect(receive.mock.calls[0]).toEqual([[{ hash: "0x1" }], true, { from: STAKED, mergePeer: STAKED }])
    })

    it("keeps the plain-list form working for an eligible validator", async () => {
        const res = await ServerHandlers.handleMempool([{ hash: "0x1" }], STAKED)
        expect(res.result).toBe(200)
        expect(res.response).toEqual([{ hash: "0xdiff" }])
    })
})

describe("handleMempool payload shape", () => {
    it("refuses a payload that is not a list of txs", async () => {
        const res = await ServerHandlers.handleMempool("junk", STAKED)
        expect(res.result).toBe(400)
        expect(receive).not.toHaveBeenCalled()
    })

    it("answers a pool sent as hashes with the txs the sender lacks and the hashes it wants", async () => {
        receive.mockImplementationOnce(async () => ({
            success: true,
            mempool: [{ hash: "0xheld" }, { hash: "0xours" }],
        }))
        const res = await ServerHandlers.handleMempool(
            [{ txs: [], peerlist: [], blockRef: 5, have: ["0xheld", "0xtheirs"] }],
            STAKED,
        )
        expect(res.result).toBe(200)
        const reply = res.response as { txs: Array<{ hash: string }>; want: string[] }
        expect(reply.txs.map(t => t.hash)).toEqual(["0xours"])
        expect(reply.want).toEqual(["0xtheirs"])
    })

    it("names no wanted hashes to a sender that sent none, and refuses hashes that are not strings", async () => {
        receive.mockImplementation(async () => ({ success: true, mempool: [] }))
        const plain = await ServerHandlers.handleMempool(envelope([]), STAKED)
        expect((plain.response as { want?: unknown }).want).toBeUndefined()
        const bad = await ServerHandlers.handleMempool(
            [{ txs: [], peerlist: [], blockRef: 5, have: ["0xa", 7] }],
            STAKED,
        )
        expect(bad.result).toBe(400)
    })

    it("replies with no more of its pool than one frame carries", async () => {
        // 20 MiB of txs the caller lacks: the reply is cut at the merge
        // payload cap, in pool order, and the rest goes in our own requests.
        const big = Array.from({ length: 200 }, (_, i) => ({
            hash: `0x${String(i).padStart(4, "0")}`,
            content: { pad: "x".repeat(100 * 1024) },
        }))
        receive.mockImplementationOnce(async () => ({ success: true, mempool: big }))
        const res = await ServerHandlers.handleMempool(envelope([]), STAKED)
        expect(res.result).toBe(200)
        const txs = (res.response as { txs: Array<{ hash: string }> }).txs
        expect(txs.length).toBeGreaterThan(0)
        expect(txs.length).toBeLessThan(big.length)
        expect(txs.map(t => t.hash)).toEqual(big.slice(0, txs.length).map(t => t.hash))
        expect(Buffer.byteLength(JSON.stringify(res.response))).toBeLessThan(16 * 1024 * 1024)
    })

    it("pages a pool larger than one reply, so the caller can fetch all of it", async () => {
        // Pool order is not hash order; pages follow the hash so a page
        // boundary does not move when the pool changes between requests.
        const big = Array.from({ length: 200 }, (_, i) => ({
            hash: `0x${String(i).padStart(4, "0")}`,
            content: { pad: "x".repeat(100 * 1024) },
        })).reverse()
        receive.mockImplementation(async () => ({ success: true, mempool: big }))
        const seen: string[] = []
        let after: string | undefined
        for (let page = 0; page < 10; page++) {
            const res = await ServerHandlers.handleMempool(
                [{ txs: [], peerlist: [], blockRef: 5, after }],
                STAKED,
            )
            expect(res.result).toBe(200)
            const reply = res.response as { txs: Array<{ hash: string }>; more?: boolean }
            expect(Buffer.byteLength(JSON.stringify(reply))).toBeLessThan(16 * 1024 * 1024)
            seen.push(...reply.txs.map(t => t.hash))
            if (!reply.more) break
            after = reply.txs[reply.txs.length - 1].hash
        }
        receive.mockImplementation(async () => ({ success: true, mempool: [{ hash: "0xdiff" }] }))
        expect(seen).toEqual(big.map(t => t.hash).sort())
    })

    it("refuses a batch longer than the pool can hold", async () => {
        const txs = Array.from({ length: 10_001 }, (_, i) => ({ hash: `0x${i}` }))
        const res = await ServerHandlers.handleMempool(envelope(txs), STAKED)
        expect(res.result).toBe(400)
        expect(receive).not.toHaveBeenCalled()
    })
})

describe("handleMempool sender budget", () => {
    it("refuses a validator's requests beyond its burst before any validation work", async () => {
        const codes: number[] = []
        for (let i = 0; i < 40; i++) {
            const res = await ServerHandlers.handleMempool(envelope([{ hash: "0x1" }]), STAKED)
            codes.push(res.result)
        }
        expect(codes.slice(0, 32).every(code => code !== 429)).toBe(true)
        expect(codes.slice(32).every(code => code === 429)).toBe(true)
        expect(receive).toHaveBeenCalledTimes(32)
    })

    it("counts one validator the same however its key is spelled", () => {
        const key = "0x" + "ab".repeat(32)
        for (let i = 0; i < 32; i++) expect(chargeMerge(key, [{}])).toBeNull()
        expect(chargeMerge(key.slice(2).toUpperCase(), [{}])).toBe("publisher_rate")
        expect(chargeMerge("0x" + "cd".repeat(32), [{}])).toBeNull()
    })

    it("refuses a validator whose merges carry more bytes than its budget, however few txs", () => {
        const key = "0x" + "ef".repeat(32)
        // Ten 1 MB txs a merge: well inside the tx and request budgets
        const big = Array.from({ length: 10 }, (_, i) => ({ hash: `0x${i}`, data: "x".repeat(1_000_000) }))
        expect(chargeMerge(key, big)).toBeNull()
        expect(chargeMerge(key, big)).toBeNull()
        expect(chargeMerge(key, big)).toBeNull()
        expect(chargeMerge(key, big)).toBe("publisher_merge_bytes")
        // A refused merge charges nothing: small merges still go through
        expect(chargeMerge(key, [{ hash: "0xsmall" }])).toBeNull()
        // Other validators keep their own budget
        expect(chargeMerge("0x" + "12".repeat(32), big)).toBeNull()
    })

    it("refuses a validator that hands over more txs than its budget", async () => {
        const full = Array.from({ length: 10_000 }, (_, i) => ({ hash: `0x${i}` }))
        for (let i = 0; i < 4; i++) {
            const res = await ServerHandlers.handleMempool(envelope(full), STAKED)
            expect(res.result).not.toBe(429)
        }
        const res = await ServerHandlers.handleMempool(envelope(full), STAKED)
        expect(res.result).toBe(429)
        expect(res.response).toBe("Mempool exchange over budget")
    })

    it("charges merge bytes before refusing an oversized tx list", async () => {
        const oversized = Array.from({ length: 10_001 }, (_, i) => ({ hash: `0x${i}` }))
        const rawBytes = 16 * 1024 * 1024
        expect((await ServerHandlers.handleMempool(envelope(oversized), STAKED, { rawBytes })).result).toBe(400)
        expect((await ServerHandlers.handleMempool(envelope(oversized), STAKED, { rawBytes })).result).toBe(400)
        expect((await ServerHandlers.handleMempool(envelope(oversized), STAKED, { rawBytes })).result).toBe(429)
        expect(receive).not.toHaveBeenCalled()
    })

    it("respects bytes already reserved by an earlier layer", async () => {
        const payload = envelope([{ hash: "0x1", data: "x".repeat(1024) }])
        expect(reserveMergeBytes(STAKED, MERGE_BYTES_BURST)).toBeNull()
        const res = await ServerHandlers.handleMempool(payload, STAKED, {
            rawBytes: 2048,
            reservedBytes: 2048,
        })
        expect(res.result).toBe(200)
        expect(receive).toHaveBeenCalledTimes(1)
    })
})
