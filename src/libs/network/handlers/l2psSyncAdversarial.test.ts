/**
 * Hostile paging input to the unauthenticated subnet listing.
 *
 * Anyone who can reach the node can call it, so a value that makes the table
 * read throw would turn every such call into an internal error that echoes the
 * database's own message back.
 */

import { beforeEach, describe, expect, it, jest } from "bun:test"
import type { CallOptions } from "../../peer/Peer"
import { mockHandlerModules } from "./handlerMocks"

const getByUID = jest.fn(async (..._args: unknown[]) => [] as any[])
const getSubnetTransactions = jest.fn()

const joined = ["sync-a", "sync-b", "sync-c"]
const subnets = Array.from({ length: 11 }, (_, i) => `joined-${i + 1}`)
const addTransaction = jest.fn(async (_uid: string) => ({ success: true }))

// Sources here are staked and rows valid: what is under test is paging.
jest.mock("../../consensus/stakedSet", () => ({ isStaked: async () => true }))
jest.mock("../../l2ps/syncedRowRefusal", () => ({ syncedL2PSRowRefusal: async () => null }))

mockHandlerModules({
    executor: { getSubnetTransactions },
    mempool: { getByUID, addTransaction },
    sharedState: { l2psJoinedUids: [...joined, ...subnets] },
})

const { SYNC_PAGE_LIMIT, syncL2PSWithPeer, discoverL2PSParticipants } = await import("../../l2ps/L2PSConcurrentSync")
const { l2psHandlers } = await import("./l2psHandlers")

const call = async (data: Record<string, unknown>) => {
    const response: any = {}
    await l2psHandlers.getL2PSTransactions({ l2psUid: "subnet-1", ...data } as any, response)
    return response
}

beforeEach(() => {
    addTransaction.mockClear()
    getSubnetTransactions.mockReset()
    getSubnetTransactions.mockResolvedValue({ rows: [], nextCursor: 0, hasMore: false })
})

const lastCall = () => {
    const [uid, limit, from] = getSubnetTransactions.mock.calls.at(-1) as [string, number, { afterId: number; sinceMs: number }]
    return { uid, limit, ...from }
}

it("syncs past an oversized second row and reports the skipped row", async () => {
    const rows = [1, 2, 3, 4, 5].map(id => {
        const hash = String(id).repeat(64)
        return { id, hash, encrypted_payload: { hash, content: { data: id === 2 ? "x".repeat(13 * 1024 * 1024) : "" } } }
    })
    getSubnetTransactions.mockImplementation(async (_uid, _take, { afterId }) => ({
        rows: rows.filter(row => row.id > afterId), hasMore: false,
    }))
    const pages: any[] = []
    const peer = {
        identity: "large-row-peer",
        async call(request: any) {
            const reply = await call(request.params[0].data)
            pages.push(reply.response)
            return reply
        },
    }
    await syncL2PSWithPeer(peer as never, joined[0])
    expect(pages[1]).toMatchObject({ unrecoverable: 1, nextCursor: 5, hasMore: false })
    expect(addTransaction.mock.calls.map((args: any[]) => args[2])).toEqual(
        rows.filter(row => row.id !== 2).map(row => row.hash),
    )
})

it("syncs three joined subnets through one peer even when the third read queues past 3 seconds", async () => {
    getSubnetTransactions.mockImplementation(async (uid: string) => {
        await Bun.sleep(1650)
        const hash = String(joined.indexOf(uid) + 1).repeat(64)
        return {
            rows: [{ id: 1, hash, encrypted_payload: { hash, content: {} } }],
            nextCursor: 1,
            hasMore: false,
        }
    })

    const reads: Promise<any>[] = []
    const budgets: CallOptions[] = []
    let offline = false
    const peer = {
        identity: "multi-subnet-peer",
        async call(request: any, _authenticated?: boolean, options: CallOptions = {}) {
            const { message, data } = request.params[0]
            if (message === "getL2PSParticipationById") {
                return l2psHandlers.getL2PSParticipationById(data, {} as any)
            }
            budgets.push(options)
            const { timeoutMs = 3000, offlineOnTimeout = true } = options
            const read = call(data)
            reads.push(read)
            let timer: ReturnType<typeof setTimeout>
            const deadline = new Promise(resolve => {
                timer = setTimeout(() => {
                    if (offlineOnTimeout) offline = true
                    resolve({ result: 504 })
                }, timeoutMs)
            })
            return Promise.race([read, deadline]).finally(() => clearTimeout(timer))
        },
    }

    const started = Date.now()
    await discoverL2PSParticipants([peer as never], joined)
    await Promise.all(reads)
    await Bun.sleep(0) // Allow the background syncs to process their replies.
    expect(Date.now() - started).toBeGreaterThan(3000)
    expect(addTransaction.mock.calls.map(([uid]) => uid).sort()).toEqual(joined)
    expect(offline).toBe(false)
    expect(budgets).toEqual(joined.map(() => ({ timeoutMs: 13000, offlineOnTimeout: false })))
}, 10000)

