/**
 * A d402 payment moves balance like a send and is gasless, so before
 * `txShapeBinding` it paid nothing: free transfers, and a pool held full at
 * no running cost. Under the fork it is charged the network fee it ships in
 * `transaction_fee`, as a native send is: confirm checks the shipped fee and
 * the balance, pool admission and apply bind the fee, and the block debits
 * amount plus fee.
 *
 * Payments are signed by the real SDK signer, which stamps the network fee
 * on every type, and sent through a JSON round trip. The chain, the GCR
 * reads, pool admission and the validity signature are replaced.
 */

import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test"

const tip = 100
const held = new Map<string, bigint>()
const quiet = Object.fromEntries(
    ["debug", "info", "warning", "warn", "error", "only", "custom"].map(level => [level, () => {}]),
)
mock.module("src/utilities/logger", () => ({ __esModule: true, default: quiet }))
mock.module("src/libs/blockchain/chain", () => ({
    __esModule: true,
    default: {
        getLastBlockNumber: async () => tip,
        getExistingTransactionHashes: async () => new Set<string>(),
    },
}))
mock.module("src/libs/blockchain/gcr/gcr", () => ({
    __esModule: true,
    default: {
        getAccountNonce: async () => 7,
        getAccountBalance: async (account: string) => held.get(account) ?? 0n,
    },
}))

import type { Transaction } from "@kynesyslabs/demosdk/types"
import { getSharedState } from "@/utilities/sharedState"
import type { GCREntityCaches } from "@/libs/blockchain/gcr/handleGCR"
import { OS, PEER, SENDER, chainIs, demos, handMade, onTheWire } from "./editBinding.fixtures"

const { applyGasFeeSeparation } = await import("@/libs/blockchain/routines/applyGasFeeSeparation")
const { default: handleGCR, withDerivedFeeEdits } = await import("@/libs/blockchain/gcr/handleGCR")
const { feeBindingRefusal } = await import("./feeBinding")
const { verifyGcrEditsMatch } = await import("./verifyGcrEdits")

const AMOUNT = 5n * OS
const FEE = 1n * OS
const TREASURY = "0x" + "f7".repeat(32)
const BURN = "0x" + "00".repeat(32)
const SHEET = {
    burnAddress: BURN,
    treasuryAddress: TREASURY,
    networkFee: { burnPct: 50, treasuryPct: 50 },
    additionalFee: { burnPct: 25, treasuryPct: 75 },
    specialOps: { burnPct: 25, rpcPct: 50, treasuryPct: 25 },
}

/** The mainnet fee forks, with txShapeBinding at `shapeAt` (null: dormant). */
function forks(shapeAt: number | null) {
    chainIs(true, 0)
    const config = getSharedState.forkConfig as any
    for (const name of ["nonceIntegrity", "gasFeeSeparation", "feeBinding", "feePayerBinding"]) {
        config[name] = { ...config[name], activationHeight: 0 }
    }
    config.txShapeBinding = { activationHeight: shapeAt }
    getSharedState.lastBlockNumber = tip
}

const payment = async (): Promise<Transaction> =>
    onTheWire(await handMade("d402_payment", { to: PEER, amount: String(AMOUNT), memo: "resourceId:r1" }, PEER))

let caches: GCREntityCaches
function freshCaches(senderBalance: bigint): GCREntityCaches {
    const row = (pubkey: string, balance: bigint, nonce = 0) => [pubkey, { pubkey, balance, nonce } as any] as const
    return {
        accounts: new Map([row(SENDER, senderBalance, 7), row(PEER, 0n), row(TREASURY, 0n), row(BURN, 0n)]),
        storagePrograms: new Map(),
        tlsNotaries: new Map(),
        atomicWorks: new Map(),
        resourceSlots: new Map(),
    }
}
const balanceOf = (key: string) => BigInt((caches.accounts.get(key) as any).balance)
const block = (txs: Transaction[]) =>
    handleGCR.applyTransactions(txs, false, { height: tip + 1, timestampSec: 1_800_000_000 })

/** The accounts the applied copy of `tx` debits, with what each pays. */
function debits(tx: Transaction): Map<string, bigint> {
    const out = new Map<string, bigint>()
    for (const edit of withDerivedFeeEdits(tx).content.gcr_edits as any[]) {
        if (edit.type !== "balance" || edit.operation !== "remove") continue
        out.set(edit.account, (out.get(edit.account) ?? 0n) + BigInt(edit.amount))
    }
    return out
}

