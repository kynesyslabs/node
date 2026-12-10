/**
 * The entry node's settlement loop, with the planner, prover, mempool and
 * chain replaced by in-memory fakes. Transfers are real: commitments come
 * from encoding.ts and signatures from fixed-seed keys.
 */
import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test"

/** Everything logged above debug. */
const loud: string[] = []
const shout = (...args: unknown[]) => {
    loud.push(args.map(String).join(" "))
}
mock.module("src/utilities/logger", () => ({
    __esModule: true,
    default: { debug() {}, info: shout, warning: shout, warn: shout, error: shout, only: shout, custom() {} },
}))

import { L2PS_STATUS } from "@/libs/blockchain/l2ps_mempool"
import type { TxStatus } from "@/libs/blockchain/chainTypes"
import { SETTLEMENT_TRANSFERS, fieldToHex } from "./encoding"
import { SettlementAggregator, type HistoryStatus, type SettlementDeps } from "./aggregator"
import { openSettlementTransfer } from "./transfer"
import type { DecryptedTransfer, SettlementPlan } from "./types"
import type { TipAccount } from "./tipState"
import { L2PS_SUBNETS_PER_ACCOUNT } from "./l2psNonce"
import { getSharedState } from "@/utilities/sharedState"
import type { SettlementRecord } from "./validation"
import { UID, innerTx, key, netChanges, signedTransfer } from "./__fixtures__/settlementKit"

const ALICE = key(1)
const BOB = key(2)
const CAROL = key(3)
const DAVE = key(4)
const FEE = 3n

interface Row {
    hash: string
    original_hash: string
    l2ps_uid: string
    encrypted_tx: unknown
    status: string
    block_number: number
}

let rows: Map<string, Row>
let tip: Map<string, { balance: bigint; nonce: bigint; l2psNonces?: Record<string, number> }>
let statuses: Map<string, TxStatus>
let submitted: { l1: string; record: SettlementRecord; rows: string[] }[]
let history: { hash: string; status: HistoryStatus; message: string; l1?: string }[]
let historyBatch: Map<string, string>
let head: number
let now: number
let proveCalls: number
let proverFails: boolean
/** Transfers the prover cannot build a witness for. */
let poisoned: Set<string>
let submitRefuses: boolean
/** Subnets whose batches the mempool refuses for good. */
let refusedSubnets: Set<string>
/** Subnets whose batches the mempool refuses for now (pool full). */
let busySubnets: Set<string>
let minimumFee: bigint
/** Resolves when the submission's signing is done. */
let signing: Promise<void>
/** The mempool insert refuses after the batch link is written. */
let insertRefuses: boolean
/** The mempool insert throws after the batch went in. */
let insertThrows: boolean

/** A planner that takes transfers in order while the sender can pay and the nonce is next. */
function plan(transfers: DecryptedTransfer[], balances: Map<string, bigint>, nonces: Map<string, bigint>): SettlementPlan {
    const bal = new Map(balances)
    const next = new Map<string, bigint>()
    const taken: DecryptedTransfer[] = []
    const deferred: SettlementPlan["deferred"] = []
    for (const t of transfers) {
        const nonce = next.get(t.from) ?? (nonces.get(t.from) ?? 0n) + 1n
        const cost = t.amount + t.fee
        if (taken.length >= SETTLEMENT_TRANSFERS || t.nonce !== nonce || (bal.get(t.from) ?? 0n) < cost) {
            deferred.push({ transfer: t, reason: "not now" })
            continue
        }
        bal.set(t.from, (bal.get(t.from) ?? 0n) - cost)
        bal.set(t.to, (bal.get(t.to) ?? 0n) + t.amount)
        next.set(t.from, nonce + 1n)
        taken.push(t)
    }
    return { transfers: taken, deferred, changes: netChanges(taken) }
}

function deps(): SettlementDeps {
    return {
        subnets: async status => [...new Set([...rows.values()].filter(r => r.status === status).map(r => r.l2ps_uid))],
        rows: async (uid, status, limit, offset = 0) =>
            [...rows.values()].filter(r => r.l2ps_uid === uid && r.status === status).slice(offset, offset + limit) as any,
        open: async (_uid, row: any) => openSettlementTransfer(row.encrypted_tx, row.hash),
        tip: async (_uid, accounts) => {
            const out = new Map<string, TipAccount>()
            for (const a of accounts) out.set(a, { l2psNonces: {}, ...(tip.get(a) ?? { balance: 0n, nonce: 0n }) })
            return out
        },
        minimumFee: async () => minimumFee,
        plan,
        prove: async p => {
            proveCalls++
            if (proverFails) throw new Error("prover subprocess exited")
            if (p.transfers.some(t => poisoned.has(t.txHash))) throw new Error("witness builder refused the batch")
            return { proof: { id: `proof${proveCalls}` }, publicSignals: [] }
        },
        // The real submission's order: refusals the pool knows up front, the
        // slow signing, the stop check, the batch link, then the insert.
        submit: async (_uid, record, batchRows, gate) => {
            if (submitRefuses || refusedSubnets.has(_uid)) return { ok: false, permanent: true, reason: "unstorable" }
            if (busySubnets.has(_uid)) return { ok: false, permanent: false, reason: "mempool full" }
            await signing
            const l1 = `l1_${submitted.length + 1}`
            if (gate.stopped()) return { ok: false, permanent: false, reason: "stopping" }
            try {
                await gate.beforeSend(l1)
            } catch (error) {
                return { ok: false, permanent: false, reason: String(error) }
            }
            if (insertRefuses) return { ok: false, permanent: false, reason: "nonce taken" }
            submitted.push({ l1, record, rows: batchRows.map(r => r.hash) })
            if (insertThrows) return { ok: false, permanent: false, reason: "connection reset", maybeSent: true }
            statuses.set(l1, { state: "pending" })
            return { ok: true, l1TxHash: l1 }
        },
        status: async hash => statuses.get(hash) ?? { state: "unknown" },
        setRows: async (hashes, status) => {
            // A status write also renews the row's timestamp, the queue order.
            for (const h of hashes) {
                const row = rows.get(h)!
                rows.delete(h)
                rows.set(h, { ...row, status })
            }
        },
        history: async (hash, status, message, l1) => {
            history.push({ hash, status, message, l1 })
            if (l1) historyBatch.set(hash, l1)
        },
        historyBatchHash: async (_uid, row: any) => historyBatch.get(row.hash) ?? null,
        failedInHistory: async hashes => {
            const last = new Map(history.map(h => [h.hash, h.status]))
            return new Set(hashes.filter(h => last.get(h) === "failed"))
        },
        head: () => head,
        now: () => now,
    }
}

const LIMITS = {
    minBatchSize: 1,
    maxBatchesPerCycle: 3,
    queueWindow: 100,
    expiryBlocks: 6,
    deferredTtlBlocks: 30,
    proverBackoffMs: 5_000,
    proverBackoffMaxMs: 60_000,
    provers: 1,
}

function queue(t: DecryptedTransfer, status: string = L2PS_STATUS.EXECUTED, inner: unknown = innerTx(t), uid = UID) {
    rows.set(t.txHash, {
        hash: t.txHash,
        original_hash: `orig_${t.txHash}`,
        l2ps_uid: uid,
        encrypted_tx: inner,
        status,
        block_number: head,
    })
}

const pay = (from: typeof ALICE, to: string, amount: bigint, nonce: bigint) =>
    signedTransfer({ from, to, amount, fee: FEE, nonce })
const statusOf = (t: DecryptedTransfer) => rows.get(t.txHash)!.status

