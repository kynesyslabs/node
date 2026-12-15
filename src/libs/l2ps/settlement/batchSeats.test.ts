/**
 * Under `l2psBatchSeats` a block seats only settlement batches that can
 * settle: copies of one record take one seat between them, and a batch whose
 * transfers the tip already settled fails out of the pool instead of taking a
 * seat. Before it, copies filled the per-block cap ahead of other batches.
 */

import { beforeEach, describe, expect, it, jest, mock } from "bun:test"

mock.module("src/utilities/logger", () => ({
    __esModule: true,
    default: { debug: jest.fn(), info: jest.fn(), warning: jest.fn(), error: jest.fn(), only: jest.fn(), custom: jest.fn() },
}))

let tipNonces: Record<string, number> = {}
let tipBalances: Record<string, bigint> = {}
let tipSubnets: Record<string, Record<string, number>> = {}
const realTipState = await import("./tipState")
mock.module("./tipState", () => ({
    ...realTipState,
    readTipAccounts: async (accounts: Iterable<string>) =>
        new Map([...accounts].map(k => [k, { balance: tipBalances[k] ?? 0n, nonce: BigInt(tipNonces[k] ?? 0), l2psNonces: tipSubnets[k] ?? {} }])),
}))
const realGcr = await import("src/libs/blockchain/gcr/gcr")
mock.module("src/libs/blockchain/gcr/gcr", () => ({
    ...realGcr,
    __esModule: true,
    default: { ...(realGcr as any).default, getAccountNonces: jest.fn(async () => ({})) },
}))

const { getSharedState } = await import("src/utilities/sharedState")
const { cloneDefaultForkConfig } = await import("@/forks/forkConfig")
const { batchTx, key, recordOf, signedTransfer } = await import("./__fixtures__/settlementKit")
const { unseatableBatches } = await import("./batchSeats")
const { MAX_SETTLEMENT_BATCHES_PER_BLOCK, settlementBatchesOverShare } = await import("./blockCap")
const { L2PS_SUBNETS_PER_ACCOUNT } = await import("./l2psNonce")
const { judgeBlockTransactions } = await import("@/libs/consensus/v2/routines/blockTransactions")
const { orderDeterministically } = await import("@/libs/consensus/v2/routines/deterministicOrder")
const { senderRank } = await import("@/libs/consensus/v2/routines/blockCaps")

const OS = 1_000_000_000n
const ALICE = key(1)
const BOB = key(2)
const pay = (from: typeof ALICE, nonce: bigint) =>
    signedTransfer({ from, to: key(9).account, amount: 1n * OS, fee: 1n * OS, nonce })
const record = (...transfers: ReturnType<typeof pay>[]) => recordOf(transfers)
const submitters = Array.from({ length: 30 }, (_, i) => key(100 + i).account)

function seatsAt(height: number | null) {
    getSharedState.forkConfig = cloneDefaultForkConfig()
    getSharedState.forkConfig.l2psSettlement.activationHeight = 0
    ;(getSharedState.forkConfig as any).l2psBatchSeats = { activationHeight: height }
    getSharedState.lastBlockNumber = 100
}

/** The transfer signers hold enough to cover their batches; producers hold nothing unless a test funds them. */
const funded = (): Record<string, bigint> => Object.fromEntries([1, 2, 3, 4, 5].map(i => [key(i).account, 1_000n * OS]))

beforeEach(() => {
    tipNonces = {}
    tipBalances = funded()
    tipSubnets = {}
    seatsAt(0)
})

