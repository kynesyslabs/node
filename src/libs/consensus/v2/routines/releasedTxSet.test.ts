/**
 * Under `releasedTxSet` a member forges the ordered transaction list the
 * secretary released. It reads the listed transactions from its own pool,
 * asks the committee for the ones it lacks, and forges the list only when
 * its own rules give exactly that block.
 */

import { afterEach, beforeEach, describe, expect, it, jest, mock } from "bun:test"

const quietLog = {
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    warning: jest.fn(),
    error: jest.fn(),
    only: jest.fn(),
    custom: jest.fn(),
}
const sharedState: Record<string, any> = {
    lastBlockNumber: 100,
    publicKeyHex: "self",
    batchSyncTxSize: 1000,
}
// The same module under both of its import paths.
const mockBoth = (path: string, factory: () => unknown) => {
    mock.module(`src/${path}`, factory)
    mock.module(`@/${path}`, factory)
}
mockBoth("utilities/logger", () => ({ __esModule: true, default: quietLog }))
mockBoth("utilities/sharedState", () => ({
    __esModule: true,
    default: sharedState,
    getSharedState: sharedState,
}))
mockBoth("features/metrics/MetricsService", () => ({
    getMetricsService: () => ({
        createCounter: () => undefined,
        incrementCounter: () => undefined,
    }),
}))

let accountNonces: Record<string, number> = {}
mockBoth("libs/blockchain/gcr/gcr", () => ({
    __esModule: true,
    default: {
        getAccountNonces: jest.fn(async () => ({ ...accountNonces })),
    },
}))

const onChain = new Set<string>()
mockBoth("libs/blockchain/chain", () => ({
    __esModule: true,
    default: {
        getExistingTransactionHashes: async (hashes: string[]) =>
            new Set(hashes.filter(h => onChain.has(h))),
    },
}))

const pool = new Map<string, any>()
const received: any[][] = []
const receiveOptions: unknown[] = []
/** The hashes each read of the pool asked for, in order. */
const poolReads: string[][] = []
// Whether the pool's own checks admit what a member serves
let admits = true
mockBoth("libs/blockchain/mempool", () => ({
    __esModule: true,
    default: {
        getTransactionsByHashes: async (hashes: string[]) => {
            poolReads.push([...hashes])
            return hashes.filter(h => pool.has(h)).map(h => structuredClone(pool.get(h)))
        },
        receive: async (txs: any[], _returnDiff?: boolean, options?: unknown) => {
            received.push(txs)
            receiveOptions.push(options)
            if (admits) {
                for (const tx of txs) pool.set(tx.hash, structuredClone(tx))
            }
            return { success: true, mempool: [] }
        },
    },
}))

const mempoolLimits = await import("src/libs/blockchain/mempoolLimits")
const { TLSN_PRESENTATION_CHECKS_PER_BLOCK } = await import("src/utilities/constants")
const releasedTxSet = await import("./releasedTxSet")
const {
    OWN_LIST_RELEASES_PER_HEIGHT,
    RELEASED_SET_MIN_CALL_MS,
    failedOfRound,
    listToRelease,
    rebuildReleasedSet,
    sameTxSet,
    takeReleasedSet,
    untakenReportsNeeded,
    withoutUntaken,
} = releasedTxSet
const { heldRoundTxs, noteUntakenReport, resetRoundTxs, roundTxHashes } = await import("./roundTxs")

const HEIGHT = 101
const account = (i: number) => "0x" + i.toString(16).padStart(64, "0")

function tx(from: number, nonce: number) {
    return {
        hash: `0x${from.toString(16).padStart(4, "0")}${nonce.toString(16).padStart(4, "0")}`,
        status: "pending",
        reference_block: 100,
        blockNumber: 100,
        content: {
            reference_block: 100,
            type: "native",
            from: account(from),
            from_ed25519_address: account(from),
            nonce,
            gcr_edits: [{ type: "nonce", account: account(from) }],
        },
    } as any
}

function hold(...txs: any[]) {
    for (const t of txs) pool.set(t.hash, t)
}

