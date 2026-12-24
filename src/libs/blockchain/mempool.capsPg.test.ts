/**
 * The mempool admission queries (pool usage, per-sender counts, eviction
 * ranking inputs, lifetime sweep) against a real Postgres.
 *
 * Opt-in: set L2PS_TEST_PG_URL to a disposable database whose name contains
 * "test" or "tmp", and L2PS_TEST_PG_DISPOSABLE=1. Anything else is refused.
 * The table lives in a schema of its own, created for the run and dropped
 * after it, so nothing already in the database is touched.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it, mock, spyOn } from "bun:test"
import { mockMempoolDeps } from "@/libs/blockchain/testSupport/mockMempoolDeps"
import { DataSource } from "typeorm"
import { MempoolTx } from "@/model/entities/Mempool"

const PG_URL = process.env.L2PS_TEST_PG_URL
const SCHEMA = `mempool_caps_test_${process.pid}_${Date.now()}`
const NOW = 1_800_000_000_000

function assertDisposable(url: string): void {
    if (process.env.L2PS_TEST_PG_DISPOSABLE !== "1") {
        throw new Error("L2PS_TEST_PG_URL is set but L2PS_TEST_PG_DISPOSABLE=1 is not; refusing to run")
    }
    const database = decodeURIComponent(new URL(url).pathname.replace(/^\//, ""))
    if (!/test|tmp/i.test(database)) {
        throw new Error(`Database "${database}" does not look disposable (no "test" or "tmp" in its name); refusing to run`)
    }
}

let ds: DataSource

const OWN_KEY = "0x" + "aa".repeat(32)

mockMempoolDeps(() => ds)
// The real shared state pulls in the whole network stack, bridge SDK and
// its tron dependency included, none of which these queries touch.
const sharedState = {
    lastBlockNumber: 100,
    publicKeyHex: OWN_KEY,
    inConsensusLoop: false,
}
const sharedStateModule = () => ({
    __esModule: true,
    getSharedState: sharedState,
    default: { getInstance: () => sharedState },
})
mock.module("src/utilities/sharedState", sharedStateModule)
mock.module("@/utilities/sharedState", sharedStateModule)
mock.module("src/libs/network/manageBridge", () => ({ __esModule: true, default: () => undefined }))
// Every sender can pay: the eviction test is about ranking, not funding.
mock.module("src/libs/blockchain/gcr/gcr", () => ({
    __esModule: true,
    default: { getAccountBalance: async () => 10n ** 30n },
}))

const { default: Mempool } = await import("./mempool")
const { txStoredBytes, txTotalFee, __resetMempoolLimits } = await import("./mempoolLimits")
const { __clearDroppedTxs: clearDroppedTxs, getDroppedTx } = await import("./droppedTransactions")

function row(hash: string, over: { from?: string; type?: string; ts?: unknown; fee?: unknown; extra?: unknown; ed?: string } = {}) {
    return {
        hash,
        timestamp: BigInt(NOW),
        content: {
            type: over.type ?? "native",
            from: over.from ?? "0xaaa",
            timestamp: "ts" in over ? over.ts : NOW,
            transaction_fee: "fee" in over ? over.fee : { network_fee: 1, rpc_fee: 1, additional_fee: 1 },
        },
        signature: { type: "ed25519", data: "ffee" },
        ed25519_signature: over.ed ?? null,
        status: "pending",
        blockNumber: 1,
        extra: over.extra ?? null,
        nonce: 0,
        reference_block: 1,
    } as never
}

describe.skipIf(!PG_URL)("mempool admission queries on Postgres", () => {
    beforeAll(async () => {
        assertDisposable(PG_URL as string)
        ds = new DataSource({
            type: "postgres",
            url: PG_URL,
            schema: SCHEMA,
            extra: { options: `-c search_path=${SCHEMA}` },
            entities: [MempoolTx],
        })
        await ds.initialize()
        await ds.query(`CREATE SCHEMA "${SCHEMA}"`)
        await ds.synchronize()
        ;(Mempool as any).repo = ds.getRepository(MempoolTx)
    })

    afterAll(async () => {
        __resetMempoolLimits()
        if (ds?.isInitialized) {
            await ds.query(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`)
            await ds.destroy()
        }
    })

    beforeEach(async () => {
        await ds.query('TRUNCATE "mempooltx"')
        ;(Mempool as any).lastAgeSweep = 0
        ;(Mempool as any).lastGossipEvictAttempt = 0
    })

    it("joins and removes either signer spelling under the canonical account", async () => {
        const bare = "ab".repeat(32)
        const key = "0x" + bare
        await ds.query("CREATE TABLE gcr_main (pubkey text PRIMARY KEY, nonce integer)")
        await ds.query("INSERT INTO gcr_main VALUES ($1, $2)", [key, 7])
        const repo = ds.getRepository(MempoolTx)
        const pqc = row("0x2") as any
        pqc.content.from_ed25519_address = bare.toUpperCase()
        await repo.insert([row("0x1", { from: bare }), pqc, row("0x3", { from: key })])
        const rows = await (Mempool as any).nonceRows(repo, [key], true)
        expect(rows.map((r: any) => r.confirmed)).toEqual([7, 7, 7])
        const deleted = await repo.createQueryBuilder().delete().from(MempoolTx)
            .where("hash = :hash", { hash: pqc.hash })
            .returning((Mempool as any).removalFields).execute()
        expect(deleted.raw).toEqual([{ hash: pqc.hash, account: key }])
    })

    it("totals count and stored bytes exactly as txStoredBytes measures one tx", async () => {
        const rows = [
            row("0x1"),
            row("0x2", { ed: "edsig" }),
            row("0x3", { extra: { a: 1 } }),
            row("0x4", { from: "0xmulti-é€" }),
        ]
        await ds.getRepository(MempoolTx).insert(rows)

        const usage = await Mempool.getUsage()
        expect(usage.count).toBe(4)
        // `extra` is jsonb, whose text form puts a space after the colon.
        const jsonbSlack = 1
        expect(usage.bytes).toBe(
            rows.reduce((n, r) => n + txStoredBytes(r as never), 0) + jsonbSlack,
        )
    })

    it("reports an empty pool as zero", async () => {
        expect(await Mempool.getUsage()).toEqual({ count: 0, bytes: 0 })
    })

    it("reads a sender's highest pending nonce, any case, without its relay batches", async () => {
        const at = (hash: string, from: string, nonce: number, type = "identity") => {
            const r = row(hash, { from, type }) as any
            r.content.nonce = nonce
            return r
        }
        await ds.getRepository(MempoolTx).insert([
            at("0x1", OWN_KEY, 20),
            at("0x2", OWN_KEY.toUpperCase().replace("0X", "0x"), 21, "instantMessaging"),
            at("0x3", OWN_KEY, 1_800_000_000_000_000, "l2psBatch"),
            at("0x4", "0xother", 99),
        ])
        expect(await Mempool.highestPendingNonce(OWN_KEY)).toBe(21)
        expect(await Mempool.highestPendingNonce("0xnobody")).toBe(0)
    })

    it("counts pending txs per sender case-insensitively, whatever their reference block", async () => {
        await ds.getRepository(MempoolTx).insert([
            row("0x1", { from: "0xAbC" }),
            row("0x2", { from: "0xabc" }),
            { ...(row("0x3", { from: "0xABC" }) as object), reference_block: 0 } as never,
            row("0x4", { from: "0xdef" }),
        ])
        const counts = await Mempool.countPendingBySenders(["0xAbC", "0xdef", "0xnobody"])
        expect(Object.fromEntries(counts)).toEqual({ "0xabc": 3, "0xdef": 1 })
        expect((await Mempool.countPendingBySenders([])).size).toBe(0)
    })

    it("lists each row's signed timestamp, fee and size for eviction ranking", async () => {
        await ds.getRepository(MempoolTx).insert([
            row("0xpays", { ts: NOW - 5, fee: { network_fee: 2, rpc_fee: "3", additional_fee: 0 } }),
            row("0xnofee", { fee: null }),
            row("0xbadts", { ts: "not-a-number" }),
        ])
        const byHash = Object.fromEntries(
            (await Mempool.listEvictionCandidates()).map(c => [c.hash, c]),
        )
        expect(byHash["0xpays"].timestamp).toBe(NOW - 5)
        expect(byHash["0xpays"].fee).toBe(2_000_000_003n)
        expect(byHash["0xnofee"].fee).toBe(0n)
        expect(byHash["0xbadts"].timestamp).toBe(0)
        expect(byHash["0xpays"].bytes).toBe(txStoredBytes(row("0xpays", { ts: NOW - 5, fee: { network_fee: 2, rpc_fee: "3", additional_fee: 0 } }) as never))
        expect(txTotalFee({ network_fee: 2, rpc_fee: "3" })).toBe(2_000_000_003n)
    })

    it("sweeps txs past their signed lifetime, reading the content and not the row's own timestamp", async () => {
        const tenMinutes = 10 * 60 * 1000
        await ds.getRepository(MempoolTx).insert([
            row("0xold", { ts: NOW - tenMinutes - 1 }),
            row("0xfresh", { ts: NOW - tenMinutes + 1000 }),
            // A relaying peer controls the row timestamp; the signed content wins.
            { ...(row("0xliar", { ts: NOW - tenMinutes - 5000 }) as object), timestamp: BigInt(NOW) } as never,
        ])

        expect(await Mempool.pruneExpiredByAge(NOW)).toBe(2)
        const left = (await ds.getRepository(MempoolTx).find()).map(r => r.hash).sort()
        expect(left).toEqual(["0xfresh"])
    })

    it("sweeps exactly the timestamps the admission check rejects as unusable", async () => {
        const { checkTxAge } = await import("./mempoolLimits")
        const cases: Record<string, unknown> = {
            "0xmissing": undefined,
            "0xstring": String(NOW),
            "0xfraction": NOW + 0.5,
            "0xzero": 0,
            "0xnegative": -5,
            "0xnull": null,
            "0xhuge": 1e16,
            "0xok": NOW,
        }
        for (const [hash, ts] of Object.entries(cases)) {
            await ds.getRepository(MempoolTx).insert([row(hash, { ts })])
        }
        await Mempool.pruneExpiredByAge(NOW)
        const left = (await ds.getRepository(MempoolTx).find()).map(r => r.hash)
        expect(left).toEqual(["0xok"])
        for (const [hash, ts] of Object.entries(cases)) {
            const verdict = checkTxAge({ content: { timestamp: ts } } as never, NOW)
            expect(verdict === null).toBe(hash === "0xok")
        }
    })

    it("neither sweeps nor offers for eviction the node's own relay txs, but does for anyone else's", async () => {
        await ds.getRepository(MempoolTx).insert([
            // Network clock in seconds: far older than any millisecond lifetime.
            row("0xown-relay", { from: OWN_KEY, type: "l2psBatch", ts: Math.floor(NOW / 1000) }),
            row("0xfake-relay", { from: "0xsomeone", type: "l2psBatch", ts: Math.floor(NOW / 1000) }),
            row("0xplain", { ts: NOW }),
        ])
        expect((await Mempool.listEvictionCandidates()).map(c => c.hash).sort()).toEqual([
            "0xfake-relay",
            "0xplain",
        ])
        expect(await Mempool.pruneExpiredByAge(NOW)).toBe(1)
        const left = (await ds.getRepository(MempoolTx).find()).map(r => r.hash).sort()
        expect(left).toEqual(["0xown-relay", "0xplain"])
    })

    it("keeps the txs of the locked block and of the running round's lists past their lifetime", async () => {
        const tenMinutes = 10 * 60 * 1000
        await ds.getRepository(MempoolTx).insert([
            row("0xlocked", { ts: NOW - tenMinutes - 60_000 }),
            row("0xround", { ts: NOW - tenMinutes - 60_000 }),
            row("0xold", { ts: NOW - tenMinutes - 60_000 }),
        ])
        const locked = spyOn(Mempool, "lockedHashes").mockReturnValue(new Set(["0xlocked"]))
        const roundTxs = await import("@/libs/consensus/v2/routines/roundTxs")
        const round = spyOn(roundTxs, "roundTxHashes").mockReturnValue(new Set(["0xround"]))
        try {
            expect(await Mempool.pruneExpiredByAge(NOW, true)).toBe(1)
        } finally {
            locked.mockRestore()
            round.mockRestore()
        }
        const left = (await ds.getRepository(MempoolTx).find()).map(r => r.hash).sort()
        expect(left).toEqual(["0xlocked", "0xround"])
    })

    it("throttles repeated sweeps unless forced", async () => {
        await Mempool.pruneExpiredByAge(NOW)
        await ds.getRepository(MempoolTx).insert([row("0xold", { ts: NOW - 20 * 60 * 1000 })])
        expect(await Mempool.pruneExpiredByAge(NOW + 500)).toBe(0)
        expect(await Mempool.pruneExpiredByAge(NOW + 500, true)).toBe(1)
    })

    it("records as dropped exactly the rows the sweeps delete, read back from RETURNING (#973)", async () => {
        clearDroppedTxs()
        // pruneAfterBlock sweeps by the real clock.
        const now = Date.now()
        const at = (hash: string, referenceBlock: number, ts: number) =>
            ({ ...(row(hash, { ts }) as object), reference_block: referenceBlock }) as never
        await ds.getRepository(MempoolTx).insert([
            at("0xold-ref", 1, now),
            at("0xin-window", 100, now),
            at("0xincluded", 100, now),
            at("0xold", 100, now - 11 * 60 * 1000),
        ])
        // lastBlock 100, room 1: the deep window starts at block 95.
        expect(await Mempool.pruneAfterBlock(100, ["0xincluded"])).toEqual({ included: 1, expired: 2 })
        expect(getDroppedTx("0xold-ref")).toMatchObject({ reason: "reference_block_expired", droppedAtBlock: 100 })
        expect(getDroppedTx("0xold")).toMatchObject({ reason: "expired" })
        expect(getDroppedTx("0xincluded")).toBeNull()
        expect(getDroppedTx("0xin-window")).toBeNull()
        const left = (await ds.getRepository(MempoolTx).find()).map(r => r.hash)
        expect(left).toEqual(["0xin-window"])
    })

    it("returns from a by-hash delete only the rows it removed, in and out of a transaction (#973)", async () => {
        await ds.getRepository(MempoolTx).insert([row("0xa", { ts: NOW }), row("0xb", { ts: NOW })])
        expect(await Mempool.removeTransactionsByHashes(["0xa", "0xgone"])).toEqual(["0xa"])
        const inTx = await ds.manager.transaction(em => Mempool.removeTransactionsByHashes(["0xa", "0xb"], em))
        expect(inTx).toEqual(["0xb"])
        expect(await Mempool.removeTransactionsByHashes([])).toEqual([])
        expect(await ds.getRepository(MempoolTx).count()).toBe(0)
    })

    it("plans eviction against the real pool for an RPC tx and leaves the pool untouched", async () => {
        const { __setMempoolLimits } = await import("./mempoolLimits")
        __setMempoolLimits({ maxTxs: 2 })
        try {
            await ds.getRepository(MempoolTx).insert([
                row("0xcheap", { ts: Date.now(), fee: { network_fee: 1 } }),
                row("0xdear", { ts: Date.now(), fee: { network_fee: 9 } }),
            ])
            const incoming = row("0xnew", { ts: Date.now(), fee: { network_fee: 5 } }) as any
            const plan = await Mempool.checkAdmission(incoming, "internal")
            expect(plan).toEqual({ reason: "pool_full" })
            const left = (await ds.getRepository(MempoolTx).find()).map(r => r.hash).sort()
            expect(left).toEqual(["0xcheap", "0xdear"])
        } finally {
            __resetMempoolLimits()
        }
    })

    // Postgres keeps a JSON number fee's stored digits; JS reads the fetched
    // row to the nearest double, 300000000000000500 DEM as 300000000000000512
    // DEM. Admission must rank by what listEvictionCandidates returns, as
    // chooseVictims does, not by the stored value.
    it("evicts the tx chooseVictims ranks cheapest when a number fee is past 2^53", async () => {
        const { __setMempoolLimits, chooseVictims } = await import("./mempoolLimits")
        __setMempoolLimits({ maxTxs: 2 })
        try {
            await ds.getRepository(MempoolTx).insert([
                row("0xnumber", { ts: Date.now(), fee: { network_fee: Number("300000000000000500") } }),
                row("0xstring", { ts: Date.now(), fee: { network_fee: "300000000000000500000000001" } }),
            ])
            const incoming = row("0xnew", {
                from: "0xpayer",
                ts: Date.now(),
                fee: { network_fee: "300000000000000500000000002" },
            }) as any
            const victims = chooseVictims(
                await Mempool.listEvictionCandidates(),
                { fee: txTotalFee(incoming.content.transaction_fee), bytes: txStoredBytes(incoming) },
                await Mempool.getUsage(),
            )
            expect(victims?.map(v => v.hash)).toEqual(["0xstring"])
            expect(await Mempool.checkAdmission(incoming, "gossip")).toEqual({ evict: ["0xstring"] })
            expect(await Mempool.checkAdmission(incoming, "rpc")).toEqual({ evict: ["0xstring"] })
        } finally {
            __resetMempoolLimits()
        }
    })

    // A digit string too long for Postgres numeric fits the pool's size caps.
    // Admission at a full pool must not cast held fees in SQL, or every later
    // submission fails with "value overflows numeric format".
    it("still plans eviction at a full pool holding a fee string too long for numeric", async () => {
        const { __setMempoolLimits } = await import("./mempoolLimits")
        __setMempoolLimits({ maxTxs: 2 })
        try {
            await ds.getRepository(MempoolTx).insert([
                row("0xlong", { ts: Date.now(), fee: { network_fee: "9".repeat(131_073) } }),
                row("0xcheap", { ts: Date.now(), fee: { network_fee: 1 } }),
            ])
            const incoming = row("0xnew", { from: "0xpayer", ts: Date.now(), fee: { network_fee: 5 } }) as any
            expect(await Mempool.checkAdmission(incoming, "gossip")).toEqual({ evict: ["0xcheap"] })
            expect(await Mempool.checkAdmission(incoming, "rpc")).toEqual({ evict: ["0xcheap"] })
        } finally {
            __resetMempoolLimits()
        }
    })
})