describe("unseatableBatches", () => {
    const fixedTip = (nonces: Record<string, number>) => async (signers: string[]) =>
        new Map(signers.map(s => [s, BigInt(nonces[s] ?? 0)]))

    it("seats consecutive transfers and leaves out a batch with a nonce gap", async () => {
        const first = batchTx(record(pay(ALICE, 1n)), { from: submitters[0] })
        const gap = batchTx(record(pay(BOB, 2n)), { from: submitters[1] })
        const next = batchTx(record(pay(ALICE, 2n)), { from: submitters[2] })
        const { settled, repeated } = await unseatableBatches([first, gap, next] as any, fixedTip({}))
        expect(settled.size).toBe(0)
        expect([...repeated]).toEqual([gap.hash])
    })

    it("keeps an earlier-sorting consecutive batch pending", async () => {
        const later = batchTx(record(pay(ALICE, 2n)), { from: submitters[0] })
        const first = batchTx(record(pay(ALICE, 1n)), { from: submitters[1] })
        const { settled, repeated } = await unseatableBatches([later, first] as any, fixedTip({}))
        expect(settled.size).toBe(0)
        expect([...repeated]).toEqual([later.hash])
    })

    it("seats only the batches whose producer fees the tip covers", async () => {
        for (const name of ["gasFeeSeparation", "feeBinding", "uniformTxFee"]) {
            ;(getSharedState.forkConfig as any)[name].activationHeight = 0
        }
        getSharedState.feeDistribution = {
            burnAddress: "0x" + "00".repeat(32),
            treasuryAddress: "0x" + "f7".repeat(32),
            networkFee: { burnPct: 50, treasuryPct: 50 },
            additionalFee: { burnPct: 50, treasuryPct: 50 },
            specialOps: { burnPct: 50, rpcPct: 25, treasuryPct: 25 },
        }
        tipBalances[submitters[0]] = 5n * OS
        const first = batchTx(record(pay(ALICE, 1n)), { from: submitters[0] })
        const second = batchTx(record(pay(BOB, 1n)), { from: submitters[0] })
        first.content.transaction_fee = second.content.transaction_fee = {
            network_fee: 3n * OS, rpc_fee: 0, additional_fee: 0, rpc_address: null,
        } as never
        const { settled, repeated } = await unseatableBatches([first, second] as any, fixedTip({}))
        expect(settled.size).toBe(0)
        expect([...repeated]).toEqual([second.hash])
    })

    it("leaves malformed shipped fees unseated without throwing", async () => {
        for (const name of ["gasFeeSeparation", "feeBinding", "uniformTxFee"]) {
            ;(getSharedState.forkConfig as any)[name].activationHeight = 0
        }
        getSharedState.feeDistribution = {
            burnAddress: "0x" + "00".repeat(32),
            treasuryAddress: "0x" + "f7".repeat(32),
            networkFee: { burnPct: 50, treasuryPct: 50 },
            additionalFee: { burnPct: 50, treasuryPct: 50 },
            specialOps: { burnPct: 50, rpcPct: 25, treasuryPct: 25 },
        }
        tipBalances[submitters[0]] = 5n * OS
        for (const amount of [NaN, "abc"]) {
            const batch = batchTx(record(pay(ALICE, 1n)), { from: submitters[0] })
            batch.content.transaction_fee = { network_fee: amount, rpc_fee: 0, additional_fee: 0, rpc_address: null } as never
            const result = await unseatableBatches([batch] as any, fixedTip({}))
            expect(result.repeated.has(batch.hash)).toBe(true)
        }
    })

    it("seats the first copy of a record and leaves out the rest", async () => {
        const r = record(pay(ALICE, 1n))
        const copies = orderDeterministically(submitters.slice(0, 3).map(from => batchTx(r, { from })) as any)

        const { settled, repeated } = await unseatableBatches(copies as any, fixedTip({}))

        expect(settled.size).toBe(0)
        expect([...repeated]).toEqual(copies.slice(1).map((tx: any) => tx.hash))
    })

    it("leaves out a batch that shares any transfer with an earlier one", async () => {
        const first = batchTx(record(pay(ALICE, 1n)), { from: submitters[0] })
        const overlapping = batchTx(record(pay(ALICE, 1n), pay(BOB, 1n)), { from: submitters[1] })
        const other = batchTx(record(pay(BOB, 1n)), { from: submitters[2] })
        const ordered = [first, overlapping, other]

        const { repeated } = await unseatableBatches(ordered as any, fixedTip({}))

        expect([...repeated]).toEqual([overlapping.hash])
    })

    it("fails a batch whose transfers the tip settled, by any of its transfers", async () => {
        const done = batchTx(record(pay(ALICE, 5n)), { from: submitters[0] })
        const partly = batchTx(record(pay(BOB, 1n), pay(ALICE, 4n)), { from: submitters[1] })
        const next = batchTx(record(pay(ALICE, 6n)), { from: submitters[2] })

        const { settled, repeated } = await unseatableBatches(
            [done, partly, next] as any,
            fixedTip({ [ALICE.account]: 5 }),
        )

        expect([...settled.keys()].sort()).toEqual([done.hash, partly.hash].sort())
        expect(repeated.size).toBe(0)
    })

    it("leaves a batch that does not parse to apply", async () => {
        const broken = batchTx({ version: 999 }, { from: submitters[0] })
        const { settled, repeated } = await unseatableBatches([broken] as any, fixedTip({}))
        expect(settled.size + repeated.size).toBe(0)
    })

    it("leaves out a batch its signers cannot cover, judged over the batches seated before it", async () => {
        // Each payment debits its signer 2 OS: 1 OS sent, 1 OS fee.
        tipBalances[ALICE.account] = 3n * OS
        const first = batchTx(record(pay(ALICE, 1n)), { from: submitters[0] })
        const second = batchTx(record(pay(ALICE, 2n)), { from: submitters[1] })
        const unfunded = batchTx(record(pay(key(7), 1n)), { from: submitters[2] })

        const { settled, repeated } = await unseatableBatches([first, second, unfunded] as any, fixedTip({}))

        expect(settled.size).toBe(0)
        expect([...repeated].sort()).toEqual([second.hash, unfunded.hash].sort())
    })

    it("leaves out a batch that would take a signer past the subnet limit", async () => {
        ;(getSharedState.forkConfig as any).l2psSubnetCap = { activationHeight: 0 }
        tipSubnets[ALICE.account] = Object.fromEntries(
            Array.from({ length: L2PS_SUBNETS_PER_ACCOUNT }, (_, i) => [`other-${i}`, 1]),
        )
        const capped = batchTx(record(pay(ALICE, 1n)), { from: submitters[0] })
        const free = batchTx(record(pay(BOB, 1n)), { from: submitters[1] })

        const { repeated } = await unseatableBatches([capped, free] as any, fixedTip({}))

        expect([...repeated]).toEqual([capped.hash])
    })
})

