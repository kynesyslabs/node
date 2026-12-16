/**
 * How far one sync run follows a peer's pages.
 *
 * The peer decides what "more" means, so the node has to bound the run
 * itself: it continues only while the peer's cursor moves, and never past a
 * fixed number of pages.
 */

import { afterEach, beforeEach, describe, expect, it, jest } from "bun:test"

const addTransaction = jest.fn(async () => ({ success: true }))

jest.mock("@/libs/blockchain/l2ps_mempool", () => ({
    __esModule: true,
    default: { addTransaction },
}))

jest.mock("@/libs/peer", () => ({ Peer: class {} }))

let staked = true
jest.mock("@/libs/consensus/stakedSet", () => ({ isStaked: async () => staked }))
let rowRefusal: (tx: { hash: string }) => string | null = () => null
jest.mock("@/libs/l2ps/syncedRowRefusal", () => ({
    syncedL2PSRowRefusal: async (_uid: string, tx: { hash: string }) => rowRefusal(tx),
}))

jest.mock("@/utilities/sharedState", () => ({ getSharedState: {} }))

jest.mock("@/utilities/logger", () => ({
    __esModule: true,
    default: {
        debug: jest.fn(),
        info: jest.fn(),
        warn: jest.fn(),
        warning: jest.fn(),
        error: jest.fn(),
        only: jest.fn(),
    },
}))

import log from "@/utilities/logger"
import {
    clearL2PSSyncCursors,
    discoverL2PSParticipants,
    MAX_SYNC_CONTINUATIONS,
    MAX_SYNC_PAGES_PER_RUN,
    SYNC_PAGE_LIMIT,
    setL2PSSyncContinueDelay,
    syncL2PSWithPeer,
} from "./L2PSConcurrentSync"

type Page = { transactions: unknown[]; nextCursor?: number; hasMore?: boolean }

function peerServing(pageFor: (cursor: number) => Page) {
    const cursors: number[] = []
    const peer = {
        identity: "peer-1",
        call: jest.fn(async (request: any) => {
            const cursor = request.params[0].data.cursor
            cursors.push(cursor)
            return { result: 200, response: pageFor(cursor) }
        }),
    }
    return { peer: peer as never, cursors }
}

const hex = (n: number) => n.toString(16).padStart(64, "0")
const tx = (n: number) => ({
    original_hash: `orig-${n}`,
    encrypted_tx: { hash: hex(n), content: { data: [] } },
})

beforeEach(() => {
    staked = true
    rowRefusal = () => null
    clearL2PSSyncCursors()
    addTransaction.mockClear()
    // Far enough out that a continuation never fires inside a case that
    // does not wait for it.
    setL2PSSyncContinueDelay(60_000)
})

afterEach(() => {
    setL2PSSyncContinueDelay(1_000)
})