beforeEach(() => {
    loud.length = 0
    rows = new Map()
    tip = new Map([
        [ALICE.account, { balance: 100n, nonce: 4n }],
        [BOB.account, { balance: 50n, nonce: 0n }],
        [CAROL.account, { balance: 0n, nonce: 0n }],
    ])
    statuses = new Map()
    submitted = []
    history = []
    historyBatch = new Map()
    head = 100
    now = 1_000_000
    proveCalls = 0
    proverFails = false
    poisoned = new Set()
    submitRefuses = false
    refusedSubnets = new Set()
    busySubnets = new Set()
    minimumFee = FEE
    signing = Promise.resolve()
    insertRefuses = false
    insertThrows = false
})

describe("SettlementAggregator", () => {
    it("submits a proven settlement record and marks its transfers batched", async () => {
        const t1 = pay(ALICE, BOB.account, 10n, 5n)
        const t2 = pay(ALICE, CAROL.account, 1n, 6n)
        queue(t1)
        queue(t2)
        const agg = new SettlementAggregator(deps(), LIMITS)

        expect(await agg.cycle()).toEqual({ submitted: 1, transfers: 2 })

        expect(submitted).toHaveLength(1)
        const { record } = submitted[0]
        expect(record.version).toBe(1)
        expect(record.transfers).toEqual(
            [t1, t2].map(t => ({
                commitment: fieldToHex(t.commitment),
                signer: ALICE.account,
                nonce: t.nonce.toString(),
                fee: "3",
                signature: t.signature,
            })),
        )
        expect(record.changes).toEqual(netChanges([t1, t2]).map(c => ({ account: c.account, delta: c.delta.toString() })))
        expect(record.proof).toEqual({ id: "proof1" })
        expect(statusOf(t1)).toBe(L2PS_STATUS.BATCHED)
        expect(history.filter(h => h.status === "batched").map(h => h.l1)).toEqual(["l1_1", "l1_1"])
    })

    it("drops a transfer whose L2PS nonce is already spent, and an old-format one, with a history status", async () => {
        const spent = pay(ALICE, BOB.account, 10n, 4n)
        const old = pay(BOB, CAROL.account, 1n, 1n)
        const inner = innerTx(old) as any
        delete inner.content.data[1].settlement
        queue(spent)
        queue(old, L2PS_STATUS.EXECUTED, inner)

        await new SettlementAggregator(deps(), LIMITS).cycle()

        expect(submitted).toHaveLength(0)
        expect(statusOf(spent)).toBe(L2PS_STATUS.FAILED)
        expect(statusOf(old)).toBe(L2PS_STATUS.FAILED)
        expect(history.find(h => h.hash === spent.txHash)).toMatchObject({ status: "failed" })
        expect(history.find(h => h.hash === spent.txHash)!.message).toContain("already spent in this subnet")
        expect(history.find(h => h.hash === old.txHash)!.message).toContain("old-format")
    })

    it("drops a transfer whose fee is below the native transfer fee now, so no doomed batch is proved", async () => {
        const cheap = pay(ALICE, BOB.account, 10n, 5n)
        queue(cheap)
        minimumFee = FEE + 1n

        await new SettlementAggregator(deps(), LIMITS).cycle()

        expect(proveCalls).toBe(0)
        expect(submitted).toHaveLength(0)
        expect(statusOf(cheap)).toBe(L2PS_STATUS.FAILED)
        expect(history.find(h => h.hash === cheap.txHash)!.message).toContain("below the native transfer fee")
        // The reason names the fee, which only subnet members may see.
        expect(loud.join("\n")).not.toContain(`fee ${FEE}`)
        expect(loud.join("\n")).toContain(cheap.txHash.slice(0, 16))
    })

    it("keeps a transfer the planner defers queued", async () => {
        const ok = pay(ALICE, BOB.account, 10n, 5n)
        const tooMuch = pay(CAROL, BOB.account, 10n, 1n)
        queue(ok)
        queue(tooMuch)

        await new SettlementAggregator(deps(), LIMITS).cycle()

        expect(statusOf(ok)).toBe(L2PS_STATUS.BATCHED)
        expect(statusOf(tooMuch)).toBe(L2PS_STATUS.EXECUTED)
        expect(history.some(h => h.hash === tooMuch.txHash)).toBe(false)
    })

    it("leaves transfers queued when proving fails and backs off instead of retrying every cycle", async () => {
        const t = pay(ALICE, BOB.account, 10n, 5n)
        queue(t)
        proverFails = true
        const agg = new SettlementAggregator(deps(), LIMITS)

        await agg.cycle()
        await agg.cycle()
        expect(proveCalls).toBe(1)
        expect(statusOf(t)).toBe(L2PS_STATUS.EXECUTED)

        now += 5_000
        await agg.cycle()
        expect(proveCalls).toBe(2)
        // The second failure doubles the pause.
        now += 5_000
        await agg.cycle()
        expect(proveCalls).toBe(2)

        proverFails = false
        now += 5_000
        await agg.cycle()
        expect(proveCalls).toBe(3)
        expect(statusOf(t)).toBe(L2PS_STATUS.BATCHED)
    })

    it("confirms the transfers of a batch that landed and keeps its accounts locked until the tip passes it", async () => {
        const first = pay(ALICE, BOB.account, 10n, 5n)
        queue(first)
        const agg = new SettlementAggregator(deps(), LIMITS)
        await agg.cycle()

        const next = pay(ALICE, CAROL.account, 1n, 6n)
        queue(next)
        await agg.cycle()
        expect(statusOf(next)).toBe(L2PS_STATUS.EXECUTED)
        expect(proveCalls).toBe(1)

        statuses.set("l1_1", { state: "included", blockNumber: 101 })
        head = 101
        await agg.cycle()
        expect(statusOf(first)).toBe(L2PS_STATUS.CONFIRMED)
        expect(history.find(h => h.hash === first.txHash && h.status === "confirmed")!.l1).toBe("l1_1")
        // The tip may not show block 101 yet.
        expect(statusOf(next)).toBe(L2PS_STATUS.EXECUTED)

        head = 102
        tip.set(ALICE.account, { balance: 87n, nonce: 5n })
        await agg.cycle()
        expect(statusOf(next)).toBe(L2PS_STATUS.BATCHED)
        expect(agg.inFlightBatches().has("l1_1")).toBe(false)
    })

    it("re-plans and re-proves the transfers of a batch L1 included as failed", async () => {
        const t = pay(ALICE, BOB.account, 10n, 5n)
        queue(t)
        const agg = new SettlementAggregator(deps(), LIMITS)
        await agg.cycle()

        statuses.set("l1_1", { state: "failed", blockNumber: 101, code: "TX_FAILED" })
        head = 101
        await agg.cycle()

        expect(history.find(h => h.status === "pending")!.message).toContain("L1 batch failed")
        expect(proveCalls).toBe(2)
        expect(submitted.map(s => s.l1)).toEqual(["l1_1", "l1_2"])
        expect(statusOf(t)).toBe(L2PS_STATUS.BATCHED)
    })

    it("re-queues a batch this node dropped from its mempool once it is past the window, as one never seen", async () => {
        const t = pay(ALICE, BOB.account, 10n, 5n)
        queue(t)
        const agg = new SettlementAggregator(deps(), LIMITS)
        await agg.cycle()
        statuses.set("l1_1", { state: "dropped", reason: "reference_block_expired" })

        head = 106
        await agg.cycle()
        expect(submitted).toHaveLength(1)

        head = 107
        await agg.cycle()
        expect(submitted).toHaveLength(2)
        expect(statusOf(t)).toBe(L2PS_STATUS.BATCHED)
    })

    it("re-queues a batch the chain never saw once it is past the window", async () => {
        const t = pay(ALICE, BOB.account, 10n, 5n)
        queue(t)
        const agg = new SettlementAggregator(deps(), LIMITS)
        await agg.cycle()
        statuses.delete("l1_1")

        head = 106
        await agg.cycle()
        expect(submitted).toHaveLength(1)

        head = 107
        await agg.cycle()
        expect(submitted).toHaveLength(2)
    })

    it("plans a second batch in the same cycle only over accounts the first does not touch", async () => {
        const many = Array.from({ length: SETTLEMENT_TRANSFERS }, (_, i) => pay(ALICE, BOB.account, 1n, 5n + BigInt(i)))
        const overlap = pay(BOB, CAROL.account, 1n, 1n)
        tip.set(DAVE.account, { balance: 10n, nonce: 0n })
        const disjoint = pay(DAVE, "0x" + "ee".repeat(32), 1n, 1n)
        for (const t of [...many, overlap, disjoint]) queue(t)

        await new SettlementAggregator(deps(), { ...LIMITS, provers: 2 }).cycle()

        expect(submitted).toHaveLength(2)
        expect(submitted[0].rows).toEqual(many.map(t => t.txHash))
        expect(submitted[1].rows).toEqual([disjoint.txHash])
        expect(statusOf(overlap)).toBe(L2PS_STATUS.EXECUTED)
    })

    it("leaves the queue as it was when the mempool refuses the batch", async () => {
        const t = pay(ALICE, BOB.account, 10n, 5n)
        queue(t)
        submitRefuses = true

        await new SettlementAggregator(deps(), LIMITS).cycle()

        expect(statusOf(t)).toBe(L2PS_STATUS.EXECUTED)
        expect(history).toHaveLength(0)
    })

    it("after a restart follows batched rows through their history and re-queues the rest", async () => {
        const tracked = pay(ALICE, BOB.account, 10n, 5n)
        const orphan = pay(BOB, CAROL.account, 1n, 1n)
        queue(tracked, L2PS_STATUS.BATCHED)
        queue(orphan, L2PS_STATUS.BATCHED)
        historyBatch.set(tracked.txHash, "l1_before")
        statuses.set("l1_before", { state: "included", blockNumber: 99 })

        await new SettlementAggregator(deps(), LIMITS).cycle()

        expect(statusOf(tracked)).toBe(L2PS_STATUS.CONFIRMED)
        // The orphan went back to the queue and was batched again.
        expect(statusOf(orphan)).toBe(L2PS_STATUS.BATCHED)
        expect(submitted[0].rows).toEqual([orphan.txHash])
    })
    it("defers transfers it cannot place, so they never keep fresh ones out of the window", async () => {
        // Nonce gaps no batch can ever fill, older than the payable transfer.
        const stuck = Array.from({ length: 3 }, (_, i) => pay(BOB, CAROL.account, 1n, 5n + BigInt(i)))
        for (const t of stuck) queue(t)
        const fresh = pay(ALICE, CAROL.account, 1n, 5n)
        queue(fresh)
        const agg = new SettlementAggregator(deps(), { ...LIMITS, queueWindow: 3 })

        await agg.cycle()
        await agg.cycle()

        expect(stuck.map(statusOf)).toEqual(stuck.map(() => L2PS_STATUS.DEFERRED))
        expect(statusOf(fresh)).toBe(L2PS_STATUS.BATCHED)
        expect(submitted.map(s => s.rows)).toEqual([[fresh.txHash]])
    })

    it("settles a deferred transfer once it can be placed", async () => {
        const later = pay(BOB, CAROL.account, 1n, 2n)
        queue(later)
        const agg = new SettlementAggregator(deps(), LIMITS)
        await agg.cycle()
        expect(statusOf(later)).toBe(L2PS_STATUS.DEFERRED)

        tip.set(BOB.account, { balance: 50n, nonce: 1n })
        await agg.cycle()
        expect(statusOf(later)).toBe(L2PS_STATUS.BATCHED)
    })

    it("fails a deferred transfer once its time to live has passed since admission", async () => {
        const stuck = pay(BOB, CAROL.account, 1n, 9n)
        queue(stuck)
        const agg = new SettlementAggregator(deps(), LIMITS)
        await agg.cycle()

        head += LIMITS.deferredTtlBlocks
        await agg.cycle()
        expect(statusOf(stuck)).toBe(L2PS_STATUS.DEFERRED)

        head += 1
        await agg.cycle()
        expect(statusOf(stuck)).toBe(L2PS_STATUS.FAILED)
        expect(history.find(h => h.hash === stuck.txHash)).toMatchObject({ status: "failed" })
        expect(history.find(h => h.hash === stuck.txHash)!.message).toContain("not settled within 30 blocks")
    })
    describe("a transfer that breaks every batch it is in", () => {
        const sink = (b: string) => "0x" + b.repeat(32)
        let poison: DecryptedTransfer
        let innocents: DecryptedTransfer[]

        beforeEach(() => {
            tip.set(DAVE.account, { balance: 10n, nonce: 0n })
            poison = pay(ALICE, sink("e1"), 1n, 5n)
            innocents = [pay(BOB, sink("e2"), 1n, 1n), pay(DAVE, sink("e3"), 1n, 1n)]
            for (const t of [poison, ...innocents]) queue(t)
        })

        it("is isolated after two failed proofs, so the transfers batched with it settle, and is then dropped", async () => {
            poisoned.add(poison.txHash)
            const agg = new SettlementAggregator(deps(), { ...LIMITS, provers: 3 })

            await agg.cycle()
            now += 5_000
            await agg.cycle()
            expect(submitted).toHaveLength(0)

            // Proved alone from here on; the back-off still paces the subnet.
            now += 10_000
            await agg.cycle()
            now += 20_000
            await agg.cycle()

            expect(innocents.map(statusOf)).toEqual([L2PS_STATUS.BATCHED, L2PS_STATUS.BATCHED])
            expect(submitted.map(s => s.rows)).toEqual(innocents.map(t => [t.txHash]))
            expect(statusOf(poison)).toBe(L2PS_STATUS.FAILED)
            expect(history.find(h => h.hash === poison.txHash && h.status === "failed")!.message).toContain(
                "could not be proved",
            )
        })

        it("is isolated after its batch failed on L1 twice, and dropped once others land while it fails alone", async () => {
            const agg = new SettlementAggregator(deps(), { ...LIMITS, provers: 3 })
            const failLast = async () => {
                statuses.set(submitted[submitted.length - 1].l1, { state: "failed", blockNumber: head + 1, code: "TX_FAILED" })
                head += 1
                await agg.cycle()
            }
            await agg.cycle()
            await failLast()
            await failLast()
            // Three batches of one transfer each, the poison's first.
            expect(submitted.slice(2).map(s => s.rows)).toEqual([poison, ...innocents].map(t => [t.txHash]))

            statuses.set(submitted[2].l1, { state: "failed", blockNumber: head + 1, code: "TX_FAILED" })
            statuses.set(submitted[3].l1, { state: "included", blockNumber: head + 1 })
            statuses.set(submitted[4].l1, { state: "included", blockNumber: head + 1 })
            head += 1
            await agg.cycle()
            expect(statusOf(poison)).toBe(L2PS_STATUS.BATCHED)

            await failLast()
            expect(innocents.map(statusOf)).toEqual([L2PS_STATUS.CONFIRMED, L2PS_STATUS.CONFIRMED])
            expect(statusOf(poison)).toBe(L2PS_STATUS.FAILED)
            expect(history.find(h => h.hash === poison.txHash && h.status === "failed")!.message).toContain(
                "failed on L1, alone, 2 times",
            )
        })

        it("drops nothing while the prover fails every batch", async () => {
            proverFails = true
            const agg = new SettlementAggregator(deps(), LIMITS)
            for (let i = 0; i < 12; i++) {
                await agg.cycle()
                now += LIMITS.proverBackoffMaxMs
            }
            expect(proveCalls).toBeGreaterThan(6)
            expect([poison, ...innocents].map(statusOf)).toEqual([poison, ...innocents].map(() => L2PS_STATUS.EXECUTED))
        })
    })

    it("keeps settling other subnets while one subnet's proofs fail", async () => {
        const broken = pay(ALICE, "0x" + "e4".repeat(32), 1n, 5n)
        const fine = pay(BOB, CAROL.account, 1n, 1n)
        queue(broken, L2PS_STATUS.EXECUTED, innerTx(broken), "subnet_broken")
        queue(fine)
        poisoned.add(broken.txHash)
        const agg = new SettlementAggregator(deps(), { ...LIMITS, provers: 2 })

        await agg.cycle()

        expect(statusOf(fine)).toBe(L2PS_STATUS.BATCHED)
        expect(statusOf(broken)).toBe(L2PS_STATUS.EXECUTED)
    })
})

