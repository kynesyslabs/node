/**
 * The list a secretary releases is what `judgeBlockTransactions` gave for
 * its pool. A member forges that list only if its own judgement of exactly
 * those transactions gives the same list back, so the judgement must return
 * its own output unchanged when it is given it as the pool: for a pool over
 * the block's transaction and byte caps, with senders over the per-sender
 * cap, rows at both edges of the reference-block window, missing and
 * repeated nonces, and more settlement batches than a block takes.
 */

import { beforeEach, describe, expect, it, jest, mock } from "bun:test"

const quietLog = {
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    warning: jest.fn(),
    error: jest.fn(),
    only: jest.fn(),
    custom: jest.fn(),
}
const HEAD = 1000
const HEIGHT = HEAD + 1
const sharedState: Record<string, any> = {
    lastBlockNumber: HEAD,
    publicKeyHex: "self",
    batchSyncTxSize: 1000,
    forkConfig: {
        osDenomination: { activationHeight: 0 },
        blockCaps: { activationHeight: 0 },
        referenceBlockRoom10: { activationHeight: 0 },
        l2psSettlement: { activationHeight: 0 },
        releasedTxSet: { activationHeight: 0 },
    },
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
        getAccountNonces: async (accounts: string[]) =>
            Object.fromEntries(accounts.map(a => [a, accountNonces[a] ?? 0])),
    },
}))
mockBoth("libs/blockchain/chain", () => ({
    __esModule: true,
    default: { getExistingTransactionHashes: async () => new Set<string>() },
}))

// A member's pool: its own copy of every row, read by hash.
const memberPool = new Map<string, any>()
const receive = jest.fn(async () => ({ success: true, mempool: [] }))
mockBoth("libs/blockchain/mempool", () => ({
    __esModule: true,
    default: {
        getTransactionsByHashes: async (hashes: string[]) =>
            hashes.filter(h => memberPool.has(h)).map(h => structuredClone(memberPool.get(h))),
        receive,
    },
}))

const { judgeBlockTransactions } = await import("./blockTransactions")
const { DEFAULT_BLOCK_CAPS, txContentBytes } = await import("./blockCaps")
const { orderDeterministically } = await import("./deterministicOrder")
const { rebuildReleasedSet } = await import("./releasedTxSet")
const { resetRoundTxs } = await import("./roundTxs")
const { holdSendersToCap, getMempoolLimits } = await import("src/libs/blockchain/mempoolLimits")
const { deepWindowCutoff, referenceBlockRoomAt } = await import("src/libs/blockchain/referenceBlockWindow")
const { MAX_SETTLEMENT_BATCHES_PER_BLOCK } = await import("src/libs/l2ps/settlement/blockCap")
const { BLOCK_MAX_CONTENT_BYTES, BLOCK_MAX_TXS, TRANSACTION_STATUS } = await import("src/utilities/constants")

const account = (i: number) => "0x" + i.toString(16).padStart(64, "0")

/** A seeded generator, so a failing pool can be built again. */
function seeded(seed: number): () => number {
    let s = seed >>> 0
    return () => {
        s = (s + 0x6d2b79f5) >>> 0
        let t = s
        t = Math.imul(t ^ (t >>> 15), t | 1)
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296
    }
}

let serial = 0
function row(from: number, nonce: number, referenceBlock = HEAD, dataBytes = 0, type = "native") {
    serial += 1
    const sender = account(from)
    return {
        hash: "0x" + serial.toString(16).padStart(64, "0"),
        status: TRANSACTION_STATUS.PENDING,
        reference_block: referenceBlock,
        blockNumber: HEAD,
        content: {
            reference_block: referenceBlock,
            type,
            from: sender,
            from_ed25519_address: sender,
            nonce,
            timestamp: 1_700_000_000_000 + serial,
            data: dataBytes > 0 ? ["native", { memo: "m".repeat(dataBytes) }] : ["native", {}],
            gcr_edits: type === "l2psBatch" ? [] : [{ type: "nonce", account: sender }],
        },
    } as any
}

const ROOM = referenceBlockRoomAt(HEAD)
const DEEP = deepWindowCutoff(HEAD)
/** Reference blocks on both sides of each edge of the window, and one ahead of the head. */
const EDGE_REFERENCE_BLOCKS = [HEAD, HEAD - ROOM, HEAD - ROOM - 1, DEEP, DEEP - 1, HEAD + 1]

/**
 * The pool of a round as the secretary reads it: held to the per-sender
 * cap, stamped with the round's height, in the canonical order.
 */
function roundPool(rows: any[]) {
    const held = holdSendersToCap(rows.map(r => structuredClone(r)))
    for (const tx of held) tx.blockNumber = HEIGHT
    return orderDeterministically(held)
}