function member(identity: string, serves: any[] | Error) {
    return {
        identity,
        connection: { string: `http://${identity}` },
        call: jest.fn(async (request: any) => {
            if (serves instanceof Error) throw serves
            const asked: string[] = request.params[0].data.hashes
            const found = serves.filter(t => asked.includes(t.hash))
            return found.length > 0
                ? { result: 200, response: found, require_reply: false, extra: "" }
                : { result: 404, response: [], require_reply: false, extra: "" }
        }),
    } as any
}

const a1 = tx(1, 1)
const a2 = tx(1, 2)
const b1 = tx(2, 1)
const c1 = tx(3, 1)

/** The hashes a member forges, in order; undefined when it cannot forge the list. */
const hashesOf = (set: { txs: { txs: { hash: string }[] } | null }) => set.txs?.txs.map(t => t.hash)

beforeEach(() => {
    pool.clear()
    onChain.clear()
    received.length = 0
    receiveOptions.length = 0
    poolReads.length = 0
    resetRoundTxs()
    admits = true
    accountNonces = { [account(1)]: 0, [account(2)]: 0, [account(3)]: 0 }
})

afterEach(() => {
    mempoolLimits.__resetMempoolLimits()
})

describe("the released list as a member forges it", () => {
    it("is read from the pool when every listed transaction is held, leaving the rest pooled", async () => {
        hold(a1, a2, b1, c1)
        const source = member("secretary", [])

        const set = await rebuildReleasedSet(HEIGHT, [a1.hash, a2.hash, b1.hash], [source])

        expect(hashesOf(set)).toEqual([a1.hash, a2.hash, b1.hash])
        expect(set.txs?.txs.every(t => t.blockNumber === HEIGHT)).toBe(true)
        expect(set.untaken).toEqual([])
        expect(source.call).not.toHaveBeenCalled()
        expect(pool.has(c1.hash)).toBe(true)
    })

    it("reads each listed transaction from the pool once, and holds it for the round", async () => {
        hold(a1, a2, b1)

        const set = await rebuildReleasedSet(HEIGHT, [a1.hash, a2.hash, b1.hash], [])

        expect(poolReads).toEqual([[a1.hash, a2.hash, b1.hash]])
        expect([...roundTxHashes(HEIGHT)]).toEqual([a1.hash, a2.hash, b1.hash])
        expect(heldRoundTxs([a1.hash, a2.hash, b1.hash]).map(t => t.hash)).toEqual(hashesOf(set))
    })

    it("is forged from the rows it read when the pool gives one up before the list is judged", async () => {
        hold(a1, b1)
        const secretary = member("secretary", [c1])
        // The pool loses b1 while the member asks the committee for c1
        secretary.call.mockImplementationOnce(async () => {
            pool.delete(b1.hash)
            return { result: 200, response: [c1], require_reply: false, extra: "" }
        })

        const set = await rebuildReleasedSet(HEIGHT, [a1.hash, b1.hash, c1.hash], [secretary])

        expect(hashesOf(set)).toEqual([a1.hash, b1.hash, c1.hash])
        // b1 was read once, before the pool gave it up; only c1 is read after the fetch
        expect(poolReads).toEqual([[a1.hash, b1.hash, c1.hash], [c1.hash]])
    })

    it("asks the secretary for a listed transaction it lacks and pools it through its own checks", async () => {
        hold(a1)
        const secretary = member("secretary", [b1])
        const other = member("other", [b1])

        const set = await rebuildReleasedSet(HEIGHT, [a1.hash, b1.hash], [secretary, other])

        expect(hashesOf(set)).toEqual([a1.hash, b1.hash])
        const [request, authenticated, options] = secretary.call.mock.calls[0]
        expect(request.method).toBe("nodeCall")
        expect(request.params[0].message).toBe("getTxsByHashes")
        expect(request.params[0].data.hashes).toEqual([b1.hash])
        expect(authenticated).toBe(false)
        // On the round's budget: a timeout does not take the member asked offline
        expect(options.offlineOnTimeout).toBe(false)
        expect(options.timeoutMs).toBeGreaterThanOrEqual(RELEASED_SET_MIN_CALL_MS)
        expect(options.timeoutMs).toBeLessThanOrEqual(2000)
        expect(received).toEqual([[b1]])
        // Judged on the list as a whole, not by the cap of the receiving pool
        expect(receiveOptions).toEqual([{ rebuild: true, listChecks: { started: 0 }, tlsnListChecks: { remaining: TLSN_PRESENTATION_CHECKS_PER_BLOCK } }])
        expect(other.call).not.toHaveBeenCalled()
    })

    it("asks the next member when the first does not answer", async () => {
        hold(a1)
        const secretary = member("secretary", new Error("unreachable"))
        const other = member("other", [b1])

        const set = await rebuildReleasedSet(HEIGHT, [a1.hash, b1.hash], [secretary, other])

        expect(hashesOf(set)).toEqual([a1.hash, b1.hash])
        expect(other.call).toHaveBeenCalledTimes(1)
    })

    it("retries a busy member and takes its next served reply", async () => {
        hold(a1)
        const secretary = member("secretary", [b1])
        secretary.call.mockResolvedValueOnce({ result: 429, extra: { code: "NODE_CALL_BUSY", retryAfterMs: 1 } })

        const set = await rebuildReleasedSet(HEIGHT, [a1.hash, b1.hash], [secretary])

        expect(hashesOf(set)).toEqual([a1.hash, b1.hash])
        expect(secretary.call).toHaveBeenCalledTimes(2)
    })

    it("asks the next member before waiting on a busy first member", async () => {
        hold(a1)
        const secretary = member("secretary", [b1])
        secretary.call.mockResolvedValueOnce({ result: 429, extra: { code: "NODE_CALL_BUSY", retryAfterMs: 10_000 } })
        const other = member("other", [b1])

        const set = await rebuildReleasedSet(HEIGHT, [a1.hash, b1.hash], [secretary, other])

        expect(hashesOf(set)).toEqual([a1.hash, b1.hash])
        expect(secretary.call).toHaveBeenCalledTimes(1)
        expect(other.call).toHaveBeenCalledTimes(1)
    })

    it("stops a busy retry when the released set deadline expires", async () => {
        hold(a1)
        const realNow = Date.now
        let clock = realNow()
        Date.now = () => clock
        try {
            const secretary = member("secretary", [b1])
            secretary.call.mockImplementationOnce(async () => {
                clock += 4_000
                return { result: 429, extra: { code: "NODE_CALL_BUSY", retryAfterMs: 1 } }
            })

            const set = await rebuildReleasedSet(HEIGHT, [a1.hash, b1.hash], [secretary])

            expect(set).toEqual({ txs: null, untaken: [b1.hash] })
            expect(secretary.call).toHaveBeenCalledTimes(1)
        } finally {
            Date.now = realNow
        }
    })

    it("does not ask a member when too little of the fetch time is left for an answer", async () => {
        hold(a1)
        const realNow = Date.now
        let clock = realNow()
        Date.now = () => clock
        try {
            const slow = member("secretary", [])
            // The first member's answer takes all but 300 ms of the fetch time
            slow.call.mockImplementationOnce(async () => {
                clock += 3700
                return { result: 404, response: [], require_reply: false, extra: "" }
            })
            const other = member("other", [b1])

            const set = await rebuildReleasedSet(HEIGHT, [a1.hash, b1.hash], [slow, other])

            expect(slow.call).toHaveBeenCalledTimes(1)
            expect(other.call).not.toHaveBeenCalled()
            expect(set).toEqual({ txs: null, untaken: [b1.hash] })
        } finally {
            Date.now = realNow
        }
    })

    it("is not forged when no member serves a listed transaction, which it names", async () => {
        hold(a1)
        const set = await rebuildReleasedSet(HEIGHT, [a1.hash, b1.hash], [member("secretary", [])])
        expect(set).toEqual({ txs: null, untaken: [b1.hash] })
    })

    it("is not forged with a served transaction the pool's own checks refuse, which it names", async () => {
        hold(a1)
        admits = false
        const secretary = member("secretary", [b1])

        const set = await rebuildReleasedSet(HEIGHT, [a1.hash, b1.hash], [secretary])

        expect(received).toEqual([[b1]])
        expect(set).toEqual({ txs: null, untaken: [b1.hash] })
    })

    it("has a listed settlement batch's proof checked, and names one the pool refuses, which the next list leaves out", async () => {
        hold(a1)
        admits = false
        const settlement = { ...b1, content: { ...b1.content, type: "l2psBatch" } }

        const set = await rebuildReleasedSet(HEIGHT, [a1.hash, settlement.hash], [member("secretary", [settlement])])

        // Not a locked candidate's txs: admission checks the batch's proof,
        // counted for the list.
        expect(receiveOptions).toStrictEqual([{ rebuild: true, listChecks: { started: 0 }, tlsnListChecks: { remaining: TLSN_PRESENTATION_CHECKS_PER_BLOCK } }])
        expect(set).toEqual({ txs: null, untaken: [settlement.hash] })
        noteUntakenReport(HEIGHT, "0xm1", set.untaken)
        expect(withoutUntaken(HEIGHT, [a1, settlement], 1).map(t => t.hash)).toEqual([a1.hash])
    })

    it("counts the proof checks of one list's fetches together, and another list's apart", async () => {
        sharedState.batchSyncTxSize = 1
        try {
            const secretary = member("secretary", [a1, b1])
            await rebuildReleasedSet(HEIGHT, [a1.hash, b1.hash], [secretary])
            expect(received).toEqual([[a1], [b1]])
            pool.clear()
            resetRoundTxs()
            await rebuildReleasedSet(HEIGHT, [a1.hash], [secretary])
        } finally {
            sharedState.batchSyncTxSize = 1000
        }
        const counts = receiveOptions.map(options => (options as { listChecks: object }).listChecks)
        expect(counts).toHaveLength(3)
        expect(counts[1]).toBe(counts[0])
        expect(counts[2]).not.toBe(counts[0])
        const tlsnBudgets = receiveOptions.map(options => (options as { tlsnListChecks: { remaining: number } }).tlsnListChecks)
        expect(tlsnBudgets[0]).toEqual({ remaining: TLSN_PRESENTATION_CHECKS_PER_BLOCK })
        expect(tlsnBudgets[1]).toBe(tlsnBudgets[0])
        expect(tlsnBudgets[2]).not.toBe(tlsnBudgets[0])
    })

    it("enforces one TLSN check budget across multi-batch replies and names overflow stores untaken", async () => {
        const stores = Array.from({ length: TLSN_PRESENTATION_CHECKS_PER_BLOCK + 4 }, (_, i) =>
            tx(account(10 + i), 1, `0xs${i.toString().padStart(2, "0")}`),
        )
        const secretary = member("secretary", stores)
        const mempool = (await import("src/libs/blockchain/mempool")).default as any
        const realReceive = mempool.receive
        sharedState.batchSyncTxSize = 4
        mempool.receive = async (txs: any[], _returnDiff?: boolean, options?: { tlsnListChecks?: { remaining: number } }) => {
            received.push(txs)
            receiveOptions.push(options)
            const budget = options?.tlsnListChecks ?? { remaining: TLSN_PRESENTATION_CHECKS_PER_BLOCK }
            for (const item of txs) {
                if (budget.remaining <= 0) continue
                budget.remaining--
                pool.set(item.hash, structuredClone(item))
            }
            return { success: true, mempool: [] }
        }
        try {
            const set = await rebuildReleasedSet(HEIGHT, stores.map(t => t.hash), [secretary])
            expect(received).toHaveLength(3)
            expect(set).toEqual({
                txs: null,
                untaken: stores.slice(TLSN_PRESENTATION_CHECKS_PER_BLOCK).map(t => t.hash),
            })
        } finally {
            mempool.receive = realReceive
            sharedState.batchSyncTxSize = 1000
        }
    })

    it("takes only what was asked for from a member's answer", async () => {
        hold(a1)
        const secretary = {
            identity: "secretary",
            connection: { string: "http://secretary" },
            call: jest.fn(async () => ({ result: 200, response: [b1, c1], require_reply: false, extra: "" })),
        } as any

        await rebuildReleasedSet(HEIGHT, [a1.hash, b1.hash], [secretary])

        expect(received).toEqual([[b1]])
        expect(pool.has(c1.hash)).toBe(false)
    })

    it("is not forged out of the canonical order", async () => {
        hold(a1, a2, b1)
        expect(await rebuildReleasedSet(HEIGHT, [b1.hash, a1.hash, a2.hash], [])).toEqual({ txs: null, untaken: [] })
        expect(await rebuildReleasedSet(HEIGHT, [a2.hash, a1.hash, b1.hash], [])).toEqual({ txs: null, untaken: [] })
    })

    it("is not forged when the nonce filter would leave a listed transaction out, which it names", async () => {
        const a3 = tx(1, 3)
        hold(a1, a3)
        expect(await rebuildReleasedSet(HEIGHT, [a1.hash, a3.hash], [])).toEqual({ txs: null, untaken: [a3.hash] })
    })

    it("is not forged when the reference-block filter would leave a listed transaction out, which it names", async () => {
        const base = tx(2, 1)
        const ahead = { ...base, reference_block: 500, content: { ...base.content, reference_block: 500 } }
        hold(a1, ahead)
        expect(await rebuildReleasedSet(HEIGHT, [a1.hash, ahead.hash], [])).toEqual({
            txs: null,
            untaken: [ahead.hash],
        })
    })

    it("is not forged over the per-sender cap, and names what is over it", async () => {
        mempoolLimits.__setMempoolLimits({ maxPerSender: 2 })
        const a3 = tx(1, 3)
        hold(a1, a2, a3)
        expect(await rebuildReleasedSet(HEIGHT, [a1.hash, a2.hash, a3.hash], [])).toEqual({
            txs: null,
            untaken: [a3.hash],
        })
        expect(hashesOf(await rebuildReleasedSet(HEIGHT, [a1.hash, a2.hash], []))).toHaveLength(2)
    })

    it("is not forged with a transaction the chain already holds, which it names", async () => {
        hold(a1, b1)
        onChain.add(b1.hash)
        const source = member("secretary", [b1])

        expect(await rebuildReleasedSet(HEIGHT, [a1.hash, b1.hash], [source])).toEqual({
            txs: null,
            untaken: [b1.hash],
        })
        expect(source.call).not.toHaveBeenCalled()
    })

    it("is not forged with a repeated hash", async () => {
        hold(a1)
        expect(await rebuildReleasedSet(HEIGHT, [a1.hash, a1.hash], [])).toEqual({ txs: null, untaken: [] })
    })

    it("may be empty: the block then takes no transaction", async () => {
        hold(a1)
        const set = await rebuildReleasedSet(HEIGHT, [], [member("secretary", [])])
        expect(set.txs?.txs).toEqual([])
        expect(pool.has(a1.hash)).toBe(true)
    })
})

