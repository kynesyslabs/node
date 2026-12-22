/**
 * The pool goes to each peer in requests the receiver accepts, even when the
 * pool is larger than the admission caps.
 */

import { beforeEach, describe, expect, it, jest, mock } from "bun:test"

const OWN = "0xown"
const quietLog = {
    debug: jest.fn(),
    info: jest.fn(),
    warning: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    only: jest.fn(),
    custom: jest.fn(),
}
const received: Array<unknown[]> = []
const receivedDiffs: Array<boolean | undefined> = []
const receivedOptions: any[] = []
const startSeatRejudge = jest.fn(async (): Promise<string[]> => [])

mock.module("src/utilities/logger", () => ({ __esModule: true, default: quietLog }))
mock.module("@/utilities/logger", () => ({ __esModule: true, default: quietLog }))
mock.module("src/utilities/sharedState", () => ({
    getSharedState: { publicKeyHex: OWN },
}))
mock.module("@/utilities/sharedState", () => ({
    getSharedState: { publicKeyHex: OWN },
}))
mock.module("./peerlistMerge", () => ({
    contributePeerlist: jest.fn(),
    localPeerlistContribution: async () => [],
}))
mock.module("src/features/metrics/MetricsService", () => ({
    getMetricsService: () => ({
        createCounter: () => undefined,
        incrementCounter: () => undefined,
    }),
}))
mock.module("@/libs/blockchain/mempool", () => ({
    __esModule: true,
    default: {
        startSeatRejudge,
        receive: jest.fn(async (txs: unknown[], diff?: boolean, options?: any) => {
            received.push(txs)
            receivedDiffs.push(diff)
            receivedOptions.push(options)
            return { success: true, mempool: [] }
        }),
    },
}))

const { __resetMempoolLimits, __setMempoolLimits } = await import(
    "@/libs/blockchain/mempoolLimits"
)
const { mergeMempools } = await import("./mergeMempools")
const { MERGE_EXCHANGE_BUDGET_MS, MERGE_REPLY_MAX_PAGES } = await import("@/utilities/constants")

const tx = (hash: string) =>
    ({ hash, content: { from: "0xa" }, signature: {} }) as never

function fakePeer(identity: string, reply: (sent: any) => any) {
    const requests: any[] = []
    return {
        requests,
        identity,
        connection: { string: `http://${identity}` },
        longCall: jest.fn(async (request: any) => {
            requests.push(request.params[0])
            return reply(request.params[0])
        }),
    } as any
}

const ok = (txs: unknown[] = []) => ({
    result: 200,
    response: { txs, peerlist: [], want: [] as string[] },
    require_reply: false,
    extra: "",
})

beforeEach(() => {
    received.length = 0
    receivedDiffs.length = 0
    receivedOptions.length = 0
    __resetMempoolLimits()
})