const hashesOf = (txs: any[]) => txs.map(t => t.hash)
const verdictsOf = (txs: any[]) => txs.map(t => [t.hash, t.status, t.attrs?.code ?? null])
const bytesOf = (txs: any[]) => txs.reduce((sum, t) => sum + txContentBytes(t, true), 0)

/**
 * The secretary judges `rows`; a member holding its own copy of every row,
 * the ones the list leaves out included, must be given the same list back
 * by a second judgement and by the rebuild it forges from.
 */
async function expectFixedPoint(rows: any[]) {
    const own = await judgeBlockTransactions(roundPool(rows), HEIGHT, {
        capped: true,
        osDenominationActive: true,
    })
    const list = hashesOf(own.txs)

    const inList = new Set(list)
    const copies = roundPool(rows.filter(r => inList.has(r.hash)))
    const again = await judgeBlockTransactions(copies, HEIGHT, {
        capped: true,
        osDenominationActive: true,
    })
    expect(hashesOf(again.txs)).toEqual(list)
    expect(verdictsOf(again.txs)).toEqual(verdictsOf(own.txs))
    expect(again.failedTxs).toEqual([])

    memberPool.clear()
    resetRoundTxs()
    for (const r of rows) memberPool.set(r.hash, structuredClone(r))
    const rebuilt = await rebuildReleasedSet(HEIGHT, list, [])
    expect(rebuilt.untaken).toEqual([])
    expect(hashesOf(rebuilt.txs?.txs ?? [])).toEqual(list)
    expect(verdictsOf(rebuilt.txs?.txs ?? [])).toEqual(verdictsOf(own.txs))
    // Every listed row was held, so nothing was asked of the committee
    expect(receive).not.toHaveBeenCalled()
    return own
}

/** `count` rows of one sender from `first`, with what a pool can hold of it. */
function senderRows(
    from: number,
    first: number,
    count: number,
    options: { gapAt?: number; repeatAt?: number; referenceBlock?: (i: number) => number; dataBytes?: (i: number) => number } = {},
) {
    const rows: any[] = []
    for (let i = 0; i < count; i++) {
        if (i === options.gapAt) continue
        const reference = options.referenceBlock?.(i) ?? HEAD
        const bytes = options.dataBytes?.(i) ?? 0
        rows.push(row(from, first + i, reference, bytes))
        if (i === options.repeatAt) rows.push(row(from, first + i, reference, bytes))
    }
    return rows
}

beforeEach(() => {
    accountNonces = {}
    memberPool.clear()
    receive.mockClear()
    serial = 0
})