describe("the list a member takes for the round", () => {
    const judged = (...txs: any[]) => ({ txs, failedTxs: [], nonce: {} }) as any

    function round(released: string[] | null) {
        return {
            ownTxSet: null as string[] | null,
            resolveTxSet: () => released,
        }
    }

    it("is its own when the secretary released the same list", async () => {
        const own = judged(a1, b1)
        const r = round([a1.hash, b1.hash])
        const reported: (string[] | null)[] = []
        const heldAtReport: string[][] = []

        const taken = await takeReleasedSet(
            HEIGHT,
            own,
            r,
            async () => {
                reported.push(r.ownTxSet)
                heldAtReport.push(heldRoundTxs([a1.hash, b1.hash]).map(t => t.hash))
            },
            () => [],
        )

        expect(taken.txs).toBe(own)
        expect(taken.untaken).toEqual([])
        // Its own list is recorded, and its rows held, before phase 4 is reported
        expect(reported).toEqual([[a1.hash, b1.hash]])
        expect(heldAtReport).toEqual([[a1.hash, b1.hash]])
        // Forged as judged: nothing is read from the pool again
        expect(poolReads).toEqual([])
    })

    it("is the released one when its own pool held a transaction more", async () => {
        hold(a1, b1)
        const own = judged(a1, b1)

        const taken = await takeReleasedSet(HEIGHT, own, round([a1.hash]), async () => null, () => [])

        expect(hashesOf(taken)).toEqual([a1.hash])
        expect(pool.has(b1.hash)).toBe(true)
        // Both lists stay held until the round ends
        expect([...roundTxHashes(HEIGHT)]).toEqual([a1.hash, b1.hash])
    })

    it("is the released one when its own pool held a transaction less", async () => {
        hold(a1)
        const own = judged(a1)
        const secretary = member("secretary", [b1])

        const taken = await takeReleasedSet(
            HEIGHT,
            own,
            round([a1.hash, b1.hash]),
            async () => null,
            () => [secretary],
        )

        expect(hashesOf(taken)).toEqual([a1.hash, b1.hash])
        // a1 comes from the rows this round already holds; only b1 is read, once fetched
        expect(poolReads).toEqual([[b1.hash], [b1.hash]])
    })

    it("forges a row of its own list again without the verdict its own pool gave it", async () => {
        // In our pool a1b came after a1 with the same nonce, so our judgement failed it
        const a1b = { ...tx(1, 1), hash: "0x00010001b", status: "failed", attrs: { code: "TX_NONCE_INVALID_LOW" } }
        hold(a1, a1b)
        const own = judged(a1, a1b)

        const taken = await takeReleasedSet(HEIGHT, own, round([a1b.hash]), async () => null, () => [])

        expect(hashesOf(taken)).toEqual([a1b.hash])
        expect(taken.txs?.txs[0].status).toBe("pending")
        expect(taken.txs?.txs[0].attrs).toBeUndefined()
    })

    it("is none when the released list cannot be forged, and names what it lacks", async () => {
        hold(a1)
        const taken = await takeReleasedSet(HEIGHT, judged(a1), round([a1.hash, b1.hash]), async () => null, () => [])
        expect(taken).toEqual({ txs: null, untaken: [b1.hash] })
    })

    it("is none when no list arrived, with nothing to name", async () => {
        const taken = await takeReleasedSet(HEIGHT, judged(a1), round(null), async () => null, () => [])
        expect(taken).toEqual({ txs: null, untaken: [] })
    })
})