describe("parallel provers", () => {
    const sink = (b: string) => "0x" + b.repeat(32)
    const EVE = key(5)
    const settle = async (cond: () => boolean) => {
        for (let i = 0; i < 200 && !cond(); i++) await new Promise(r => setTimeout(r, 0))
        expect(cond()).toBe(true)
    }

    it("proves every batch of the cycle at once and submits them in plan order", async () => {
        tip.set(DAVE.account, { balance: 100n, nonce: 0n })
        tip.set(EVE.account, { balance: 100n, nonce: 0n })
        const full = (from: typeof ALICE, to: string, first: bigint) =>
            Array.from({ length: SETTLEMENT_TRANSFERS }, (_, i) => pay(from, to, 1n, first + BigInt(i)))
        const batches = [full(ALICE, BOB.account, 5n), full(DAVE, sink("d1"), 1n), [pay(EVE, sink("d2"), 1n, 1n)]]
        for (const t of batches.flat()) queue(t)
        const gates: (() => void)[] = []
        let active = 0
        let most = 0
        const d = deps()
        d.prove = async p => {
            active++
            most = Math.max(most, active)
            await new Promise<void>(resolve => gates.push(resolve))
            active--
            return { proof: { id: p.transfers[0].txHash }, publicSignals: [] }
        }
        const agg = new SettlementAggregator(d, { ...LIMITS, provers: 3 })

        const cycle = agg.cycle()
        await settle(() => gates.length === 3)
        expect(active).toBe(3)
        // The last proof finishes first, the first last.
        gates[2]()
        gates[1]()
        await settle(() => active === 1)
        expect(submitted).toHaveLength(0)
        gates[0]()
        expect(await cycle).toEqual({ submitted: 3, transfers: 2 * SETTLEMENT_TRANSFERS + 1 })

        expect(most).toBe(3)
        expect(submitted.map(s => s.rows)).toEqual(batches.map(b => b.map(t => t.txHash)))
    })

    it("submits each batch as soon as it and the batches before it are proved", async () => {
        tip.set(DAVE.account, { balance: 100n, nonce: 0n })
        const first = Array.from({ length: SETTLEMENT_TRANSFERS }, (_, i) => pay(ALICE, BOB.account, 1n, 5n + BigInt(i)))
        const second = pay(DAVE, sink("d3"), 1n, 1n)
        for (const t of [...first, second]) queue(t)
        const gates: (() => void)[] = []
        const d = deps()
        d.prove = async p => {
            await new Promise<void>(resolve => gates.push(resolve))
            return { proof: { id: p.transfers[0].txHash }, publicSignals: [] }
        }
        const agg = new SettlementAggregator(d, { ...LIMITS, provers: 2 })

        const cycle = agg.cycle()
        await settle(() => gates.length === 2)
        gates[0]()
        await settle(() => submitted.length === 1)
        // The first batch is out while the second is still proving.
        expect(submitted.map(s => s.rows)).toEqual([first.map(t => t.txHash)])
        gates[1]()
        await cycle
        expect(submitted).toHaveLength(2)
    })

    it("never plans two batches over one account in a cycle, across subnets too", async () => {
        const first = pay(ALICE, BOB.account, 1n, 5n)
        const second = pay(BOB, CAROL.account, 1n, 1n)
        queue(first, L2PS_STATUS.EXECUTED, innerTx(first), "subnet_a")
        queue(second, L2PS_STATUS.EXECUTED, innerTx(second), "subnet_b")
        const agg = new SettlementAggregator(deps(), { ...LIMITS, provers: 4 })

        await agg.cycle()
        expect(submitted.map(s => s.rows)).toEqual([[first.txHash]])
        expect(statusOf(second)).toBe(L2PS_STATUS.EXECUTED)

        statuses.set("l1_1", { state: "included", blockNumber: head + 1 })
        head += 2
        await agg.cycle()
        expect(statusOf(second)).toBe(L2PS_STATUS.BATCHED)
    })
})