describe("settlementBatchesOverShare", () => {
    const batchOf = (from: string, i: number) => ({ hash: `${from}-${i}`, content: { type: "l2psBatch", from } })

    it("gives each producer an even share of the seats before the rest go in order", () => {
        const flood = Array.from({ length: 25 }, (_, i) => batchOf("0xaa", i))
        const honest = [batchOf("0xcc", 0), batchOf("0xcc", 1)]

        const over = settlementBatchesOverShare([...flood, ...honest])

        expect([...over]).toEqual(flood.slice(MAX_SETTLEMENT_BATCHES_PER_BLOCK - honest.length).map(tx => tx.hash))
    })

    it("fills every seat from one producer when no other is waiting", () => {
        const only = Array.from({ length: 25 }, (_, i) => batchOf("0xaa", i))
        expect([...settlementBatchesOverShare(only)]).toEqual(only.slice(MAX_SETTLEMENT_BATCHES_PER_BLOCK).map(tx => tx.hash))
    })
})

describe("block judgement under l2psBatchSeats", () => {
    const cap = (maxTxs: number) => ({ capped: true, osDenominationActive: true,
        caps: { maxTxs, maxContentBytes: Number.MAX_SAFE_INTEGER } })
    const producers = submitters.slice(0, 3).sort()
    const rank = (height: number, index: number) => senderRank(height, producers[index])
    const atHeight = (predicate: (height: number) => boolean) =>
        Array.from({ length: 100 }, (_, i) => i + 101).find(predicate)!
    const sequential = (...nonces: bigint[]) => nonces.map((nonce, i) =>
        batchTx(record(pay(ALICE, nonce)), { from: producers[i] }))

    it("drops a successor selected alone in the final slot, so its fee cannot be charged", async () => {
        const height = atHeight(h => rank(h, 1) < rank(h, 0))
        const [first, second] = sequential(1n, 2n)
        const judged = await judgeBlockTransactions([first, second], height, cap(1))
        expect(judged.txs).toEqual([])
        expect(judged.failedTxs).toEqual([])
    })

    it("drops nonce 3 when the cap keeps only nonces 1 and 3", async () => {
        const height = atHeight(h => rank(h, 1) > rank(h, 0) && rank(h, 1) > rank(h, 2))
        const [first, second, third] = sequential(1n, 2n, 3n)
        const judged = await judgeBlockTransactions([first, second, third], height, cap(2))
        expect(judged.txs.map(tx => tx.hash)).toEqual([first.hash])
        expect(judged.failedTxs).toEqual([])
    })

    it("keeps both consecutive batches when both fit", async () => {
        const [first, second] = sequential(1n, 2n)
        const judged = await judgeBlockTransactions([first, second], 101, cap(2))
        expect(judged.txs.map(tx => tx.hash)).toEqual([first.hash, second.hash])
    })

    const pool = () => {
        const copied = record(pay(ALICE, 1n))
        const copies = submitters.slice(0, MAX_SETTLEMENT_BATCHES_PER_BLOCK + 5).map(from => batchTx(copied, { from }))
        const honest = batchTx(record(pay(BOB, 1n)), { from: submitters[29] })
        return { copies, honest, merged: [...copies, honest] as any[] }
    }

    it("gives one seat to copies of a record, so another producer's batch is seated", async () => {
        const { copies, honest, merged } = pool()

        const judged = await judgeBlockTransactions(merged, 101, { capped: false, osDenominationActive: true })

        const taken = judged.txs.map(tx => tx.hash)
        expect(taken).toContain(honest.hash)
        expect(taken.filter(h => copies.some(c => c.hash === h))).toHaveLength(1)
        // Copies are left pooled, not failed: one of them settles first
        expect(judged.failedTxs).toHaveLength(0)
    })

    it("fails copies of a settled record out of the pool", async () => {
        const { copies, honest, merged } = pool()
        tipNonces = { [ALICE.account]: 1 }

        const judged = await judgeBlockTransactions(merged, 101, { capped: false, osDenominationActive: true })

        expect(judged.txs.map(tx => tx.hash)).toEqual([honest.hash])
        expect(judged.failedTxs.map(f => f.txhash).sort()).toEqual(copies.map(c => c.hash).sort())
    })

    it("leaves the batches it cannot seat out before the block's share is chosen", async () => {
        const { copies, honest, merged } = pool()
        const caps = { maxTxs: 2, maxContentBytes: Number.MAX_SAFE_INTEGER }

        const judged = await judgeBlockTransactions(merged, 101, { capped: true, osDenominationActive: true, caps })

        // Both slots go to batches that can settle: one copy and the other producer's batch
        const taken = judged.txs.map(tx => tx.hash)
        expect(taken).toHaveLength(2)
        expect(taken).toContain(honest.hash)
        expect(taken.filter(h => copies.some(c => c.hash === h))).toHaveLength(1)
    })

    it("seats a fresh copy when copies ahead of it in the order have expired", async () => {
        const copied = record(pay(ALICE, 1n))
        const all = submitters.slice(0, 6).map(from => batchTx(copied, { from }))
        const fresh = orderDeterministically(all as any[]).at(-1) as any
        // Every copy the order puts first signed a reference block long gone
        for (const tx of all) if (tx !== fresh) (tx.content as any).reference_block = 1

        const judged = await judgeBlockTransactions(all as any[], 101, { capped: false, osDenominationActive: true })

        expect(judged.txs.map(tx => tx.hash)).toEqual([fresh.hash])
    })

    it("seats as before while the fork is dormant", async () => {
        seatsAt(null)
        const { honest, merged } = pool()
        tipNonces = { [ALICE.account]: 1 }

        const judged = await judgeBlockTransactions(merged, 101, { capped: false, osDenominationActive: true })

        expect(judged.txs).toHaveLength(MAX_SETTLEMENT_BATCHES_PER_BLOCK)
        expect(judged.failedTxs).toHaveLength(0)
        void honest
    })
})