describe("the list the secretary releases at a height it tries again", () => {
    const judged = (...txs: any[]) => ({ txs, failedTxs: [], nonce: {} }) as any

    function secretaryRound() {
        const r = {
            ownTxSet: null as string[] | null,
            resolveTxSet: () => r.ownTxSet,
            checkIfWeAreSecretary: () => true,
        }
        return r
    }

    beforeEach(() => {
        releasedTxSet.__resetOwnListReleases()
    })

    it("is the list of its own pool for the first attempts, then the empty list", () => {
        const own = [a1.hash, b1.hash]
        for (let attempt = 1; attempt <= OWN_LIST_RELEASES_PER_HEIGHT; attempt++) {
            expect(listToRelease(HEIGHT, own)).toEqual(own)
        }
        expect(listToRelease(HEIGHT, own)).toEqual([])
        expect(listToRelease(HEIGHT, own)).toEqual([])
    })

    it("is the list of its own pool again at the next height", () => {
        const own = [a1.hash]
        for (let attempt = 0; attempt <= OWN_LIST_RELEASES_PER_HEIGHT; attempt++) {
            listToRelease(HEIGHT, own)
        }
        expect(listToRelease(HEIGHT + 1, own)).toEqual(own)
    })

    it("does not count an attempt whose own list was empty", () => {
        for (let attempt = 0; attempt < 5; attempt++) listToRelease(HEIGHT, [])
        expect(listToRelease(HEIGHT, [a1.hash])).toEqual([a1.hash])
    })

    it("the secretary forges the empty list it releases, and its transactions stay pooled", async () => {
        hold(a1, b1)
        const own = judged(a1, b1)
        for (let attempt = 1; attempt <= OWN_LIST_RELEASES_PER_HEIGHT; attempt++) {
            expect((await takeReleasedSet(HEIGHT, own, secretaryRound(), async () => null, () => [])).txs).toBe(own)
        }

        resetRoundTxs()
        const r = secretaryRound()
        const taken = await takeReleasedSet(HEIGHT, own, r, async () => null, () => [])

        expect(r.ownTxSet).toEqual([])
        expect(taken).toEqual({ txs: expect.objectContaining({ txs: [] }), untaken: [] })
        expect(pool.has(a1.hash)).toBe(true)
        expect(pool.has(b1.hash)).toBe(true)
        // It released no transaction, so its round holds none
        expect(roundTxHashes(HEIGHT).size).toBe(0)
    })

    it("a member records the list of its own pool on every attempt", async () => {
        hold(a1)
        const own = judged(a1)
        for (let attempt = 0; attempt < OWN_LIST_RELEASES_PER_HEIGHT + 2; attempt++) {
            const r = { ownTxSet: null as string[] | null, resolveTxSet: () => [a1.hash], checkIfWeAreSecretary: () => false }
            expect((await takeReleasedSet(HEIGHT, own, r, async () => null, () => [])).txs).toBe(own)
            expect(r.ownTxSet).toEqual([a1.hash])
        }
    })
})