describe("a batch the mempool refuses", () => {
    it("backs its subnet off like a failed proof and does not hold up other subnets", async () => {
        const refused = pay(ALICE, "0x" + "e5".repeat(32), 1n, 5n)
        const fine = pay(BOB, CAROL.account, 1n, 1n)
        queue(refused, L2PS_STATUS.EXECUTED, innerTx(refused), "subnet_a")
        queue(fine, L2PS_STATUS.EXECUTED, innerTx(fine), "subnet_b")
        refusedSubnets.add("subnet_a")
        const agg = new SettlementAggregator(deps(), { ...LIMITS, provers: 2 })

        await agg.cycle()
        expect(statusOf(fine)).toBe(L2PS_STATUS.BATCHED)
        expect(statusOf(refused)).toBe(L2PS_STATUS.EXECUTED)
        expect(proveCalls).toBe(2)

        await agg.cycle()
        expect(proveCalls).toBe(2)
        expect(agg.failuresOf(refused.txHash)).toEqual({ group: 1, alone: 0 })
        now += LIMITS.proverBackoffMs
        await agg.cycle()
        expect(proveCalls).toBe(3)
    })

    it("backs off without counting it against the transfers when the refusal is for now only", async () => {
        const ts = [pay(ALICE, "0x" + "e8".repeat(32), 1n, 5n), pay(BOB, "0x" + "e9".repeat(32), 1n, 1n)]
        for (const t of ts) queue(t)
        busySubnets.add(UID)
        const sizes: number[] = []
        const d = deps()
        const prove = d.prove
        d.prove = async p => {
            sizes.push(p.transfers.length)
            return prove(p)
        }
        const agg = new SettlementAggregator(d, LIMITS)

        for (let i = 0; i < 4; i++) {
            await agg.cycle()
            now += LIMITS.proverBackoffMaxMs
        }

        // Never isolated: every attempt still carries both transfers.
        expect(sizes).toEqual([2, 2, 2, 2])
        expect(ts.map(t => agg.failuresOf(t.txHash))).toEqual([undefined, undefined])
        busySubnets.clear()
        await agg.cycle()
        expect(ts.map(statusOf)).toEqual([L2PS_STATUS.BATCHED, L2PS_STATUS.BATCHED])
    })
})