it("stores all eleven joined subnets after one discovery fills the caller queue", async () => {
    getSubnetTransactions.mockImplementation(async (uid: string) => {
        await Bun.sleep(25)
        const hash = (subnets.indexOf(uid) + 1).toString(16).padStart(64, "0")
        return {
            rows: [{ id: 1, hash, encrypted_payload: { hash, content: {} } }],
            nextCursor: 1,
            hasMore: false,
        }
    })
    const busy: string[] = []
    const peer = {
        identity: "eleven-subnet-peer",
        async call(request: any) {
            const { message, data } = request.params[0]
            if (message === "getL2PSParticipationById") {
                return l2psHandlers.getL2PSParticipationById(data, {} as any, "")
            }
            const reply = await l2psHandlers.getL2PSTransactions(data, {} as any, "")
            if (reply.result === 503) busy.push(data.l2psUid)
            return reply
        },
    }

    await discoverL2PSParticipants([peer as never], subnets)
    for (let i = 0; i < 150 && addTransaction.mock.calls.length < subnets.length; i++) {
        await Bun.sleep(20)
    }
    expect(busy).toHaveLength(1)
    expect(addTransaction.mock.calls.map(([uid]) => uid).sort()).toEqual([...subnets].sort())
})

describe("getL2PSTransactions, hostile paging values", () => {
    it.each([
        ["abc", 500],
        [{}, 500],
        [[3], 500],
        [NaN, 500],
        [Infinity, 500],
        [-5, 1],
        [0, 500],
        [null, 500],
        [undefined, 500],
        ["7", 7],
        [2.5, 2],
        [1e9, 1000],
        [1e308, 1000],
        [true, 500],
    ])("limit %j uses a first batch of min(%p, 32)", async (limit, applied) => {
        const response = await call({ limit })

        expect(response.result).toBe(200)
        expect(lastCall().limit).toBe(Math.min(applied, 32))
    })

    it("serves a full sync page in one history read with more rows available", async () => {
        getSubnetTransactions.mockImplementation(async (_uid: string, take: number, { afterId }: { afterId: number }) => ({
            rows: Array.from({ length: take }, (_, index) => ({
                id: afterId + index + 1,
                encrypted_payload: {},
            })),
            nextCursor: afterId + take,
            hasMore: true,
        }))

        const response = await call({ cursor: 0, limit: SYNC_PAGE_LIMIT })

        expect(getSubnetTransactions).toHaveBeenCalledTimes(1)
        expect(response.result).toBe(200)
        expect(response.response).toMatchObject({ count: 32, nextCursor: 32, hasMore: true })
    })

    it("caps rows visited across all batches at 1,000", async () => {
        let visited = 0
        getSubnetTransactions.mockImplementation(async (_uid: string, take: number, { afterId }: { afterId: number }) => {
            const rows = Array.from({ length: Math.min(take, 1100 - afterId) }, (_, index) => ({
                id: afterId + index + 1,
                encrypted_payload: {},
            }))
            visited += rows.length
            const nextCursor = afterId + rows.length
            return { rows, nextCursor, hasMore: nextCursor < 1100 }
        })

        const response = await call({ limit: 1e9 })

        expect(response.result).toBe(200)
        expect(visited).toBe(1000)
        expect(response.response).toMatchObject({ count: 1000, nextCursor: 1000, hasMore: true })
    })

    it.each(["abc", {}, [], NaN, Infinity, -Infinity, "1e308", null, true])(
        "a cursor or since_timestamp of %j that is not a number reads as omitted",
        async value => {
            const response = await call({ cursor: value, since_timestamp: value })

            expect(response.result).toBe(200)
            expect(lastCall()).toMatchObject({ afterId: 0, sinceMs: 0 })
        },
    )

    // The row cursor is compared with a 32-bit serial and the time cursor is
    // converted to a timestamp, so each has the bound of its own column.
    it.each([
        ["cursor", 2_147_483_647, 2_147_483_648],
        ["since_timestamp", 8.64e15, 8.64e15 + 1e3],
    ])("%s is accepted at its bound and refused one past it, before the table is read", async (field, bound, over) => {
        const ok = await call({ [field]: bound })
        expect(ok.result).toBe(200)
        expect(getSubnetTransactions).toHaveBeenCalledTimes(1)

        getSubnetTransactions.mockClear()
        for (const refused of [over, 1e308, 2 ** 53, -1, "9999999999999999"]) {
            const response = await call({ [field]: refused })
            expect(response.result).toBe(400)
        }
        expect(getSubnetTransactions).not.toHaveBeenCalled()
    })

    it("one cursor out of range refuses the call even when the other is fine", async () => {
        expect((await call({ cursor: 2_147_483_648, since_timestamp: 5 })).result).toBe(400)
        expect((await call({ cursor: 5, since_timestamp: 8.64e15 + 1e3 })).result).toBe(400)
        expect(getSubnetTransactions).not.toHaveBeenCalled()
    })

    it.each([[{}], [["a"]], [5], [true]])("a subnet of %j is refused before the table is read", async uid => {
        const response = await call({ l2psUid: uid })

        expect(response.result).toBe(400)
        expect(getSubnetTransactions).not.toHaveBeenCalled()
    })

    it("does not echo a table error to an unauthenticated caller", async () => {
        getSubnetTransactions.mockRejectedValue(new Error("connect ECONNREFUSED 10.0.3.7:5432 user=demos"))
        const response = await call({})

        expect(response.result).toBe(500)
        expect(JSON.stringify(response)).not.toContain("10.0.3.7")
    })
})

describe("the other subnet queries refuse a subnet that is not a string", () => {
    it.each([[{}], [["a"]], [5], [true]])("%j", async uid => {
        for (const name of ["getL2PSMempoolInfo", "getL2PSParticipationById"] as const) {
            getByUID.mockClear()
            const response: any = {}
            await l2psHandlers[name]({ l2psUid: uid } as any, response)

            expect(response.result).toBe(400)
            expect(getByUID).not.toHaveBeenCalled()
        }
    })
})