const original = {
    prepareEntities: handleGCR.prepareEntities,
    saveGCREditChanges: handleGCR.saveGCREditChanges,
    bulkUpdateAssignedTxs: handleGCR.bulkUpdateAssignedTxs,
}
const saved = {
    forkConfig: getSharedState.forkConfig,
    feeDistribution: getSharedState.feeDistribution,
    networkFee: getSharedState.networkFee,
    rpcFee: getSharedState.rpcFee,
    additionalFee: getSharedState.additionalFee,
    lastBlockNumber: getSharedState.lastBlockNumber,
}
const savedParams = demos._getNetworkParametersCached

beforeEach(() => {
    getSharedState.networkFee = 1
    getSharedState.rpcFee = 0
    getSharedState.additionalFee = 0
    getSharedState.feeDistribution = structuredClone(SHEET)
    demos._getNetworkParametersCached = async () => ({ networkFee: 1, rpcFee: 0 })
    ;(handleGCR as any).prepareEntities = async () => caches
    ;(handleGCR as any).saveGCREditChanges = async () => {}
    ;(handleGCR as any).bulkUpdateAssignedTxs = async () => {}
})

afterEach(() => {
    held.clear()
    Object.assign(getSharedState, saved)
    Object.assign(handleGCR, original)
    demos._getNetworkParametersCached = savedParams
})

describe("a d402 payment signed by the SDK", () => {
    it("ships the network fee and no fee edit", async () => {
        forks(0)
        const tx = await payment()
        expect(BigInt(tx.content.transaction_fee.network_fee as string)).toBe(FEE)
        const removes = (tx.content.gcr_edits as any[]).filter(e => e.type === "balance" && e.operation === "remove")
        expect(removes.map(e => [e.account, String(e.amount)])).toEqual([[SENDER, String(AMOUNT)]])
    })
})

describe("before txShapeBinding", () => {
    it("the block moves the amount and charges nothing", async () => {
        forks(null)
        const tx = await payment()
        expect(debits(tx)).toEqual(new Map([[SENDER, AMOUNT]]))

        caches = freshCaches(100n * OS)
        const out = await block([tx])
        expect(out.successfulTxs).toEqual([tx.hash])
        expect(balanceOf(SENDER)).toBe(100n * OS - AMOUNT)
        expect(balanceOf(PEER)).toBe(AMOUNT)
        expect(balanceOf(BURN) + balanceOf(TREASURY)).toBe(0n)
    })
})

describe("under txShapeBinding", () => {
    it("the block debits amount plus fee and routes the fee", async () => {
        forks(0)
        const tx = await payment()
        expect(debits(tx)).toEqual(new Map([[SENDER, AMOUNT + FEE]]))

        caches = freshCaches(100n * OS)
        const out = await block([tx])
        expect(out.failedTxs).toEqual([])
        expect(out.successfulTxs).toEqual([tx.hash])
        expect(balanceOf(SENDER)).toBe(100n * OS - AMOUNT - FEE)
        expect(balanceOf(PEER)).toBe(AMOUNT)
        expect(balanceOf(BURN) + balanceOf(TREASURY)).toBe(FEE)
    })

    it("the edit check expects the fee edits on the applied copy", async () => {
        forks(0)
        const tx = await payment()
        expect(await verifyGcrEditsMatch(withDerivedFeeEdits(tx), { expectFeeEdits: true })).toMatchObject({
            match: true,
        })
        // The signed edits alone lack the fee the block charges.
        expect(await verifyGcrEditsMatch(tx, { expectFeeEdits: true })).toMatchObject({ match: false })
    })

    it("confirm admits it with the network fee and refuses a sender that cannot pay it", async () => {
        forks(0)
        const tx = await payment()
        held.set(SENDER, 100n * OS)
        expect(await applyGasFeeSeparation(tx)).toEqual({ ok: true })
        held.set(SENDER, FEE - 1n)
        expect((await applyGasFeeSeparation(tx)).ok).toBe(false)
    })

    it("confirm refuses a sender that holds the fee but not the amount with it", async () => {
        forks(0)
        const tx = await payment()
        held.set(SENDER, AMOUNT + FEE)
        expect(await applyGasFeeSeparation(tx)).toEqual({ ok: true })
        held.set(SENDER, AMOUNT + FEE - 1n)
        const refused = await applyGasFeeSeparation(tx)
        expect(refused.ok).toBe(false)
        expect((refused as { message: string }).message).toContain(`< amount ${AMOUNT} + fee ${FEE}`)
    })

    it("pool admission and apply refuse a payment that ships no fee", async () => {
        forks(0)
        demos._getNetworkParametersCached = async () => ({ networkFee: 0, rpcFee: 0 })
        const tx = await payment()
        expect(await feeBindingRefusal(tx, true)).toContain("transaction_fee.network_fee mismatch")

        forks(null)
        expect(await feeBindingRefusal(tx, true)).toBeNull()
    })
})