describe("a submission that throws", () => {
    const sink = (b: string) => "0x" + b.repeat(32)

    it("fails only its own batch, and the other proofs of the cycle still go out", async () => {
        const broken = pay(ALICE, sink("f1"), 1n, 5n)
        const fine = pay(BOB, sink("f2"), 1n, 1n)
        queue(broken, L2PS_STATUS.EXECUTED, innerTx(broken), "subnet_a")
        queue(fine, L2PS_STATUS.EXECUTED, innerTx(fine), "subnet_b")
        const d = deps()
        const submit = d.submit
        d.submit = async (uid, record, batchRows, gate) => {
            if (uid === "subnet_a") throw new Error("database unavailable")
            return submit(uid, record, batchRows, gate)
        }
        const agg = new SettlementAggregator(d, { ...LIMITS, provers: 2 })

        expect(await agg.cycle()).toEqual({ submitted: 1, transfers: 1 })
        expect(statusOf(fine)).toBe(L2PS_STATUS.BATCHED)
        expect(statusOf(broken)).toBe(L2PS_STATUS.EXECUTED)
        expect(agg.failuresOf(broken.txHash)).toBeUndefined()

        // The subnet backs off.
        await agg.cycle()
        expect(proveCalls).toBe(2)
    })

    it("keeps a batch out of the mempool while its rows cannot be marked batched", async () => {
        const t = pay(ALICE, BOB.account, 1n, 5n)
        queue(t)
        const d = deps()
        const setRows = d.setRows
        let down = true
        d.setRows = async (hashes, status) => {
            if (down && status === L2PS_STATUS.BATCHED) throw new Error("database unavailable")
            return setRows(hashes, status)
        }
        const agg = new SettlementAggregator(d, LIMITS)

        expect(await agg.cycle()).toEqual({ submitted: 0, transfers: 0 })
        expect(submitted).toHaveLength(0)
        expect(statusOf(t)).toBe(L2PS_STATUS.EXECUTED)
        expect(history.at(-1)?.status).toBe("pending")
        // Says nothing about the transfer.
        expect(agg.failuresOf(t.txHash)).toBeUndefined()

        down = false
        now += LIMITS.proverBackoffMs
        expect(await agg.cycle()).toEqual({ submitted: 1, transfers: 1 })
        expect(statusOf(t)).toBe(L2PS_STATUS.BATCHED)
    })
})

describe("the batch link", () => {
    it("is written before the batch enters the mempool, history first", async () => {
        const t = pay(ALICE, BOB.account, 1n, 5n)
        queue(t)
        const d = deps()
        const order: string[] = []
        const history = d.history
        d.history = async (...args) => {
            order.push(`history:${args[1]}`)
            return history(...args)
        }
        const setRows = d.setRows
        d.setRows = async (hashes, status) => {
            order.push(`rows:${status}`)
            return setRows(hashes, status)
        }
        const submit = d.submit
        d.submit = async (uid, record, batchRows, gate) => {
            const sent = await submit(uid, record, batchRows, gate)
            order.push("insert")
            return sent
        }

        await new SettlementAggregator(d, LIMITS).cycle()

        expect(order).toEqual(["history:batched", `rows:${L2PS_STATUS.BATCHED}`, "insert"])
        expect(historyBatch.get(t.txHash)).toBe("l1_1")
    })

    it("lets a restart confirm a landed batch instead of failing its transfers on their spent nonces", async () => {
        const t = pay(ALICE, BOB.account, 1n, 5n)
        queue(t)
        await new SettlementAggregator(deps(), LIMITS).cycle()
        expect(submitted).toHaveLength(1)

        // The node restarts; the batch lands meanwhile.
        statuses.set("l1_1", { state: "included", blockNumber: head + 1 })
        tip.set(ALICE.account, { balance: 96n, nonce: 5n })
        head += 2
        await new SettlementAggregator(deps(), LIMITS).cycle()

        expect(statusOf(t)).toBe(L2PS_STATUS.CONFIRMED)
        expect(history.some(h => h.hash === t.txHash && h.status === "failed")).toBe(false)
        expect(submitted).toHaveLength(1)
    })

    it("is undone when the mempool refuses the batch after it was written", async () => {
        const t = pay(ALICE, BOB.account, 1n, 5n)
        queue(t)
        insertRefuses = true
        const agg = new SettlementAggregator(deps(), LIMITS)

        await agg.cycle()

        expect(statusOf(t)).toBe(L2PS_STATUS.EXECUTED)
        expect(history.at(-1)).toMatchObject({ hash: t.txHash, status: "pending" })
        expect(agg.inFlightBatches().size).toBe(0)
    })

    it("keeps a batch whose insert threw followed, not queued again", async () => {
        const t = pay(ALICE, BOB.account, 1n, 5n)
        queue(t)
        insertThrows = true
        const agg = new SettlementAggregator(deps(), LIMITS)

        await agg.cycle()

        expect(statusOf(t)).toBe(L2PS_STATUS.BATCHED)
        expect(agg.inFlightBatches().has("l1_1")).toBe(true)
        // Its accounts stay locked, so it is not proved again while it may land.
        await agg.cycle()
        expect(proveCalls).toBe(1)
    })
})

describe("close() during a submission", () => {
    it("keeps the batch out of the mempool and leaves its transfers queued and unblamed", async () => {
        const t = pay(ALICE, BOB.account, 1n, 5n)
        queue(t)
        let signed!: () => void
        signing = new Promise(resolve => {
            signed = resolve
        })
        const agg = new SettlementAggregator(deps(), LIMITS)

        const cycle = agg.cycle()
        await new Promise(resolve => setTimeout(resolve, 0))
        agg.close()
        signed()
        await cycle

        expect(submitted).toHaveLength(0)
        expect(statusOf(t)).toBe(L2PS_STATUS.EXECUTED)
        expect(history.filter(h => h.status === "batched")).toHaveLength(0)
        expect(agg.failuresOf(t.txHash)).toBeUndefined()
    })
})

describe("a row write that fails", () => {
    const sink = (b: string) => "0x" + b.repeat(32)

    it("keeps a landed batch in flight and confirms its rows once the write goes through", async () => {
        const t = pay(ALICE, BOB.account, 1n, 5n)
        const other = pay(DAVE, sink("d1"), 1n, 1n)
        tip.set(DAVE.account, { balance: 10n, nonce: 0n })
        queue(t)
        const d = deps()
        const setRows = d.setRows
        let down = false
        d.setRows = async (hashes, status) => {
            if (down && status === L2PS_STATUS.CONFIRMED) throw new Error("database unavailable")
            return setRows(hashes, status)
        }
        const agg = new SettlementAggregator(d, LIMITS)
        await agg.cycle()

        statuses.set("l1_1", { state: "included", blockNumber: head + 1 })
        head += 5
        down = true
        queue(other)
        // The failed write does not stop the cycle: other transfers settle.
        await agg.cycle()
        expect(statusOf(t)).toBe(L2PS_STATUS.BATCHED)
        expect(agg.inFlightBatches().has("l1_1")).toBe(true)
        expect(statusOf(other)).toBe(L2PS_STATUS.BATCHED)

        down = false
        await agg.cycle()
        expect(statusOf(t)).toBe(L2PS_STATUS.CONFIRMED)
        expect(agg.inFlightBatches().has("l1_1")).toBe(false)
    })

    it("keeps a failed batch in flight until its rows are queued again", async () => {
        const t = pay(ALICE, BOB.account, 1n, 5n)
        queue(t)
        const d = deps()
        const history = d.history
        let down = false
        d.history = async (hash, status, message, l1, block) => {
            if (down && status === "pending") throw new Error("database unavailable")
            return history(hash, status, message, l1, block)
        }
        const agg = new SettlementAggregator(d, LIMITS)
        await agg.cycle()

        statuses.set("l1_1", { state: "failed", code: "SOMETHING" })
        down = true
        await agg.cycle()
        expect(agg.inFlightBatches().has("l1_1")).toBe(true)
        // Its accounts stay locked, so it is not proved again on top of itself.
        expect(proveCalls).toBe(1)

        down = false
        await agg.cycle()
        expect(agg.inFlightBatches().has("l1_1")).toBe(false)
        expect(proveCalls).toBe(2)
    })

    it("stops only the subnet whose planning write fails", async () => {
        const stale = pay(ALICE, sink("a1"), 1n, 5n)
        const fine = pay(BOB, sink("b1"), 1n, 1n)
        // A spent nonce: planning drops the row, and the drop's write fails.
        tip.set(ALICE.account, { balance: 100n, nonce: 5n })
        queue(stale, L2PS_STATUS.EXECUTED, innerTx(stale), "subnet_a")
        queue(fine, L2PS_STATUS.EXECUTED, innerTx(fine), "subnet_b")
        const d = deps()
        const setRows = d.setRows
        d.setRows = async (hashes, status) => {
            if (status === L2PS_STATUS.FAILED) throw new Error("database unavailable")
            return setRows(hashes, status)
        }
        const agg = new SettlementAggregator(d, { ...LIMITS, provers: 2 })

        expect(await agg.cycle()).toEqual({ submitted: 1, transfers: 1 })
        expect(statusOf(fine)).toBe(L2PS_STATUS.BATCHED)
        expect(statusOf(stale)).toBe(L2PS_STATUS.EXECUTED)
    })
})

