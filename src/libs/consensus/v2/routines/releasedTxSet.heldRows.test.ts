/**
 * A transaction the secretary listed stays with the round until the round
 * ends. The pool keeps its row whatever a merge brings for its sender, the
 * secretary serves the row it read when it made the list, and a member
 * forges from the rows it read or fetched once.
 *
 * Run against the pool itself: Mempool.receive with its per-sender cap, the
 * getTxsByHashes call a member fetches with, and the judgement of the list.
 * Only the database table and the signature workers are stood in for.
 */

import { beforeEach, describe, expect, it, jest, mock, spyOn } from "bun:test"

const quietLog = {
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    warning: jest.fn(),
    error: jest.fn(),
    only: jest.fn(),
    custom: jest.fn(),
}
const HEAD = 100
const HEIGHT = HEAD + 1
const sharedState: Record<string, any> = {
    lastBlockNumber: HEAD,
    referenceBlockRoom: 1,
    publicKeyHex: "self",
    batchSyncTxSize: 1000,
    batchSyncTxLimit: 1000,
    genesisBlockHash: null,
    identityFile: ".demos_identity",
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
mockBoth("model/datasource", () => ({ __esModule: true, default: { getInstance: jest.fn() } }))
mockBoth("libs/blockchain/gcr/gcr", () => ({
    __esModule: true,
    default: {
        // The sender's next nonce is 5
        getAccountNonces: async (accounts: string[]) => Object.fromEntries(accounts.map(a => [a, 4])),
    },
}))
mockBoth("libs/blockchain/chain", () => ({
    __esModule: true,
    default: {
        getLastBlockNumber: async () => HEAD,
        getExistingTransactionHashes: async () => new Set<string>(),
        getTransactionsFromHashes: async () => [],
        getTransactionSizes: async () => new Map(),
    },
}))
// Signatures and derived edits are not what this file is about: every row
// here is one the pool's checks admit.
mockBoth("libs/blockchain/validation/txValidatorPool", () => ({
    __esModule: true,
    default: {
        getInstance: () => ({
            validate: async (txs: Array<{ hash: string }>) => txs.map(t => ({ valid: true, hash: t.hash })),
        }),
    },
}))
// A copy: the module's own bindings are the ones replaced below
const realEditBinding = { ...(await import("src/libs/blockchain/validation/editBinding")) }
mockBoth("libs/blockchain/validation/editBinding", () => ({
    ...realEditBinding,
    verifyAdmissionEdits: async () => ({ ok: true }),
    admissionReads: () => ({}),
    loadAdmissionReads: async () => undefined,
}))
mockBoth("libs/consensus/v2/types/secretaryManager", () => ({
    __esModule: true,
    default: class {
        static lastBlockRef = HEIGHT
    },
}))

/** The pool's table. Each node of this file has one of its own. */
let table = new Map<string, any>()
mockBoth("libs/blockchain/chainDb", () => ({
    chunkedInsert: async (_repo: unknown, _entity: unknown, rows: any[]) => {
        for (const row of rows) table.set(row.hash, structuredClone(row))
        return { inserted: rows.length }
    },
}))
const senderOf = (row: any) => String(row.content.from).toLowerCase()
const tableRepo = {
    manager: { getRepository: () => ({ find: async () => [{ pubkey: SENDER, nonce: 4 }] }) },
    find: async (options: any = {}) => {
        const where = options.where ?? {}
        return [...table.values()]
            .filter(row => !where.hash || where.hash.value.includes(row.hash))
            .filter(row => !where.blockNumber || row.blockNumber <= where.blockNumber.value)
            .map(row => structuredClone(row))
    },
    // The per-sender cap's read: every pending row of the named senders
    query: async (_sql: string, [senders]: [string[]]) =>
        [...table.values()]
            .filter(row => senders.includes(senderOf(row)))
            .map(row => ({ hash: row.hash, nonce_content: row.content, sender: senderOf(row), nonce: String(row.content.nonce), type: row.content.type })),
    delete: async (where: { hash: { value: string[] } }) => {
        for (const hash of where.hash.value) table.delete(hash)
        return { affected: where.hash.value.length }
    },
}

const { cloneDefaultForkConfig } = await import("@/forks/forkConfig")
// eslint-disable-next-line @typescript-eslint/naming-convention -- a class, read once the module mocks are in place
const { default: Mempool } = await import("src/libs/blockchain/mempool")
// An empty pool by usage: merges here are not held to the ceiling
Mempool.getUsage = async () => ({ count: 0, bytes: 0 })
const { getMempoolLimits, holdSendersToCap } = await import("src/libs/blockchain/mempoolLimits")

// The removal builds a query; this pool is a plain table whose delete takes
// the hash list, as the removal's WHERE does.
spyOn(Mempool, "removeTransactionsByHashes").mockImplementation(async (hashes: string[]) => {
    const held = hashes.filter(hash => table.has(hash))
    await tableRepo.delete({ hash: { value: held } })
    return held
})
const { default: getTxsByHashes } = await import("src/libs/network/routines/nodecalls/getTxsByHashes")
const { judgeBlockTransactions } = await import("./blockTransactions")
const { orderDeterministically } = await import("./deterministicOrder")
const { takeReleasedSet } = await import("./releasedTxSet")
const { endRoundTxs, resetRoundTxs } = await import("./roundTxs")

const SENDER = "0x" + "ab".repeat(32)

function row(hash: string, nonce?: number) {
    return {
        hash,
        status: "pending",
        reference_block: HEAD,
        blockNumber: HEAD,
        content: {
            reference_block: HEAD,
            type: nonce === undefined ? "instantMessaging" : "native",
            from: SENDER,
            from_ed25519_address: SENDER,
            nonce: nonce ?? 5,
            timestamp: 1_700_000_000_000,
            gcr_edits: nonce === undefined ? [] : [{ type: "nonce", account: SENDER }],
        },
    } as any
}

// The listed row is the sender's next nonce. The per-sender cap ranks each
// of the 64 others ahead of it.
const listed = row("0x" + "ff".repeat(32), 5)
const betterRanked = () =>
    Array.from({ length: getMempoolLimits().maxPerSender }, (_, i) => row("0x" + i.toString(16).padStart(64, "0")))

/** The round's pool as a node reads it, and what it judges from it. */
async function judgeOwnPool() {
    const pooled = holdSendersToCap((await Mempool.getMempool(HEIGHT)) as any[])
    for (const tx of pooled) tx.blockNumber = HEIGHT
    return await judgeBlockTransactions(orderDeterministically(pooled), HEIGHT, {
        capped: true,
        osDenominationActive: true,
    })
}

/** A node of its own: its table, and nothing held for a round yet. */
function node(rows: any[] = []) {
    table = new Map(rows.map(r => [r.hash, structuredClone(r)]))
    resetRoundTxs()
    return table
}

const hashesOf = (txs: any[] | undefined) => (txs ?? []).map(t => t.hash)

beforeEach(() => {
    const forkConfig = cloneDefaultForkConfig() as unknown as Record<string, { activationHeight: number | null }>
    for (const name of ["osDenomination", "blockCaps", "nonceIntegrity", "releasedTxSet"]) {
        forkConfig[name].activationHeight = 0
    }
    sharedState.forkConfig = forkConfig
    ;(Mempool as any).repo = tableRepo
    node()
})

describe("a transaction the secretary listed, held for the round under the per-sender cap", () => {
    /**
     * The secretary makes its list and releases it. A merge then brings 64
     * rows of the listed row's sender that the cap ranks ahead of it, and a
     * member asks for the row. Returns what the secretary forged and what
     * it served.
     */
    async function secretaryRound(holdsItsList: boolean) {
        const pool = node([listed])
        const own = await judgeOwnPool()
        expect(hashesOf(own.txs)).toEqual([listed.hash])

        const round = { ownTxSet: null as string[] | null, resolveTxSet: () => round.ownTxSet }
        let answer: Awaited<ReturnType<typeof getTxsByHashes>> | null = null
        const taken = await takeReleasedSet(
            HEIGHT,
            own,
            round,
            async () => {
                if (!holdsItsList) endRoundTxs(HEIGHT)
                await Mempool.receive(betterRanked())
                answer = await getTxsByHashes({ hashes: [listed.hash] })
            },
            () => [],
        )
        return { pool, taken, answer: answer as unknown as Awaited<ReturnType<typeof getTxsByHashes>> }
    }

    it("is the cap's to rank like any other row when no round holds it", async () => {
        const { pool, answer } = await secretaryRound(false)

        expect(pool.has(listed.hash)).toBe(false)
        expect(pool.size).toBe(64)
        // A row the pool gave up is not served
        expect(answer.result).toBe(404)
    })

    it("stays pooled on the secretary, is served to a member, and both forge it", async () => {
        const { pool, taken, answer } = await secretaryRound(true)

        // The merge took its 64 rows in and gave nothing up
        expect(pool.has(listed.hash)).toBe(true)
        expect(pool.size).toBe(65)
        expect(hashesOf(taken.txs?.txs)).toEqual([listed.hash])
        expect(answer.result).toBe(200)
        expect(hashesOf(answer.response)).toEqual([listed.hash])

        // A member that never held the row: it fetches it from the secretary
        const memberPool = node()
        const secretary = {
            identity: "secretary",
            connection: { string: "http://secretary" },
            call: jest.fn(async () => structuredClone(answer)),
        } as any
        const memberOwn = await judgeOwnPool()
        const memberRound = { ownTxSet: null as string[] | null, resolveTxSet: () => [listed.hash] }
        const forged = await takeReleasedSet(HEIGHT, memberOwn, memberRound, async () => null, () => [secretary])

        expect(forged.untaken).toEqual([])
        expect(hashesOf(forged.txs?.txs)).toEqual([listed.hash])
        expect(forged.txs?.txs[0].status).toBe("pending")
        expect(memberPool.has(listed.hash)).toBe(true)

        // The same 64 rows reach the member next: its pool keeps the listed row too
        await Mempool.receive(betterRanked())
        expect(memberPool.has(listed.hash)).toBe(true)
        expect(memberPool.size).toBe(65)
    })

    it("is served from the rows the secretary read even when its pool no longer has the row", async () => {
        const pool = node([listed])
        const own = await judgeOwnPool()
        const round = { ownTxSet: null as string[] | null, resolveTxSet: () => round.ownTxSet }
        let answer: Awaited<ReturnType<typeof getTxsByHashes>> | null = null
        const taken = await takeReleasedSet(
            HEIGHT,
            own,
            round,
            async () => {
                // Gone from the table between the pool read and the fetch
                pool.delete(listed.hash)
                answer = await getTxsByHashes({ hashes: [listed.hash] })
            },
            () => [],
        )

        expect(hashesOf((answer as any).response)).toEqual([listed.hash])
        expect((answer as any).response[0].pending).toBe(true)
        // The secretary forges the rows it read, not a second read of its pool
        expect(hashesOf(taken.txs?.txs)).toEqual([listed.hash])
    })

    it("is the pool's to give up again once the round has ended", async () => {
        const { pool } = await secretaryRound(true)
        expect(pool.has(listed.hash)).toBe(true)

        endRoundTxs(HEIGHT)
        // One more row of the sender arrives: the cap now ranks all 66 again
        await Mempool.receive([row("0x" + "0f".repeat(32))])

        expect(pool.has(listed.hash)).toBe(false)
        expect((await getTxsByHashes({ hashes: [listed.hash] })).result).toBe(404)
    })
})