describe("mergeMempools batching", () => {
    it("sends a pool within the caps as its hashes, and nothing more to a peer that holds it all", async () => {
        const peer = fakePeer("0xp1", () => ok())
        await mergeMempools([tx("a"), tx("b")], [peer], 7)
        expect(peer.requests).toHaveLength(1)
        expect(peer.requests[0].txs).toHaveLength(0)
        expect(peer.requests[0].have).toEqual(["a", "b"])
        expect(peer.requests[0].blockRef).toBe(7)
    })

    it("sends in full only the txs the peer says it lacks, and names what the peer already sent", async () => {
        const peer = fakePeer("0xp1", (sent: any) =>
            sent.txs.length === 0
                ? { ...ok(), response: { txs: [tx("theirs")], peerlist: [], want: ["b", "unknown"] } }
                : ok(),
        )
        await mergeMempools([tx("a"), tx("b")], [peer], 7)
        expect(peer.requests.map((r: any) => [r.txs.map((t: any) => t.hash), r.have])).toEqual([
            [[], ["a", "b"]],
            [["b"], ["a", "b", "theirs"]],
        ])
        expect((received[0] as Array<{ hash: string }>).map(t => t.hash)).toEqual(["theirs"])
    })

    it("keeps the hashes of a pool at the cap within the cap when the peer's reply adds to them", async () => {
        __setMempoolLimits({ maxTxs: 2 })
        const peer = fakePeer("0xp1", sent =>
            sent.txs.length === 0
                ? { ...ok([tx("c")]), response: { txs: [tx("c")], peerlist: [], want: ["a"] } }
                : ok(),
        )
        await mergeMempools([tx("a"), tx("b")], [peer], 7)
        expect(peer.requests).toHaveLength(2)
        expect(peer.requests[1].txs.map((t: any) => t.hash)).toEqual(["a"])
        expect(peer.requests[1].have).toEqual(["a", "b"])
    })

    it("always sends in full, and once, the identity txs its request vouches for", async () => {
        const identity = { hash: "id", content: { from: "0xa", type: "identity", data: ["web2", {}] }, signature: {} } as never
        const peer = fakePeer("0xp1", (sent: any) =>
            sent.txs.length === 1 && sent.txs[0].hash === "id"
                ? { ...ok(), response: { txs: [], peerlist: [], want: ["id", "a"] } }
                : ok(),
        )
        await mergeMempools([tx("a"), identity], [peer], 7)
        expect(peer.requests.map((r: any) => r.txs.map((t: any) => t.hash))).toEqual([["id"], ["a"]])
    })

    it("sends the pool in full to a peer that does not say which hashes it wants", async () => {
        const peer = fakePeer("0xp1", () => ({ ...ok(), response: { txs: [], peerlist: [] } }))
        await mergeMempools([tx("a"), tx("b")], [peer], 7)
        expect(peer.requests.map((r: any) => [r.txs.length, r.have])).toEqual([
            [0, ["a", "b"]],
            [2, undefined],
        ])
    })

    it("names the member each reply tx came from, skips empty hashes, and does not ask for an unused diff", async () => {
        const p1 = fakePeer("0xp1", () => ok([tx(""), tx("a"), tx("b")]))
        const p2 = fakePeer("0xp2", () => ok([tx("b"), tx("c")]))
        await mergeMempools([], [p1, p2], 7)
        const sources = receivedOptions[0]?.replySources as Map<string, string>
        expect(Object.fromEntries(sources)).toEqual({ a: "0xp1", b: "0xp1", c: "0xp2" })
        expect(receivedDiffs[0]).toBe(false)
    })

    it("sends an empty pool as one empty request so the peer's pool still comes back", async () => {
        const peer = fakePeer("0xp1", () => ok([tx("theirs")]))
        await mergeMempools([], [peer], 7)
        expect(peer.requests).toHaveLength(1)
        expect(received[0]).toHaveLength(1)
    })

    it("splits a pool above the request cap and sends every tx exactly once to each peer", async () => {
        __setMempoolLimits({ maxTxs: 2 })
        const pool = ["a", "b", "c", "d", "e"].map(tx)
        const p1 = fakePeer("0xp1", () => ok())
        const p2 = fakePeer("0xp2", () => ok())
        await mergeMempools(pool, [p1, p2], 7)
        for (const peer of [p1, p2]) {
            expect(peer.requests.map((r: any) => r.txs.length)).toEqual([2, 2, 1])
            expect(peer.requests.flatMap((r: any) => r.txs.map((t: any) => t.hash))).toEqual([
                "a", "b", "c", "d", "e",
            ])
        }
    })

    it("collects the txs peers return across all of their responses, once each", async () => {
        __setMempoolLimits({ maxTxs: 1 })
        const replies = [[tx("x")], [tx("y")]]
        let call = 0
        const peer = fakePeer("0xp1", () => ok(replies[call++]))
        const again = fakePeer("0xp2", () => ok([tx("x")]))
        await mergeMempools([tx("a"), tx("b")], [peer, again], 7)
        expect(received).toHaveLength(1)
        expect((received[0] as Array<{ hash: string }>).map(t => t.hash).sort()).toEqual(["x", "y"])
    })

    it("takes a full pool from one reply, not a fixed part of it", async () => {
        const theirs = Array.from({ length: 7_000 }, (_, i) => tx(`t${i}`))
        const peer = fakePeer("0xp1", () => ok(theirs))
        await mergeMempools([], [peer], 7)
        expect(received[0]).toHaveLength(7_000)
    })

    it("bounds a reply larger than one request to the part that fits", async () => {
        __setMempoolLimits({ maxTxs: 3 })
        const peer = fakePeer("0xp1", () => ok(["a", "b", "c", "d", "e"].map(tx)))
        await mergeMempools([], [peer], 7)
        expect((received[0] as Array<{ hash: string }>).map(t => t.hash)).toEqual(["a", "b", "c"])
    })

    it("asks for the rest of a peer's pool when its reply says there is more", async () => {
        const peer = fakePeer("0xp1", (sent: any) =>
            sent.after === undefined
                ? { ...ok([tx("a"), tx("b")]), response: { txs: [tx("a"), tx("b")], peerlist: [], more: true, want: [] } }
                : sent.after === "b"
                  ? ok([tx("c")])
                  : ok(),
        )
        await mergeMempools([tx("own")], [peer], 7)
        // The follow-up carries no txs: the peer already holds ours.
        expect(peer.requests.map((r: any) => [r.txs.length, r.after])).toEqual([
            [0, undefined],
            [0, "b"],
        ])
        expect((received[0] as Array<{ hash: string }>).map(t => t.hash).sort()).toEqual([
            "a", "b", "c",
        ])
    })

    it("stops following a peer's pool after a bounded number of pages", async () => {
        let page = 0
        const peer = fakePeer("0xp1", () => ({
            ...ok(),
            response: { txs: [tx(`p${page++}`)], peerlist: [], more: true },
        }))
        await mergeMempools([], [peer], 7)
        expect(peer.requests.length).toBe(MERGE_REPLY_MAX_PAGES)
    })

    it("stops paging when a page does not move past the previous one", async () => {
        const peer = fakePeer("0xp1", () => ({
            ...ok(),
            response: { txs: [tx("same")], peerlist: [], more: true },
        }))
        await mergeMempools([], [peer], 7)
        expect(peer.requests.map((r: any) => r.after)).toEqual([undefined, "same"])
    })

    it("ends the exchange with a peer that never answers at the exchange deadline", async () => {
        const stuck = fakePeer("0xstuck", () => new Promise(() => {}))
        const good = fakePeer("0xgood", () => ok([tx("g")]))
        const started = Date.now()
        await mergeMempools([], [stuck, good], 7)
        expect(Date.now() - started).toBeLessThan(MERGE_EXCHANGE_BUDGET_MS + 1_000)
        expect((received[0] as Array<{ hash: string }>).map(t => t.hash)).toEqual(["g"])
    }, 10_000)

    it("stops sending to a peer that fails, without affecting the others", async () => {
        __setMempoolLimits({ maxTxs: 1 })
        const bad = fakePeer("0xbad", () => ({ result: 400, response: "no", require_reply: false, extra: "" }))
        const good = fakePeer("0xgood", () => ok())
        await mergeMempools([tx("a"), tx("b"), tx("c")], [bad, good], 7)
        expect(bad.requests).toHaveLength(1)
        expect(good.requests).toHaveLength(3)
    })
})