describe("a terminal write that fails", () => {
    const sink = (b: string) => "0x" + b.repeat(32)

    it("keeps a dropped transfer queued until its history is written, then drops it", async () => {
        const stale = pay(ALICE, sink("a2"), 1n, 4n)
        queue(stale)
        const d = deps()
        const history = d.history
        let down = true
        d.history = async (hash, status, message, l1, block) => {
            if (down && status === "failed") throw new Error("database unavailable")
            return history(hash, status, message, l1, block)
        }
        const agg = new SettlementAggregator(d, LIMITS)

        await agg.cycle()
        expect(statusOf(stale)).toBe(L2PS_STATUS.EXECUTED)

        down = false
        // Past the subnet's back-off.
        now += LIMITS.proverBackoffMaxMs
        await agg.cycle()
        expect(statusOf(stale)).toBe(L2PS_STATUS.FAILED)
    })

    it("never settles a transfer whose history reads failed, even when its row still reads queued after a restart", async () => {
        const t = pay(ALICE, BOB.account, 1n, 5n)
        queue(t)
        // The drop wrote the history, then the row write failed and the node restarted.
        history.push({ hash: t.txHash, status: "failed", message: "dropped" })
        const agg = new SettlementAggregator(deps(), LIMITS)

        await agg.cycle()

        expect(proveCalls).toBe(0)
        expect(statusOf(t)).toBe(L2PS_STATUS.FAILED)
    })

    it("keeps a landed batch's rows batched until their history reads confirmed", async () => {
        const t = pay(ALICE, BOB.account, 1n, 5n)
        queue(t)
        const d = deps()
        const history = d.history
        let down = false
        d.history = async (hash, status, message, l1, block) => {
            if (down && status === "confirmed") throw new Error("database unavailable")
            return history(hash, status, message, l1, block)
        }
        const agg = new SettlementAggregator(d, LIMITS)
        await agg.cycle()

        statuses.set("l1_1", { state: "included", blockNumber: head + 1 })
        head += 5
        down = true
        await agg.cycle()
        // Still batched, so recovery after a restart follows it again.
        expect(statusOf(t)).toBe(L2PS_STATUS.BATCHED)

        down = false
        await agg.cycle()
        expect(statusOf(t)).toBe(L2PS_STATUS.CONFIRMED)
    })

    it("frees the accounts a subnet claimed when its planning fails", async () => {
        const first = pay(ALICE, sink("a3"), 1n, 5n)
        // A nonce gap: it cannot be placed, and deferring it fails.
        const gap = pay(DAVE, sink("a4"), 1n, 3n)
        const other = pay(BOB, ALICE.account, 1n, 1n)
        tip.set(DAVE.account, { balance: 10n, nonce: 0n })
        queue(first, L2PS_STATUS.EXECUTED, innerTx(first), "subnet_a")
        queue(gap, L2PS_STATUS.EXECUTED, innerTx(gap), "subnet_a")
        queue(other, L2PS_STATUS.EXECUTED, innerTx(other), "subnet_b")
        const d = deps()
        const setRows = d.setRows
        d.setRows = async (hashes, status) => {
            if (status === L2PS_STATUS.DEFERRED) throw new Error("database unavailable")
            return setRows(hashes, status)
        }
        const agg = new SettlementAggregator(d, { ...LIMITS, provers: 2 })

        await agg.cycle()

        expect(statusOf(first)).toBe(L2PS_STATUS.EXECUTED)
        expect(statusOf(other)).toBe(L2PS_STATUS.BATCHED)
    })
})