describe("the list judged from a pool, judged again on its own", () => {
    it("is unchanged when the pool holds more transactions than a block takes", async () => {
        const perSender = getMempoolLimits().maxPerSender
        const rows: any[] = []
        // 30 senders, each over the per-sender cap: 30 x 64 ready rows held
        for (let s = 1; s <= 30; s++) rows.push(...senderRows(s, 1, perSender + 16))

        const own = await expectFixedPoint(rows)

        expect(roundPool(rows)).toHaveLength(30 * perSender)
        expect(own.txs).toHaveLength(BLOCK_MAX_TXS)
    })

    it("is unchanged one transaction under, at and over the transaction cap", async () => {
        for (const total of [BLOCK_MAX_TXS - 1, BLOCK_MAX_TXS, BLOCK_MAX_TXS + 1]) {
            serial = 0
            const rows: any[] = []
            for (let i = 0; i < total; i++) rows.push(row(1 + (i % 50), 1 + Math.floor(i / 50)))

            const own = await expectFixedPoint(rows)

            expect(own.txs).toHaveLength(Math.min(total, BLOCK_MAX_TXS))
        }
    })

    it("is unchanged when the pool holds more bytes than a block takes", async () => {
        const rows: any[] = []
        // 40 senders x 12 rows of 20 to 60 KB: about four times the byte cap
        for (let s = 1; s <= 40; s++) {
            rows.push(...senderRows(s, 1, 12, { dataBytes: i => 20_000 + ((s * 7 + i * 13) % 5) * 10_000 }))
        }

        const own = await expectFixedPoint(rows)

        expect(bytesOf(roundPool(rows))).toBeGreaterThan(3 * BLOCK_MAX_CONTENT_BYTES)
        expect(own.txs.length).toBeLessThan(BLOCK_MAX_TXS)
        expect(bytesOf(own.txs)).toBeLessThanOrEqual(DEFAULT_BLOCK_CAPS.maxContentBytes)
        // The block is full: not even the smallest row left out would fit
        expect(bytesOf(own.txs) + 20_000).toBeGreaterThan(DEFAULT_BLOCK_CAPS.maxContentBytes)
    })

    it("is unchanged with both caps in reach: many small rows beside large ones", async () => {
        const rows: any[] = []
        for (let s = 1; s <= 20; s++) rows.push(...senderRows(s, 1, 60))
        for (let s = 21; s <= 40; s++) rows.push(...senderRows(s, 1, 8, { dataBytes: () => 150_000 }))

        const own = await expectFixedPoint(rows)

        expect(own.txs.length).toBeLessThanOrEqual(BLOCK_MAX_TXS)
        expect(bytesOf(own.txs)).toBeLessThanOrEqual(DEFAULT_BLOCK_CAPS.maxContentBytes)
        expect(own.txs.length).toBeLessThan(roundPool(rows).length)
    })

    it("is unchanged for a list the block caps chose from a larger ready pool and judged a second time", async () => {
        const rows: any[] = []
        // 25 senders x 50 ready rows, some with one nonce twice: over 1,250
        // rows the filters let in, of which a block takes 1,000
        for (let s = 1; s <= 25; s++) rows.push(...senderRows(s, 1, 50, { repeatAt: s % 5 === 0 ? 10 : undefined }))
        // and rows listed as failed beside them: used nonces, an expired reference
        accountNonces[account(30)] = 2
        rows.push(...senderRows(30, 1, 4))
        rows.push(...senderRows(31, 1, 3, { referenceBlock: i => (i === 0 ? HEAD - ROOM - 1 : HEAD) }))

        const own = await expectFixedPoint(rows)

        // What the filters let in before the caps chose is more than a block
        // takes, so the list is what the second judging pass gave
        const letIn = await judgeBlockTransactions(roundPool(rows), HEIGHT, {
            capped: false,
            osDenominationActive: true,
        })
        expect(letIn.txs.length).toBeGreaterThan(BLOCK_MAX_TXS)
        expect(own.txs.length).toBeLessThanOrEqual(BLOCK_MAX_TXS)
        expect(own.txs.length).toBeLessThan(letIn.txs.length)
        expect(own.txs.some(t => t.status === TRANSACTION_STATUS.FAILED)).toBe(true)
        // A sender the caps cut keeps a prefix of the rows the filters let in
        const ofSender = (txs: any[], from: number) => hashesOf(txs.filter(t => t.content.from === account(from)))
        let cut = 0
        for (let s = 1; s <= 31; s++) {
            const listed = ofSender(own.txs, s)
            const ready = ofSender(letIn.txs, s)
            expect(listed).toEqual(ready.slice(0, listed.length))
            if (listed.length < ready.length) cut += 1
        }
        expect(cut).toBeGreaterThan(0)
    })

    it("is unchanged with rows on both sides of each edge of the reference-block window", async () => {
        const rows: any[] = []
        let s = 1
        for (const reference of EDGE_REFERENCE_BLOCKS) {
            // one sender whose only row sits at the edge, one whose first row does
            rows.push(row(s++, 1, reference))
            rows.push(...senderRows(s++, 1, 4, { referenceBlock: i => (i === 0 ? reference : HEAD) }))
            // and one with the edge row behind ready ones
            rows.push(...senderRows(s++, 1, 4, { referenceBlock: i => (i === 2 ? reference : HEAD) }))
        }

        const own = await expectFixedPoint(rows)

        const kept = new Map(own.txs.map(t => [t.hash, t]))
        for (const r of rows) {
            const inWindow = r.reference_block >= HEAD - ROOM && r.reference_block <= HEAD
            const expired = r.reference_block < HEAD - ROOM && r.reference_block >= DEEP
            if (!inWindow && !expired) {
                // Older than the deep window or ahead of the head: left out
                expect(kept.has(r.hash)).toBe(false)
            } else if (expired) {
                // Listed as failed, by the member as by the secretary
                expect(kept.get(r.hash)?.status).toBe(TRANSACTION_STATUS.FAILED)
            }
        }
        expect(own.txs.some(t => t.status === TRANSACTION_STATUS.FAILED)).toBe(true)
        expect(own.txs.length).toBeLessThan(rows.length)
    })

    it("is unchanged with missing, repeated and already used nonces", async () => {
        const rows: any[] = []
        // a nonce missing in the middle: the rows behind it wait
        rows.push(...senderRows(1, 1, 8, { gapAt: 3 }))
        // the first nonce missing: none is ready
        rows.push(...senderRows(2, 2, 5))
        // one nonce twice: the second row is listed as failed
        rows.push(...senderRows(3, 1, 6, { repeatAt: 2 }))
        // nonces the chain already used, then ready ones
        accountNonces[account(4)] = 5
        rows.push(...senderRows(4, 3, 6))
        // an expired first row takes no nonce, so the next is judged against the chain
        rows.push(...senderRows(5, 1, 3, { referenceBlock: i => (i === 0 ? HEAD - ROOM - 1 : HEAD) }))
        accountNonces[account(6)] = 1
        rows.push(...senderRows(6, 1, 3, { referenceBlock: i => (i === 0 ? HEAD - ROOM - 1 : HEAD) }))

        const own = await expectFixedPoint(rows)

        const nonces = (from: number) =>
            own.txs.filter(t => t.content.from === account(from)).map(t => [t.content.nonce, t.status])
        const { PENDING, FAILED } = TRANSACTION_STATUS
        expect(nonces(1)).toEqual([[1, PENDING], [2, PENDING], [3, PENDING]])
        expect(nonces(2)).toEqual([])
        expect(nonces(3)).toEqual([[1, PENDING], [2, PENDING], [3, PENDING], [3, FAILED], [4, PENDING], [5, PENDING], [6, PENDING]])
        expect(nonces(4)).toEqual([[3, FAILED], [4, FAILED], [5, FAILED], [6, PENDING], [7, PENDING], [8, PENDING]])
        expect(nonces(5)).toEqual([[1, FAILED]])
        expect(nonces(6)).toEqual([[1, FAILED], [2, PENDING], [3, PENDING]])
    })

    it("is unchanged with more settlement batches than a block takes", async () => {
        const rows: any[] = []
        for (let s = 1; s <= MAX_SETTLEMENT_BATCHES_PER_BLOCK + 10; s++) rows.push(row(s, 0, HEAD, 0, "l2psBatch"))
        for (let s = 100; s <= 110; s++) rows.push(...senderRows(s, 1, 5))

        const own = await expectFixedPoint(rows)

        const ofType = (type: string) => own.txs.filter(t => String(t.content.type) === type)
        expect(ofType("l2psBatch")).toHaveLength(MAX_SETTLEMENT_BATCHES_PER_BLOCK)
        expect(ofType("native")).toHaveLength(55)
    })

    it("is unchanged for mixed pools over every cap at once", async () => {
        const perSender = getMempoolLimits().maxPerSender
        const LARGE_ROW = 125_000
        let fullByCount = 0
        let fullByBytes = 0
        let failedListed = 0
        for (let seed = 1; seed <= 12; seed++) {
            serial = 0
            accountNonces = {}
            const random = seeded(seed)
            const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)]
            const rows: any[] = []
            const senders = 80 + Math.floor(random() * 20)
            // Odd seeds carry large rows, so the byte cap is the one reached
            const heavy = seed % 2 === 1
            for (let s = 1; s <= senders; s++) {
                const used = pick([0, 0, 0, 3, 40])
                accountNonces[account(s)] = used
                const count = pick([1, 5, 20, perSender, perSender + 9, perSender + 30])
                const first = used + pick([1, 1, 1, 1, 1, 1, 0, -1, 2])
                rows.push(
                    ...senderRows(s, Math.max(first, 0), count, {
                        gapAt: random() < 0.15 ? Math.floor(random() * count) : undefined,
                        repeatAt: random() < 0.25 ? Math.floor(random() * count) : undefined,
                        referenceBlock: () => (random() < 0.03 ? pick(EDGE_REFERENCE_BLOCKS) : HEAD - Math.floor(random() * ROOM)),
                        dataBytes: () => (heavy && random() < 0.2 ? 5_000 + Math.floor(random() * (LARGE_ROW - 5_000)) : Math.floor(random() * 300)),
                    }),
                )
            }
            for (let b = 0; b < MAX_SETTLEMENT_BATCHES_PER_BLOCK + 10; b++) rows.push(row(1000 + b, 0, HEAD, 0, "l2psBatch"))

            const own = await expectFixedPoint(rows)

            const pooled = roundPool(rows)
            expect(pooled.length).toBeGreaterThan(BLOCK_MAX_TXS)
            expect(own.txs.length).toBeLessThanOrEqual(BLOCK_MAX_TXS)
            expect(bytesOf(own.txs)).toBeLessThanOrEqual(BLOCK_MAX_CONTENT_BYTES)
            // The share is chosen first and the batches past their own cap leave it after
            if (own.txs.length >= BLOCK_MAX_TXS - 10) fullByCount += 1
            if (bytesOf(own.txs) > BLOCK_MAX_CONTENT_BYTES - LARGE_ROW) fullByBytes += 1
            if (own.txs.some(t => t.status === TRANSACTION_STATUS.FAILED)) failedListed += 1
        }
        // The pools did reach each cap, and rows listed as failed
        expect(fullByCount).toBeGreaterThan(0)
        expect(fullByBytes).toBeGreaterThan(0)
        expect(failedListed).toBeGreaterThan(0)
    })
})