describe("syncL2PSWithPeer", () => {
    it("follows the peer's cursor until it says there is no more", async () => {
        const { peer, cursors } = peerServing(cursor =>
            cursor < 3
                ? { transactions: [tx(cursor + 1)], nextCursor: cursor + 1, hasMore: true }
                : { transactions: [], nextCursor: 3, hasMore: false },
        )

        await syncL2PSWithPeer(peer, "subnet-1")

        expect(cursors).toEqual([0, 1, 2, 3])
        expect(addTransaction).toHaveBeenCalledTimes(3)
    })

    it("stops when the peer claims more but its cursor does not move", async () => {
        const { peer, cursors } = peerServing(() => ({
            transactions: [tx(1)],
            nextCursor: 0,
            hasMore: true,
        }))

        await syncL2PSWithPeer(peer, "subnet-1")

        expect(cursors).toEqual([0])
    })

    it("stops when the peer claims more and sends no cursor", async () => {
        const { peer, cursors } = peerServing(() => ({ transactions: [tx(1)], hasMore: true }))

        await syncL2PSWithPeer(peer, "subnet-1")

        expect(cursors).toEqual([0])
    })

    it("carries on by itself after the cap until the backlog is drained", async () => {
        setL2PSSyncContinueDelay(1)
        const total = MAX_SYNC_PAGES_PER_RUN * 2 + 5
        const { peer, cursors } = peerServing(cursor => ({
            transactions: [tx(cursor + 1)],
            nextCursor: cursor + 1,
            hasMore: cursor + 1 < total,
        }))

        await syncL2PSWithPeer(peer, "subnet-1")
        expect(cursors).toHaveLength(MAX_SYNC_PAGES_PER_RUN)

        for (let i = 0; i < 200 && addTransaction.mock.calls.length < total; i++) {
            await new Promise(r => setTimeout(r, 5))
        }
        expect(addTransaction).toHaveBeenCalledTimes(total)
        expect(new Set(cursors).size).toBe(cursors.length)
    })

    it("does not start a second run for a peer while one is in progress", async () => {
        let release!: () => void
        const gate = new Promise<void>(r => (release = r))
        const peer = {
            identity: "peer-1",
            call: jest.fn(async () => {
                await gate
                return { result: 200, response: { transactions: [], nextCursor: 0, hasMore: false } }
            }),
        }
        const first = syncL2PSWithPeer(peer as never, "subnet-1")
        await syncL2PSWithPeer(peer as never, "subnet-1")
        release()
        await first
        expect(peer.call).toHaveBeenCalledTimes(1)
    })

    it("pulls at most a bounded number of pages per run, and resumes where it stopped", async () => {
        const { peer, cursors } = peerServing(cursor => ({
            transactions: [tx(cursor + 1)],
            nextCursor: cursor + 1,
            hasMore: true,
        }))

        await syncL2PSWithPeer(peer, "subnet-1")
        expect(cursors).toHaveLength(MAX_SYNC_PAGES_PER_RUN)

        await syncL2PSWithPeer(peer, "subnet-1")
        expect(cursors[MAX_SYNC_PAGES_PER_RUN]).toBe(MAX_SYNC_PAGES_PER_RUN)
    })

    it("moves past a page of rows the peer could not serve", async () => {
        const { peer, cursors } = peerServing(cursor =>
            cursor === 0
                ? { transactions: [], nextCursor: 5, hasMore: true }
                : { transactions: [tx(6)], nextCursor: 6, hasMore: false },
        )

        await syncL2PSWithPeer(peer, "subnet-1")

        expect(cursors).toEqual([0, 5])
        expect(addTransaction).toHaveBeenCalledTimes(1)
    })

    it("asks for a bounded page and stores no more than that of the answer", async () => {
        const { peer } = peerServing(() => ({
            transactions: Array.from({ length: SYNC_PAGE_LIMIT * 3 }, (_, i) => tx(i + 1)),
            nextCursor: SYNC_PAGE_LIMIT * 3,
            hasMore: false,
        }))

        await syncL2PSWithPeer(peer, "subnet-1")

        const request = (peer as any).call.mock.calls[0][0]
        expect(request.params[0].data.limit).toBe(SYNC_PAGE_LIMIT)
        expect(addTransaction).toHaveBeenCalledTimes(SYNC_PAGE_LIMIT)
    })

    it("does not move its cursor past rows it dropped from an oversized page", async () => {
        // The cursor covers every row the peer sent; keeping only the first
        // SYNC_PAGE_LIMIT and taking that cursor would skip the rest for good.
        setL2PSSyncContinueDelay(1)
        const { peer, cursors } = peerServing(cursor => ({
            transactions: Array.from({ length: SYNC_PAGE_LIMIT * 3 }, (_, i) => tx(cursor + i + 1)),
            nextCursor: cursor + SYNC_PAGE_LIMIT * 3,
            hasMore: true,
        }))

        await syncL2PSWithPeer(peer, "subnet-1")
        await new Promise(r => setTimeout(r, 50))
        expect(cursors).toEqual([0])

        await syncL2PSWithPeer(peer, "subnet-1")
        expect(cursors).toEqual([0, 0])
    })

    it("stores 12,001 distinct small rows after a single peer discovery", async () => {
        setL2PSSyncContinueDelay(1)
        const total = 12_001
        const limits = new Set<number>()
        const peer = {
            identity: "new-peer",
            async call(request: any) {
                const { message, data } = request.params[0]
                if (message === "getL2PSParticipationById") {
                    return { result: 200, response: { participating: true } }
                }
                const { cursor, limit } = data
                limits.add(limit)
                const nextCursor = Math.min(cursor + limit, total)
                const transactions = Array.from({ length: nextCursor - cursor }, (_, i) => tx(cursor + i + 1))
                return { result: 200, response: { transactions, nextCursor, hasMore: nextCursor < total } }
            },
        }

        await discoverL2PSParticipants([peer as never], ["new-subnet"])
        for (let i = 0; i < 400 && addTransaction.mock.calls.length < total; i++) {
            await new Promise(r => setTimeout(r, 5))
        }
        expect(limits).toEqual(new Set([32]))
        expect(addTransaction).toHaveBeenCalledTimes(total)
        const hashes = addTransaction.mock.calls.map((call: any[]) => call[1].hash)
        expect(hashes).toEqual(Array.from({ length: total }, (_, i) => hex(i + 1)))
    })

    for (const [response, extra] of [
        ["Connection refused", { code: "ECONNREFUSED", url: "http://localhost" }],
        ["Connection lost", { code: "ECONNRESET", transport: "omni" }],
    ] as const) {
        it(`does not schedule a busy retry for ${response}`, async () => {
            setL2PSSyncContinueDelay(1)
            let calls = 0
            const peer = {
                identity: extra.code,
                async call() {
                    calls++
                    return { result: 503, response, extra, require_reply: false }
                },
            }
            await syncL2PSWithPeer(peer as never, "subnet-1")
            await Bun.sleep(50)
            expect(calls).toBe(1)
        })
    }

    it("delays busy retries at the last successful cursor and stops at the continuation budget", async () => {
        setL2PSSyncContinueDelay(10)
        const cursors: number[] = []
        const peer = {
            identity: "busy-peer",
            async call(request: any) {
                cursors.push(request.params[0].data.cursor)
                if (cursors.length === 1) {
                    return { result: 200, response: { transactions: [tx(1)], nextCursor: 7, hasMore: true } }
                }
                return { result: 503, extra: { reason: "busy" }, response: { error: "busy", retryAfterSeconds: 86400, nextCursor: 99 } }
            },
        }

        const started = Date.now()
        await syncL2PSWithPeer(peer as never, "subnet-1")
        expect(cursors).toEqual([0, 7])
        for (let i = 0; i < 200 && cursors.length < MAX_SYNC_CONTINUATIONS + 2; i++) {
            await Bun.sleep(5)
        }
        expect(Date.now() - started).toBeGreaterThanOrEqual(8 * MAX_SYNC_CONTINUATIONS)
        await Bun.sleep(100)
        expect(cursors).toEqual([0, ...Array(MAX_SYNC_CONTINUATIONS + 1).fill(7)])
    })

    it("stops scheduling its own runs against a peer that never runs out", async () => {
        // A peer answering "more" with a rising cursor for ever would keep
        // this node pulling and storing its pages without end.
        setL2PSSyncContinueDelay(1)
        const { peer, cursors } = peerServing(cursor => ({
            transactions: [tx(cursor + 1)],
            nextCursor: cursor + 1,
            hasMore: true,
        }))
        const bound = MAX_SYNC_PAGES_PER_RUN * (MAX_SYNC_CONTINUATIONS + 1)

        await syncL2PSWithPeer(peer, "subnet-1")
        for (let i = 0; i < 400 && cursors.length < bound; i++) {
            await new Promise(r => setTimeout(r, 5))
        }
        await new Promise(r => setTimeout(r, 100))
        expect(cursors).toHaveLength(bound)

        // A regular trigger starts a fresh bounded chain: the bound is per
        // trigger, so the peer alone still cannot drive work without end.
        await syncL2PSWithPeer(peer, "subnet-1")
        for (let i = 0; i < 400 && cursors.length < 2 * bound; i++) {
            await new Promise(r => setTimeout(r, 5))
        }
        await new Promise(r => setTimeout(r, 100))
        expect(cursors).toHaveLength(2 * bound)
    })

    it("drains a backlog longer than one chain on the next regular trigger", async () => {
        setL2PSSyncContinueDelay(1)
        const bound = MAX_SYNC_PAGES_PER_RUN * (MAX_SYNC_CONTINUATIONS + 1)
        const total = bound + MAX_SYNC_PAGES_PER_RUN * 3
        const { peer, cursors } = peerServing(cursor => ({
            transactions: [tx(cursor + 1)],
            nextCursor: cursor + 1,
            hasMore: cursor + 1 < total,
        }))

        await syncL2PSWithPeer(peer, "subnet-1")
        for (let i = 0; i < 400 && cursors.length < bound; i++) {
            await new Promise(r => setTimeout(r, 5))
        }
        await new Promise(r => setTimeout(r, 100))
        expect(cursors).toHaveLength(bound)

        await syncL2PSWithPeer(peer, "subnet-1")
        for (let i = 0; i < 400 && addTransaction.mock.calls.length < total; i++) {
            await new Promise(r => setTimeout(r, 5))
        }
        expect(addTransaction).toHaveBeenCalledTimes(total)
        expect(new Set(cursors).size).toBe(cursors.length)
    })
})