describe("planning per cycle", () => {
    const sink = (b: string) => "0x" + b.repeat(32)

    it("plans no more batches than there are provers, so none waits on a stale tip", async () => {
        tip.set(DAVE.account, { balance: 100n, nonce: 0n })
        const full = Array.from({ length: SETTLEMENT_TRANSFERS }, (_, i) => pay(ALICE, BOB.account, 1n, 5n + BigInt(i)))
        const other = pay(DAVE, sink("a1"), 1n, 1n)
        for (const t of [...full, other]) queue(t)
        const agg = new SettlementAggregator(deps(), LIMITS)

        await agg.cycle()
        expect(proveCalls).toBe(1)
        expect(submitted.map(s => s.rows)).toEqual([full.map(t => t.txHash)])

        await agg.cycle()
        expect(submitted.map(s => s.rows)).toEqual([full.map(t => t.txHash), [other.txHash]])
    })

    it("does not count an L1 failure against the transfers when a signer's L2PS nonce moved under the batch", async () => {
        const ts = [pay(ALICE, sink("a2"), 1n, 5n), pay(BOB, sink("a3"), 1n, 1n)]
        for (const t of ts) queue(t)
        const agg = new SettlementAggregator(deps(), LIMITS)
        await agg.cycle()
        statuses.set(submitted[0].l1, { state: "failed", blockNumber: head + 1, code: "TX_EXECUTE_FAILED" })
        // Another member's batch spent Bob's L2PS nonce 1 in the same block.
        tip.set(BOB.account, { ...tip.get(BOB.account)!, nonce: 1n })
        head += 1
        await agg.cycle()

        expect(ts.map(t => agg.failuresOf(t.txHash))).toEqual([undefined, undefined])
        // Bob's transfer can never settle now; Alice's goes out again alone.
        expect(statusOf(ts[1])).toBe(L2PS_STATUS.FAILED)
        expect(submitted.map(s => s.rows)).toEqual([ts.map(t => t.txHash), [ts[0].txHash]])
    })

    it("counts an L1 failure against the transfers when balances moved but still cover the batch", async () => {
        // The proof binds no balance, so an L1 payment to or from a touched
        // account that leaves it covering its net change explains nothing.
        const ts = [pay(ALICE, sink("a2"), 1n, 5n), pay(BOB, sink("a3"), 1n, 1n)]
        for (const t of ts) queue(t)
        const agg = new SettlementAggregator(deps(), LIMITS)
        await agg.cycle()
        statuses.set(submitted[0].l1, { state: "failed", blockNumber: head + 1, code: "TX_EXECUTE_FAILED" })
        const alice = tip.get(ALICE.account)!
        tip.set(ALICE.account, { ...alice, balance: alice.balance - 10n })
        head += 1
        await agg.cycle()

        expect(ts.map(t => agg.failuresOf(t.txHash))).toEqual([
            { group: 1, alone: 0 },
            { group: 1, alone: 0 },
        ])
    })

    it("drops the transfers of a signer that drained its balance while the batch proved, and settles the rest", async () => {
        const drained = [pay(ALICE, sink("a2"), 10n, 5n), pay(ALICE, sink("a3"), 10n, 6n)]
        const other = pay(BOB, sink("a4"), 1n, 1n)
        for (const t of [...drained, other]) queue(t)
        const agg = new SettlementAggregator(deps(), LIMITS)
        await agg.cycle()
        expect(submitted[0].rows).toEqual([...drained, other].map(t => t.txHash))
        statuses.set(submitted[0].l1, { state: "failed", blockNumber: head + 1, code: "TX_EXECUTE_FAILED" })
        // Alice spent all but 5 on L1: her net debit of 2 * (10 + FEE) is no longer covered.
        tip.set(ALICE.account, { ...tip.get(ALICE.account)!, balance: 5n })
        head += 1
        await agg.cycle()

        for (const t of drained) {
            expect(statusOf(t)).toBe(L2PS_STATUS.FAILED)
            expect(history.filter(h => h.hash === t.txHash).at(-1)!.message).toContain("no longer covers")
        }
        expect([...drained, other].map(t => agg.failuresOf(t.txHash))).toEqual([undefined, undefined, undefined])
        expect(submitted.map(s => s.rows)).toEqual([[...drained, other].map(t => t.txHash), [other.txHash]])
    })

    it("keeps the transfers a drained signer can still pay", async () => {
        const kept = pay(ALICE, sink("a2"), 1n, 5n)
        const lost = pay(ALICE, sink("a3"), 50n, 6n)
        for (const t of [kept, lost]) queue(t)
        const agg = new SettlementAggregator(deps(), LIMITS)
        await agg.cycle()
        statuses.set(submitted[0].l1, { state: "failed", blockNumber: head + 1, code: "TX_EXECUTE_FAILED" })
        tip.set(ALICE.account, { ...tip.get(ALICE.account)!, balance: 1n + FEE })
        head += 1
        await agg.cycle()

        expect(statusOf(lost)).toBe(L2PS_STATUS.FAILED)
        expect(submitted.map(s => s.rows)).toEqual([[kept, lost].map(t => t.txHash), [kept.txHash]])
    })

    it("moves the first subnet each cycle, so a shared account is not always claimed by the same subnet", async () => {
        const a1 = pay(ALICE, BOB.account, 1n, 5n)
        const b1 = pay(BOB, CAROL.account, 1n, 1n)
        queue(a1, L2PS_STATUS.EXECUTED, innerTx(a1), "subnet_a")
        queue(b1, L2PS_STATUS.EXECUTED, innerTx(b1), "subnet_b")
        const agg = new SettlementAggregator(deps(), { ...LIMITS, provers: 4 })

        await agg.cycle()
        expect(submitted.map(s => s.rows)).toEqual([[a1.txHash]])

        // subnet_a has another transfer over Bob by the time the first lands.
        const a2 = pay(ALICE, BOB.account, 1n, 6n)
        queue(a2, L2PS_STATUS.EXECUTED, innerTx(a2), "subnet_a")
        statuses.set("l1_1", { state: "included", blockNumber: head + 1 })
        head += 2
        tip.set(ALICE.account, { balance: 96n, nonce: 5n })
        tip.set(BOB.account, { balance: 51n, nonce: 0n })
        await agg.cycle()

        expect(statusOf(b1)).toBe(L2PS_STATUS.BATCHED)
        expect(statusOf(a2)).toBe(L2PS_STATUS.EXECUTED)
    })
})

describe("closing the loop", () => {
    it("submits nothing and counts nothing against the transfers once closed mid-proof", async () => {
        tip.set(DAVE.account, { balance: 100n, nonce: 0n })
        const ts = [pay(ALICE, BOB.account, 1n, 5n), pay(DAVE, "0x" + "c1".repeat(32), 1n, 1n)]
        const full = Array.from({ length: SETTLEMENT_TRANSFERS - 1 }, (_, i) => pay(ALICE, BOB.account, 1n, 6n + BigInt(i)))
        for (const t of [ts[0], ...full, ts[1]]) queue(t)
        const gates: ((error?: Error) => void)[] = []
        const d = deps()
        d.prove = async () => {
            proveCalls++
            await new Promise<void>((resolve, reject) => gates.push(e => (e ? reject(e) : resolve())))
            return { proof: { id: "late" }, publicSignals: [] }
        }
        const agg = new SettlementAggregator(d, { ...LIMITS, provers: 2 })

        const cycle = agg.cycle()
        for (let i = 0; i < 200 && gates.length < 2; i++) await new Promise(r => setTimeout(r, 0))
        expect(gates).toHaveLength(2)
        agg.close()
        // One proof finishes, the pool kills the other.
        gates[0]()
        gates[1](new Error("settlement prover pool terminated"))
        await cycle

        expect(submitted).toHaveLength(0)
        expect([ts[0], ts[1]].map(t => agg.failuresOf(t.txHash))).toEqual([undefined, undefined])
        expect(loud.join("\n")).not.toContain("next settlement attempt")
        await agg.cycle()
        expect(proveCalls).toBe(2)
    })
})

describe("an L1 failure that says nothing about the transfers", () => {
    it("does not count a batch that expired past its reference block against its transfers", async () => {
        const ts = [pay(ALICE, "0x" + "e6".repeat(32), 1n, 5n), pay(BOB, "0x" + "e7".repeat(32), 1n, 1n)]
        for (const t of ts) queue(t)
        const agg = new SettlementAggregator(deps(), LIMITS)
        for (let i = 0; i < 3; i++) {
            await agg.cycle()
            statuses.set(submitted[submitted.length - 1].l1, {
                state: "failed",
                blockNumber: head + 1,
                code: "TX_EXPIRED_REFERENCE_BLOCK_OUT_OF_RANGE",
            })
            head += 1
        }
        await agg.cycle()
        // Still batched together: none of them was isolated.
        expect(submitted.map(s => s.rows.length)).toEqual([2, 2, 2, 2])
    })
})

describe("recovery after a restart", () => {
    it("follows every batched row, beyond one queue window", async () => {
        const ts = Array.from({ length: 5 }, (_, i) => pay(ALICE, BOB.account, 1n, 5n + BigInt(i)))
        for (const t of ts) {
            queue(t, L2PS_STATUS.BATCHED)
            historyBatch.set(t.txHash, "l1_before")
        }
        statuses.set("l1_before", { state: "included", blockNumber: 99 })

        await new SettlementAggregator(deps(), { ...LIMITS, queueWindow: 2 }).cycle()

        expect(ts.map(statusOf)).toEqual(ts.map(() => L2PS_STATUS.CONFIRMED))
    })

    it("tries again next cycle when the read fails, instead of taking the rows as none", async () => {
        const t = pay(ALICE, BOB.account, 1n, 5n)
        queue(t, L2PS_STATUS.BATCHED)
        historyBatch.set(t.txHash, "l1_before")
        statuses.set("l1_before", { state: "included", blockNumber: 99 })
        const d = deps()
        const read = d.rows
        let down = true
        d.rows = async (...args) => {
            if (down) throw new Error("database unavailable")
            return read(...args)
        }
        const agg = new SettlementAggregator(d, LIMITS)

        await expect(agg.cycle()).rejects.toThrow("database unavailable")
        down = false
        await agg.cycle()
        expect(statusOf(t)).toBe(L2PS_STATUS.CONFIRMED)
    })
})