describe("the transactions a round found failed", () => {
    const failed = (txhash: string) => ({ txhash, code: "TX_EXPIRED", message: "" }) as any
    const own = { txs: [a1], failedTxs: [failed("0xown")], nonce: {} } as any

    it("are the ones its own judgement failed when it forges its own list", () => {
        expect(failedOfRound(own, own).map(f => f.txhash)).toEqual(["0xown"])
    })

    it("are those and the ones the released list's judgement failed when it forges that list", () => {
        const forged = { txs: [b1], failedTxs: [failed("0xlisted")], nonce: {} } as any
        expect(failedOfRound(own, forged).map(f => f.txhash)).toEqual(["0xown", "0xlisted"])
    })

    it("are still its own when it forges no list in the attempt", () => {
        expect(failedOfRound(own, null).map(f => f.txhash)).toEqual(["0xown"])
    })
})

describe("the pool the secretary judges its list from", () => {
    it("is its merged pool when no member reported at this height", () => {
        const merged = [a1, a2, b1]
        expect(withoutUntaken(HEIGHT, merged)).toBe(merged)
    })

    it("keeps what only one member reported when two are needed", () => {
        noteUntakenReport(HEIGHT, "0xm1", [a2.hash])
        noteUntakenReport(HEIGHT, "0xm1", [a2.hash])
        expect(withoutUntaken(HEIGHT, [a1, a2, b1], 2)).toHaveLength(3)
    })

    it("leaves out what enough members could not forge of an earlier list at this height", () => {
        noteUntakenReport(HEIGHT, "0xm1", [a2.hash, "0xnotpooled"])
        noteUntakenReport(HEIGHT, "0xm2", [a2.hash, b1.hash])
        expect(withoutUntaken(HEIGHT, [a1, a2, b1], 2).map(t => t.hash)).toEqual([a1.hash, b1.hash])
    })

    it("holds everything again at the next height", () => {
        noteUntakenReport(HEIGHT, "0xm1", [a2.hash])
        noteUntakenReport(HEIGHT, "0xm2", [a2.hash])
        expect(withoutUntaken(HEIGHT + 1, [a1, a2, b1], 2)).toHaveLength(3)
    })

    it("needs one more report than a committee can lose and still reach quorum", () => {
        expect([1, 3, 4, 7, 10, 16].map(untakenReportsNeeded)).toEqual([1, 1, 2, 3, 4, 6])
    })
})

describe("sameTxSet", () => {
    it("compares hashes in order", () => {
        expect(sameTxSet([], [])).toBe(true)
        expect(sameTxSet(["a", "b"], ["a", "b"])).toBe(true)
        expect(sameTxSet(["a", "b"], ["b", "a"])).toBe(false)
        expect(sameTxSet(["a"], ["a", "b"])).toBe(false)
    })
})
