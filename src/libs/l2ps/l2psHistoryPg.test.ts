/**
 * History retention and the sync time cursor, against a real Postgres.
 *
 * `created_at` is `timestamp` without a zone, filled by the database's
 * `now()`. node-postgres serialises a JS Date in the process's local zone and
 * the cast drops the offset, so a Date compared with that column is off by the
 * process's UTC offset. Run this under more than one `TZ` to see it.
 *
 * Opt-in: set L2PS_TEST_PG_URL to a disposable database whose name contains
 * "test" or "tmp", and L2PS_TEST_PG_DISPOSABLE=1. Anything else is refused.
 * Even then the tables live in a schema of their own, created for the run and
 * dropped after it, so nothing already in the database is touched.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it, jest } from "bun:test"
import { DataSource } from "typeorm"
import { L2PSTransaction } from "@/model/entities/L2PSTransactions"
import { L2PSExecutedHash } from "@/model/entities/L2PSExecutedHashes"
import { L2PSMempoolTx } from "@/model/entities/L2PSMempool"

const PG_URL = process.env.L2PS_TEST_PG_URL
const HOUR = 60 * 60 * 1000
const SCHEMA = `l2ps_test_${process.pid}_${Date.now()}`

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

jest.mock("src/config", () => ({
    Config: { getInstance: () => ({ l2ps: { historyStorePlaintext: false } }) },
}))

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

jest.mock("@/model/datasource", () => ({
    __esModule: true,
    default: { getInstance: async () => ({ getDataSource: () => ds }) },
}))

import L2PSTransactionExecutor from "./L2PSTransactionExecutor"

async function insertAged(hash: string, ageMs: number, encryptedHash?: string): Promise<void> {
    await ds.getRepository(L2PSTransaction).insert({
        l2ps_uid: "subnet-1",
        hash,
        ...(encryptedHash ? { encrypted_hash: encryptedHash } : {}),
        type: "native",
        from_address: "a",
        to_address: "b",
        amount: 0n,
        nonce: 0n,
        timestamp: 1n,
    } as never)
    // Aged by the database's own clock, the way `now()` wrote it.
    await ds.query(
        `UPDATE "l2ps_transactions" SET "created_at" = now()::timestamp - make_interval(secs => $2::double precision / 1000) WHERE "hash" = $1`,
        [hash, ageMs],
    )
}

let queued = 0

async function insertQueued(hash: string, status: string): Promise<void> {
    await ds.getRepository(L2PSMempoolTx).insert({
        hash,
        l2ps_uid: "subnet-1",
        sequence_number: String(++queued),
        original_hash: `orig-${hash}`,
        encrypted_tx: {} as never,
        status,
        timestamp: "1",
        block_number: 0,
    })
}

describe.skipIf(!PG_URL)(`L2PS history on Postgres (TZ=${process.env.TZ ?? "unset"})`, () => {
    beforeAll(async () => {
        assertDisposable(PG_URL as string)
        ds = new DataSource({
            type: "postgres",
            url: PG_URL,
            schema: SCHEMA,
            // The executor's raw SQL names tables unqualified.
            extra: { options: `-c search_path=${SCHEMA}` },
            entities: [L2PSTransaction, L2PSExecutedHash, L2PSMempoolTx],
        })
        await ds.initialize()
        await ds.query(`CREATE SCHEMA "${SCHEMA}"`)
        await ds.synchronize()
    })

    afterAll(async () => {
        if (ds?.isInitialized) {
            await ds.query(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`)
            await ds.destroy()
        }
    })

    beforeEach(async () => {
        await ds.query(`TRUNCATE "l2ps_transactions", "l2ps_executed_hashes", "l2ps_mempool" RESTART IDENTITY`)
        ;(L2PSTransactionExecutor as unknown as { l1Repo: unknown }).l1Repo = {}
    })

    it("prunes by age whatever the process time zone", async () => {
        await insertAged("old", 3 * HOUR)
        await insertAged("recent", 1 * HOUR)

        await expect(L2PSTransactionExecutor.pruneHistory(2 / 24)).resolves.toBe(1)

        const left = await ds.getRepository(L2PSTransaction).find()
        expect(left.map(r => r.hash)).toEqual(["recent"])
    })

    it("keeps a transfer past retention while its queue row can still settle", async () => {
        for (const status of ["executed", "deferred", "batched", "confirmed", "failed"]) {
            await insertAged(`tx-${status}`, 3 * HOUR, `enc-${status}`)
            await insertQueued(`enc-${status}`, status)
        }
        await insertAged("tx-dropped", 3 * HOUR, "enc-dropped")

        await expect(L2PSTransactionExecutor.pruneHistory(2 / 24)).resolves.toBe(3)

        const left = await ds.getRepository(L2PSTransaction).find({ order: { hash: "ASC" } })
        expect(left.map(r => r.hash)).toEqual(["tx-batched", "tx-deferred", "tx-executed"])
    })

    it("prunes a kept transfer once its queue row settles", async () => {
        await insertAged("tx", 3 * HOUR, "enc")
        await insertQueued("enc", "batched")
        await expect(L2PSTransactionExecutor.pruneHistory(2 / 24)).resolves.toBe(0)

        await ds.getRepository(L2PSMempoolTx).update({ hash: "enc" }, { status: "confirmed" })

        await expect(L2PSTransactionExecutor.pruneHistory(2 / 24)).resolves.toBe(1)
        expect(await L2PSTransactionExecutor.hasExecuted("tx")).toBe(true)
    })

    it("serves rows recorded after a peer's time cursor whatever the process time zone", async () => {
        await insertAged("old", 3 * HOUR)
        await insertAged("recent", 1 * HOUR)

        const page = await L2PSTransactionExecutor.getSubnetTransactions("subnet-1", 100, {
            sinceMs: Date.now() - 2 * HOUR,
        })

        expect(page.rows.map(r => r.hash)).toEqual(["recent"])
    })

    it("still refuses a pruned transfer as already executed", async () => {
        await insertAged("paid-out", 3 * HOUR)
        expect(await L2PSTransactionExecutor.hasExecuted("paid-out")).toBe(true)

        await L2PSTransactionExecutor.pruneHistory(2 / 24)

        expect(await ds.getRepository(L2PSTransaction).count()).toBe(0)
        expect(await L2PSTransactionExecutor.hasExecuted("paid-out")).toBe(true)
        expect(await L2PSTransactionExecutor.hasExecuted("never-ran")).toBe(false)
    })

    describe("account history paging", () => {
        async function insertAt(hash: string, timestamp: number, from = "alice", to = "bob"): Promise<void> {
            await ds.getRepository(L2PSTransaction).insert({
                l2ps_uid: "subnet-1",
                hash,
                type: "native",
                from_address: from,
                to_address: to,
                amount: 0n,
                nonce: 0n,
                timestamp: BigInt(timestamp),
            } as never)
        }

        it("pages through rows that share a timestamp without losing or repeating any", async () => {
            for (let i = 0; i < 7; i++) await insertAt(`tie-${i}`, 1000)
            await insertAt("newer", 2000)

            const seen: string[] = []
            for (let offset = 0; offset < 8; offset += 3) {
                const page = await L2PSTransactionExecutor.getAccountTransactions("subnet-1", "alice", 3, offset)
                seen.push(...page.map(r => r.hash))
            }

            expect(seen[0]).toBe("newer")
            expect(new Set(seen).size).toBe(8)
            expect(seen.slice(1)).toEqual(["tie-6", "tie-5", "tie-4", "tie-3", "tie-2", "tie-1", "tie-0"])
        })

        it("keeps the single-query order across a keyset boundary inside a timestamp tie", async () => {
            await insertAt("newer", 3000)
            for (let i = 0; i < 35; i++) await insertAt(`tie-${i}`, 2000)
            await insertAt("older", 1000)

            const read = L2PSTransactionExecutor.getAccountTransactions.bind(L2PSTransactionExecutor)
            const all = await read("subnet-1", "alice", 100)
            const first = await read("subnet-1", "alice", 32)
            const second = await read("subnet-1", "alice", 32, 0, 0, first[31])

            expect(second.map(row => row.hash)).toEqual(["tie-3", "tie-2", "tie-1", "tie-0", "older"])
            expect([...first, ...second].map(row => row.id)).toEqual(all.map(row => row.id))
        })

        it("applies since in the query and keeps the other subnets and parties out", async () => {
            await insertAt("old", 1000)
            await insertAt("edge", 2000)
            await insertAt("new", 3000)
            await insertAt("stranger", 3000, "carol", "dave")
            await insertAt("self", 4000, "alice", "alice")

            const page = await L2PSTransactionExecutor.getAccountTransactions("subnet-1", "alice", 100, 0, 2000)
            expect(page.map(r => r.hash)).toEqual(["self", "new"])

            const other = await L2PSTransactionExecutor.getAccountTransactions("subnet-2", "alice")
            expect(other).toEqual([])
        })

        it("serves history after the aggregation queue has swept its rows", async () => {
            // The queue table is not even present in this schema: history
            // must not depend on it.
            await insertAt("kept", 1000)
            const page = await L2PSTransactionExecutor.getAccountTransactions("subnet-1", "bob")
            expect(page.map(r => r.hash)).toEqual(["kept"])
        })
    })

    describe("scrubStoredPlaintext", () => {
        async function insertWith(hash: string, content: unknown, envelope: unknown): Promise<void> {
            await ds.getRepository(L2PSTransaction).insert({
                l2ps_uid: "subnet-1",
                hash,
                type: "native",
                from_address: "a",
                to_address: "b",
                amount: 0n,
                nonce: 0n,
                timestamp: 1n,
                content,
                encrypted_payload: envelope,
            } as never)
        }

        it("blanks plaintext only where the ciphertext is kept, across batches", async () => {
            await insertWith("both-1", { data: ["native", { message: "x" }] }, { ct: 1 })
            await insertWith("both-2", { data: ["native", { message: "y" }] }, { ct: 2 })
            await insertWith("both-3", { data: ["native", { message: "z" }] }, { ct: 3 })
            await insertWith("legacy", { data: ["native", { message: "only copy" }] }, null)
            await insertWith("clean", null, { ct: 4 })

            await expect(L2PSTransactionExecutor.scrubStoredPlaintext(2)).resolves.toBe(3)

            const rows = await ds.getRepository(L2PSTransaction).find({ order: { id: "ASC" } })
            expect(rows.map(r => r.content === null)).toEqual([true, true, true, false, true])
            expect(rows.map(r => r.encrypted_payload !== null)).toEqual([true, true, true, false, true])
            await expect(L2PSTransactionExecutor.scrubStoredPlaintext(2)).resolves.toBe(0)
        })
    })
})