describe("SettlementAggregator with L2PS messages in the queue", () => {
    let seq = 0
    /** An L2PS message row as the messaging service queues it: no amount, no edits. */
    function message(overrides: Record<string, unknown> = {}): string {
        const hash = `im_${++seq}`
        rows.set(hash, {
            hash,
            original_hash: `orig_${hash}`,
            l2ps_uid: UID,
            encrypted_tx: {
                hash: `orig_${hash}`,
                content: {
                    type: "instantMessaging",
                    from: DAVE.account,
                    to: "ab".repeat(32),
                    amount: 0,
                    data: ["instantMessaging", { senderId: "cd".repeat(32), messageId: hash }],
                    gcr_edits: [],
                    nonce: 1_800_000_000_000 + seq,
                    ...overrides,
                },
            },
            status: L2PS_STATUS.EXECUTED,
            block_number: head,
        })
        return hash
    }
    const finalOf = (hash: string) => history.filter(h => h.hash === hash).at(-1)

    it("settles the send, carries the message in the same batch, and never fails it", async () => {
        const send = pay(ALICE, BOB.account, 10n, 5n)
        queue(send)
        const im = message()
        const agg = new SettlementAggregator(deps(), LIMITS)

        expect(await agg.cycle()).toEqual({ submitted: 1, transfers: 1 })
        expect(submitted).toHaveLength(1)
        expect(submitted[0].rows).toEqual([send.txHash, im])
        expect(submitted[0].record.transfers).toHaveLength(1)
        expect(rows.get(im)!.status).toBe(L2PS_STATUS.BATCHED)

        statuses.set("l1_1", { state: "included", blockNumber: 101 })
        head = 101
        await agg.cycle()

        expect(statusOf(send)).toBe(L2PS_STATUS.CONFIRMED)
        expect(rows.get(im)!.status).toBe(L2PS_STATUS.CONFIRMED)
        expect(finalOf(im)).toMatchObject({ status: "confirmed", l1: "l1_1" })
        expect(history.some(h => h.hash === im && h.status === "failed")).toBe(false)
    })

    it("closes a message no batch carries this cycle without failing it", async () => {
        const im = message()

        await new SettlementAggregator(deps(), LIMITS).cycle()

        expect(proveCalls).toBe(0)
        expect(submitted).toHaveLength(0)
        expect(rows.get(im)!.status).toBe(L2PS_STATUS.CONFIRMED)
        expect(finalOf(im)).toMatchObject({ status: "confirmed" })
    })

    it("closes a lone message on a quiet subnet even below the batch minimum", async () => {
        const send = pay(ALICE, BOB.account, 10n, 5n)
        queue(send)
        const im = message()

        await new SettlementAggregator(deps(), { ...LIMITS, minBatchSize: 3 }).cycle()

        expect(submitted).toHaveLength(0)
        expect(statusOf(send)).toBe(L2PS_STATUS.EXECUTED)
        expect(rows.get(im)!.status).toBe(L2PS_STATUS.CONFIRMED)
    })

    it("carries messages only in the slots a batch leaves free", async () => {
        for (let n = 0; n < SETTLEMENT_TRANSFERS - 1; n++) queue(pay(ALICE, BOB.account, 1n, 5n + BigInt(n)))
        const carried = message()
        const closed = message()

        await new SettlementAggregator(deps(), LIMITS).cycle()

        expect(submitted[0].rows).toHaveLength(SETTLEMENT_TRANSFERS)
        expect(submitted[0].rows.at(-1)).toBe(carried)
        expect(rows.get(carried)!.status).toBe(L2PS_STATUS.BATCHED)
        expect(rows.get(closed)!.status).toBe(L2PS_STATUS.CONFIRMED)
    })

    it("still drops an instantMessaging row that carries an amount or edits", async () => {
        const paid = message({ amount: 5 })
        const edited = message({ gcr_edits: [{ type: "balance" }] })

        await new SettlementAggregator(deps(), LIMITS).cycle()

        expect(rows.get(paid)!.status).toBe(L2PS_STATUS.FAILED)
        expect(rows.get(edited)!.status).toBe(L2PS_STATUS.FAILED)
    })
})

describe("the per-account subnet cap", () => {
    const sink = (b: string) => "0x" + b.repeat(32)
    const forks = getSharedState.forkConfig as any
    let saved: { height: number | null; tip: number }
    const full = (extra: Record<string, number> = {}) => ({
        ...Object.fromEntries(Array.from({ length: L2PS_SUBNETS_PER_ACCOUNT }, (_, i) => [`other_${i}`, 1])),
        ...extra,
    })

    beforeEach(() => {
        saved = { height: forks.l2psSubnetCap.activationHeight, tip: getSharedState.lastBlockNumber }
        forks.l2psSubnetCap.activationHeight = 0
        getSharedState.lastBlockNumber = 100
    })
    afterEach(() => {
        forks.l2psSubnetCap.activationHeight = saved.height
        getSharedState.lastBlockNumber = saved.tip
    })

    it("drops a capped signer's transfer before planning, so it does not fail the batch of the others", async () => {
        const capped = pay(ALICE, BOB.account, 10n, 5n)
        const other = pay(BOB, CAROL.account, 1n, 1n)
        tip.set(ALICE.account, { balance: 100n, nonce: 4n, l2psNonces: full() })
        for (const t of [capped, other]) queue(t)

        await new SettlementAggregator(deps(), LIMITS).cycle()

        expect(statusOf(capped)).toBe(L2PS_STATUS.FAILED)
        expect(history.find(h => h.hash === capped.txHash)!.message).toContain(`(${L2PS_SUBNETS_PER_ACCOUNT})`)
        expect(submitted.map(s => s.rows)).toEqual([[other.txHash]])
    })

    it("keeps a signer at the cap settling in a subnet it already holds", async () => {
        const t = pay(ALICE, BOB.account, 10n, 5n)
        tip.set(ALICE.account, { balance: 100n, nonce: 4n, l2psNonces: full({ [UID]: 4 }) })
        queue(t)

        await new SettlementAggregator(deps(), LIMITS).cycle()

        expect(submitted.map(s => s.rows)).toEqual([[t.txHash]])
    })

    it("plans as before while the fork is dormant", async () => {
        forks.l2psSubnetCap.activationHeight = null
        const t = pay(ALICE, BOB.account, 10n, 5n)
        tip.set(ALICE.account, { balance: 100n, nonce: 4n, l2psNonces: full() })
        queue(t)

        await new SettlementAggregator(deps(), LIMITS).cycle()

        expect(submitted.map(s => s.rows)).toEqual([[t.txHash]])
    })

    it("drops the transfers of a signer capped while its batch was in flight, with the cap as the reason, and settles the rest", async () => {
        const capped = pay(ALICE, sink("c2"), 10n, 5n)
        const other = pay(BOB, sink("c3"), 1n, 1n)
        for (const t of [capped, other]) queue(t)
        const agg = new SettlementAggregator(deps(), LIMITS)
        await agg.cycle()
        expect(submitted[0].rows).toEqual([capped, other].map(t => t.txHash))
        statuses.set(submitted[0].l1, { state: "failed", blockNumber: head + 1, code: "TX_EXECUTE_FAILED" })
        tip.set(ALICE.account, { ...tip.get(ALICE.account)!, l2psNonces: full() })
        head += 1
        await agg.cycle()

        expect(statusOf(capped)).toBe(L2PS_STATUS.FAILED)
        expect(history.filter(h => h.hash === capped.txHash).at(-1)!.message).toContain(`(${L2PS_SUBNETS_PER_ACCOUNT})`)
        expect([capped, other].map(t => agg.failuresOf(t.txHash))).toEqual([undefined, undefined])
        expect(submitted.map(s => s.rows)).toEqual([[capped, other].map(t => t.txHash), [other.txHash]])
    })
})