describe("synced rows with a malformed hash", () => {
    it("are dropped, and the valid ones in the same page are still stored", async () => {
        const bad = (hash: string) => ({
            original_hash: "orig-bad",
            encrypted_tx: { hash, content: { data: [] } },
        })
        const { peer } = peerServing(cursor =>
            cursor === 0
                ? {
                    transactions: [bad("enc-1"), bad("\u{1F600}".repeat(32)), bad(hex(10).toUpperCase()), tx(2)],
                    nextCursor: 1,
                    hasMore: false,
                }
                : { transactions: [], nextCursor: 1, hasMore: false },
        )

        const warning = log.warning as unknown as ReturnType<typeof jest.fn>
        warning.mockClear()

        await syncL2PSWithPeer(peer, "subnet-1")

        expect(addTransaction).toHaveBeenCalledTimes(1)
        expect((addTransaction.mock.calls[0] as any[])[1].hash).toBe(hex(2))
        // One line for the page, with the count, however many hashes were bad.
        const dropped = warning.mock.calls.filter(call => String(call[0]).includes("malformed hash"))
        expect(dropped).toHaveLength(1)
        expect(String(dropped[0][0])).toContain("Dropped 3 ")
    })
})

describe("sync sources and rows", () => {
    it("does not ask a peer that is not a staked validator for rows", async () => {
        staked = false
        const { peer, cursors } = peerServing(() => ({ transactions: [tx(1)], nextCursor: 1, hasMore: false }))
        await syncL2PSWithPeer(peer, "subnet-1")
        expect(cursors).toEqual([])
        expect(addTransaction).not.toHaveBeenCalled()
    })

    it("stores only the rows that are valid transactions of the subnet", async () => {
        rowRefusal = row => (row.hash === hex(2) ? null : "does not decrypt")
        const { peer } = peerServing(() => ({ transactions: [tx(1), tx(2), tx(3)], nextCursor: 1, hasMore: false }))
        await syncL2PSWithPeer(peer, "subnet-1")
        expect(addTransaction).toHaveBeenCalledTimes(1)
    })

    it("asks for a page again when its rows cannot be judged now", async () => {
        rowRefusal = () => {
            throw new Error("state read failed")
        }
        const { peer, cursors } = peerServing(() => ({ transactions: [tx(1)], nextCursor: 5, hasMore: true }))
        await syncL2PSWithPeer(peer, "subnet-1")
        rowRefusal = () => null
        await syncL2PSWithPeer(peer, "subnet-1")
        expect(cursors.slice(0, 2)).toEqual([0, 0])
        expect(addTransaction).toHaveBeenCalled()
    })

    it("does not take an unstaked peer that claims participation as a participant", async () => {
        staked = false
        const peer = {
            identity: "free-key",
            call: jest.fn(async () => ({ result: 200, response: { participating: true } })),
        }
        const found = await discoverL2PSParticipants([peer as never], ["subnet-x"])
        expect(found.get("subnet-x")).toEqual([])
    })
})