describe("mergeMempools attempts", () => {
    it("sends a batch that got no answer once, with what is left of the exchange budget", async () => {
        const { default: Peer } = await import("@/libs/peer/Peer")
        const slow = {
            identity: "0xslow",
            connection: { string: "http://0xslow" },
            call: jest.fn(async () => ({
                result: 504,
                response: "Request timeout",
                require_reply: false,
                extra: null,
            })),
            longCall: Peer.prototype.longCall,
        } as any
        await mergeMempools([tx("a")], [slow], 7)
        await new Promise(resolve => setTimeout(resolve, 300))
        expect(slow.call).toHaveBeenCalledTimes(1)
        const timeoutMs = (slow.call.mock.calls[0] as any[])[2].timeoutMs
        expect(timeoutMs).toBeGreaterThan(0)
        expect(timeoutMs).toBeLessThanOrEqual(MERGE_EXCHANGE_BUDGET_MS)
    })
})

describe("the own-pool seat re-judge", () => {
    it("is started each round but not waited on, so a slow Solana does not hold up the exchange", async () => {
        startSeatRejudge.mockClear()
        startSeatRejudge.mockImplementationOnce(() => new Promise<string[]>(() => {}))
        const peer = fakePeer("0xp1", () => ok())
        await mergeMempools([tx("a")], [peer], 7)
        expect(startSeatRejudge).toHaveBeenCalledTimes(1)
        expect(peer.requests).toHaveLength(1)
    })
})
