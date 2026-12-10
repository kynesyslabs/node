/**
 * Fee-payer balance enforcement on merge intake (`Mempool.receive`) and
 * gossip intake (`Mempool.ingestGossiped`), gated by `mempoolBalanceCheck`.
 */

import { afterAll, afterEach, beforeEach, describe, expect, it, mock } from "bun:test"
import { getSharedState } from "@/utilities/sharedState"
import { installPoolStorageMocks, installPoolValidationMocks } from "./mempool.fixtures"

const inserted = installPoolStorageMocks()
const balances = new Map<string, bigint>()
const balanceReads: string[] = []
const logged: string[] = []
let balanceReadError: Error | null = null

mock.module("src/utilities/logger", () => ({
    __esModule: true,
    default: {
        debug: () => {},
        info: () => {},
        warning: () => {},
        warn: () => {},
        error: (m: unknown) => logged.push(String(m)),
        only: () => {},
        custom: () => {},
    },
}))

mock.module("src/libs/blockchain/gcr/gcr", () => ({
    __esModule: true,
    default: {
        getAccountBalance: async (address: string) => {
            balanceReads.push(address)
            if (balanceReadError) return 0n
            return balances.get(address.toLowerCase()) ?? 0n
        },
        getAccountBalanceOrThrow: async (address: string) => {
            balanceReads.push(address)
            if (balanceReadError) throw balanceReadError
            return balances.get(address.toLowerCase()) ?? 0n
        },
        getAccountNonce: async () => 7,
    },
}))

installPoolValidationMocks()

const realParameters = await import("src/libs/blockchain/routines/loadNetworkParameters")
mock.module("src/libs/blockchain/routines/loadNetworkParameters", () => ({
    ...realParameters,
    ensureNetworkParametersCurrent: async () => {},
}))

import { StorageProgram } from "@kynesyslabs/demosdk/storage"
import { DemosTransactions } from "@kynesyslabs/demosdk/websdk"
import { Identities } from "@kynesyslabs/demosdk/abstraction"
import type { Transaction, ValidityData } from "@kynesyslabs/demosdk/types"
import { StateReadError } from "@/libs/blockchain/gcr/stateReadError"
import HandleGCR, { type GCREntityCaches } from "./gcr/handleGCR"
import Mempool from "./mempool"
import { OS, PEER, SENDER, chainIs, demos, onTheWire, viaConfirm } from "./validation/editBinding.fixtures"

const BURN = "0x" + "00".repeat(32)
const TREASURY = "0x" + "f7".repeat(32)
const FEE_DISTRIBUTION = {
    burnAddress: BURN,
    treasuryAddress: TREASURY,
    networkFee: { burnPct: 50, treasuryPct: 50 },
    additionalFee: { burnPct: 25, treasuryPct: 75 },
    specialOps: { burnPct: 25, rpcPct: 50, treasuryPct: 25 },
}

const saved = {
    forkConfig: getSharedState.forkConfig,
    lastBlockNumber: getSharedState.lastBlockNumber,
    feeDistribution: getSharedState.feeDistribution,
    networkFee: getSharedState.networkFee,
    rpcFee: getSharedState.rpcFee,
    additionalFee: getSharedState.additionalFee,
}
const savedGcr = {
    prepareEntities: HandleGCR.prepareEntities,
    saveGCREditChanges: HandleGCR.saveGCREditChanges,
    bulkUpdateAssignedTxs: HandleGCR.bulkUpdateAssignedTxs,
}
const savedParams = demos._getNetworkParametersCached

const identities = new Identities()

function configureForks(tip: number, balanceCheckAt: number | null, osPostFork = true) {
    chainIs(osPostFork, 0)
    getSharedState.lastBlockNumber = tip
    getSharedState.forkConfig.feePayerBinding.activationHeight = 0
    ;(getSharedState.forkConfig as unknown as Record<string, { activationHeight: number | null }>).mempoolBalanceCheck = {
        activationHeight: balanceCheckAt,
    }
}

function configureNativeFeeForks(
    tip: number,
    balanceCheckAt: number | null,
    opts: { osPostFork?: boolean; networkFee?: number; rpcFee?: number; additionalFee?: number } = {},
) {
    const osPostFork = opts.osPostFork ?? true
    const networkFee = opts.networkFee ?? 1
    const rpcFee = opts.rpcFee ?? 1
    const additionalFee = opts.additionalFee ?? 0
    configureForks(tip, balanceCheckAt, osPostFork)
    getSharedState.forkConfig.gasFeeSeparation.activationHeight = 0
    getSharedState.forkConfig.feeBinding.activationHeight = 0
    getSharedState.feeDistribution = structuredClone(FEE_DISTRIBUTION)
    getSharedState.networkFee = networkFee
    getSharedState.rpcFee = rpcFee
    getSharedState.additionalFee = additionalFee
    demos._getNetworkParametersCached = async () => ({
        networkFee,
        rpcFee,
        additionalFee,
    })
}

async function buildZeroAmountNativeTx(): Promise<Transaction> {
    const tx = DemosTransactions.empty()
    tx.content.type = "native" as never
    tx.content.to = PEER
    tx.content.amount = 0 as never
    tx.content.nonce = 8
    tx.content.timestamp = Date.now()
    tx.content.data = ["native", { nativeOperation: "noop", args: [] }] as never
    return onTheWire(await demos.sign(tx)) as Transaction
}

async function appliedSenderDebit(tx: Transaction, initialBalance: bigint): Promise<bigint> {
    const account = (pubkey: string, balance: bigint) =>
        [pubkey, { pubkey, balance, nonce: 7 } as any] as const
    const caches: GCREntityCaches = {
        accounts: new Map([
            account(SENDER, initialBalance),
            account(PEER, 0n),
            account(BURN, 0n),
            account(TREASURY, 0n),
        ]),
        storagePrograms: new Map(),
        tlsNotaries: new Map(),
        atomicWorks: new Map(),
        resourceSlots: new Map(),
    }
    ;(HandleGCR as any).prepareEntities = async () => caches
    ;(HandleGCR as any).saveGCREditChanges = async () => {}
    ;(HandleGCR as any).bulkUpdateAssignedTxs = async () => {}
    const out = await HandleGCR.applyTransactions([structuredClone(tx)], false)
    expect(out.failedTxs).toEqual([])
    return initialBalance - ((caches.accounts.get(SENDER) as any).balance as bigint)
}

async function buildStorageTx(): Promise<Transaction> {
    const tx = DemosTransactions.empty()
    tx.content.type = "storage" as never
    tx.content.to = SENDER
    tx.content.nonce = 8
    tx.content.timestamp = Date.now()
    tx.content.data = ["storage", { key: "k", value: "v" }] as never
    return onTheWire(await demos.sign(tx)) as Transaction
}

async function buildStorageProgramTx(): Promise<Transaction> {
    const payload = StorageProgram.createStorageProgram(
        SENDER,
        "pool-balance-test",
        { a: 1 },
        "json",
        undefined,
        { nonce: 1 },
    )
    return onTheWire(await demos.storagePrograms.sign(payload)) as Transaction
}

async function buildIdentityTx(): Promise<Transaction> {
    return onTheWire(
        await viaConfirm(() =>
            identities.removeWeb2Identity(demos, { context: "github", username: "someone" } as never),
        ),
    ) as Transaction
}

const mergeRow = (tx: Transaction) =>
    ({ ...tx, reference_block: 100, blockNumber: 100, status: "pending" }) as unknown as Transaction

const gossipValidity = (tx: Transaction): ValidityData =>
    ({ data: { valid: true, transaction: tx, reference_block: 100 } }) as unknown as ValidityData

/** Rows the pool already holds, as the payer-debit query returns them. */
const pooled: Transaction[] = []

beforeEach(() => {
    pooled.length = 0
    inserted.length = 0
    logged.length = 0
    balances.clear()
    balanceReads.length = 0
    balanceReadError = null
    configureForks(100, 100)
    ;(Mempool as any).repo = {
        find: async () => [],
        query: async () => pooled.map(tx => ({ hash: tx.hash, content: tx.content })),
    }
    ;(Mempool as any).addTransactionWithLock = async () => ({ confirmationBlock: 101 })
})

afterEach(() => {
    Object.assign(getSharedState, saved)
    Object.assign(HandleGCR, savedGcr)
    demos._getNetworkParametersCached = savedParams
})

afterAll(() => mock.restore())

describe("Mempool.receive fee-payer balance check", () => {
    it("refuses storage and storageProgram when fee payer holds 3 OS and reads balance once", async () => {
        balances.set(SENDER.toLowerCase(), 3n)
        const st = await buildStorageTx()
        const sp = await buildStorageProgramTx()

        await Mempool.receive([mergeRow(st), mergeRow(sp)], false)

        expect(inserted).toHaveLength(0)
        expect(balanceReads).toEqual([SENDER.toLowerCase()])
    })

    it("admits storage at 1 DEM and storageProgram at 2 DEM", async () => {
        const st = await buildStorageTx()
        const sp = await buildStorageProgramTx()

        balances.set(SENDER.toLowerCase(), OS)
        await Mempool.receive([mergeRow(st), mergeRow(sp)], false)
        expect(inserted.map(r => r.hash)).toEqual([st.hash])

        inserted.length = 0
        balanceReads.length = 0
        balances.set(SENDER.toLowerCase(), 2n * OS)
        await Mempool.receive([mergeRow(sp)], false)
        expect(inserted.map(r => r.hash)).toEqual([sp.hash])
        expect(balanceReads).toEqual([SENDER.toLowerCase()])
    })

    it("activates from tip H and does not refuse at tip H - 1", async () => {
        balances.set(SENDER.toLowerCase(), 3n)
        const st = await buildStorageTx()

        configureForks(99, 100)
        await Mempool.receive([mergeRow(st)], false)
        expect(inserted.map(r => r.hash)).toEqual([st.hash])
        expect(balanceReads).toHaveLength(0)

        inserted.length = 0
        configureForks(100, 100)
        await Mempool.receive([mergeRow(st)], false)
        expect(inserted).toHaveLength(0)
        expect(balanceReads).toEqual([SENDER.toLowerCase()])
    })

    it("admits on releasedTxSet and lockedCandidate rebuilds while plain merge refuses", async () => {
        balances.set(SENDER.toLowerCase(), 3n)
        const st = await buildStorageTx()

        await Mempool.receive([mergeRow(st)], false, { rebuild: true, listChecks: { started: 0 } })
        expect(inserted.map(r => r.hash)).toEqual([st.hash])
        expect(balanceReads).toHaveLength(0)

        inserted.length = 0
        await Mempool.receive([mergeRow(st)], false, { rebuild: true, lockedCandidate: true })
        expect(inserted.map(r => r.hash)).toEqual([st.hash])
        expect(balanceReads).toHaveLength(0)

        inserted.length = 0
        await Mempool.receive([mergeRow(st)], false)
        expect(inserted).toHaveLength(0)
        expect(balanceReads).toEqual([SENDER.toLowerCase()])
    })

    it("fails the merge and keeps the pool unchanged on a balance read error", async () => {
        const st = await buildStorageTx()
        const id = await buildIdentityTx()
        balanceReadError = new Error("db connection lost")

        await expect(Mempool.receive([mergeRow(id), mergeRow(st)], false)).rejects.toBeInstanceOf(
            StateReadError,
        )
        expect(inserted).toHaveLength(0)
    })

    it("ignores the retired flat gas edit on native transactions at merge when legacy gas is retired", async () => {
        configureForks(100, 100)
        getSharedState.forkConfig.gasFeeSeparation.activationHeight = 0
        getSharedState.forkConfig.feeBinding.activationHeight = 0
        getSharedState.networkFee = 0
        getSharedState.rpcFee = 0
        getSharedState.additionalFee = 0
        demos._getNetworkParametersCached = async () => ({
            networkFee: 0,
            rpcFee: 0,
            additionalFee: 0,
        })

        const amount = 3n * OS
        const tx = onTheWire(await DemosTransactions.pay(PEER, amount, demos)) as Transaction

        balances.set(SENDER.toLowerCase(), amount)
        await Mempool.receive([mergeRow(tx)], false)
        expect(inserted.map(r => r.hash)).toEqual([tx.hash])

        inserted.length = 0
        balances.set(SENDER.toLowerCase(), amount - 1n)
        await Mempool.receive([mergeRow(tx)], false)
        expect(inserted).toHaveLength(0)
    })

    it("admits transactions without balance-remove edits without reading balance", async () => {
        const id = await buildIdentityTx()
        await Mempool.receive([mergeRow(id)], false)
        expect(inserted.map(r => r.hash)).toEqual([id.hash])
        expect(balanceReads).toHaveLength(0)
    })
})

describe("a fee payer with several pending transactions", () => {
    async function storageAt(nonce: number): Promise<Transaction> {
        const tx = DemosTransactions.empty()
        tx.content.type = "storage" as never
        tx.content.to = SENDER
        tx.content.nonce = nonce
        tx.content.timestamp = Date.now()
        tx.content.data = ["storage", { key: `k${nonce}`, value: "v" }] as never
        return onTheWire(await demos.sign(tx)) as Transaction
    }

    it("funds each transaction of a merge batch from what the earlier ones leave", async () => {
        const [a, b] = [await storageAt(8), await storageAt(9)]

        balances.set(SENDER.toLowerCase(), OS)
        await Mempool.receive([mergeRow(a), mergeRow(b)], false)
        expect(inserted.map(r => r.hash)).toEqual([a.hash])

        inserted.length = 0
        balances.set(SENDER.toLowerCase(), 2n * OS)
        await Mempool.receive([mergeRow(a), mergeRow(b)], false)
        expect(inserted.map(r => r.hash)).toEqual([a.hash, b.hash])
    })

    it("counts what the payer's pooled transactions debit at merge and gossip", async () => {
        const [a, b] = [await storageAt(8), await storageAt(9)]
        pooled.push(a)

        balances.set(SENDER.toLowerCase(), OS)
        await Mempool.receive([mergeRow(b)], false)
        expect(inserted).toHaveLength(0)
        expect((await Mempool.ingestGossiped(gossipValidity(b))).accepted).toBe(false)

        balances.set(SENDER.toLowerCase(), 2n * OS)
        await Mempool.receive([mergeRow(b)], false)
        expect(inserted.map(r => r.hash)).toEqual([b.hash])
        expect((await Mempool.ingestGossiped(gossipValidity(b))).accepted).toBe(true)
    })

    it("does not count a pooled copy of the transaction being judged", async () => {
        const a = await storageAt(8)
        pooled.push(a)
        balances.set(SENDER.toLowerCase(), OS)
        expect((await Mempool.ingestGossiped(gossipValidity(a))).accepted).toBe(true)
    })
})

describe("Mempool.ingestGossiped fee-payer balance check", () => {
    it("refuses storage and storageProgram when fee payer holds 3 OS and reads balance once per tx", async () => {
        balances.set(SENDER.toLowerCase(), 3n)
        const st = await buildStorageTx()
        const sp = await buildStorageProgramTx()

        const outSt = await Mempool.ingestGossiped(gossipValidity(st))
        expect(outSt.accepted).toBe(false)
        expect(balanceReads).toEqual([SENDER.toLowerCase()])

        balanceReads.length = 0
        const outSp = await Mempool.ingestGossiped(gossipValidity(sp))
        expect(outSp.accepted).toBe(false)
        expect(balanceReads).toEqual([SENDER.toLowerCase()])
    })

    it("admits storage at 1 DEM and storageProgram at 2 DEM", async () => {
        const st = await buildStorageTx()
        const sp = await buildStorageProgramTx()

        balances.set(SENDER.toLowerCase(), OS)
        expect((await Mempool.ingestGossiped(gossipValidity(st))).accepted).toBe(true)
        expect((await Mempool.ingestGossiped(gossipValidity(sp))).accepted).toBe(false)

        balances.set(SENDER.toLowerCase(), 2n * OS)
        expect((await Mempool.ingestGossiped(gossipValidity(sp))).accepted).toBe(true)
    })

    it("activates from tip H and does not refuse at tip H - 1", async () => {
        balances.set(SENDER.toLowerCase(), 3n)
        const st = await buildStorageTx()

        configureForks(99, 100)
        expect((await Mempool.ingestGossiped(gossipValidity(st))).accepted).toBe(true)
        expect(balanceReads).toHaveLength(0)

        configureForks(100, 100)
        expect((await Mempool.ingestGossiped(gossipValidity(st))).accepted).toBe(false)
        expect(balanceReads).toEqual([SENDER.toLowerCase()])
    })

    it("returns a balance-read failure reason on gossip instead of reporting a zero balance", async () => {
        const st = await buildStorageTx()
        balanceReadError = new Error("db connection lost")

        const out = await Mempool.ingestGossiped(gossipValidity(st))
        expect(out.accepted).toBe(false)
        expect(out.reason).toBe("failed to read fee payer balance")
        expect(logged.join("\n")).toContain("db connection lost")
    })

    it("ignores the retired flat gas edit on native transactions at gossip when legacy gas is retired", async () => {
        configureForks(100, 100)
        getSharedState.forkConfig.gasFeeSeparation.activationHeight = 0
        getSharedState.forkConfig.feeBinding.activationHeight = 0
        getSharedState.networkFee = 0
        getSharedState.rpcFee = 0
        getSharedState.additionalFee = 0
        demos._getNetworkParametersCached = async () => ({
            networkFee: 0,
            rpcFee: 0,
            additionalFee: 0,
        })

        const amount = 3n * OS
        const tx = onTheWire(await DemosTransactions.pay(PEER, amount, demos)) as Transaction

        balances.set(SENDER.toLowerCase(), amount)
        expect((await Mempool.ingestGossiped(gossipValidity(tx))).accepted).toBe(true)

        balances.set(SENDER.toLowerCase(), amount - 1n)
        expect((await Mempool.ingestGossiped(gossipValidity(tx))).accepted).toBe(false)
    })
})

describe("native transaction apply-time fee in merge and gossip balance checks", () => {
    it("refuses a native send of the payer's whole balance plus a nonzero fee at merge and gossip, and admits with enough balance", async () => {
        configureNativeFeeForks(100, 100, { networkFee: 1, rpcFee: 1, additionalFee: 0 })
        const amount = 5n * OS
        const fee = 2n * OS
        const tx = onTheWire(await DemosTransactions.pay(PEER, amount, demos)) as Transaction

        // Payer holds only the send amount (whole balance), not the fee.
        balances.set(SENDER.toLowerCase(), amount)
        await Mempool.receive([mergeRow(tx)], false)
        expect(inserted).toHaveLength(0)
        expect((await Mempool.ingestGossiped(gossipValidity(tx))).accepted).toBe(false)

        // One OS short of amount + fee is still refused.
        balances.set(SENDER.toLowerCase(), amount + fee - 1n)
        await Mempool.receive([mergeRow(tx)], false)
        expect(inserted).toHaveLength(0)
        expect((await Mempool.ingestGossiped(gossipValidity(tx))).accepted).toBe(false)

        // Exact amount + fee is accepted on both paths.
        balances.set(SENDER.toLowerCase(), amount + fee)
        await Mempool.receive([mergeRow(tx)], false)
        expect(inserted.map(r => r.hash)).toEqual([tx.hash])
        expect((await Mempool.ingestGossiped(gossipValidity(tx))).accepted).toBe(true)
    })

    it("refuses a zero-amount native transaction when the payer cannot cover the fee, and admits when it can", async () => {
        configureNativeFeeForks(100, 100, { networkFee: 1, rpcFee: 1, additionalFee: 0 })
        const fee = 2n * OS
        const tx = await buildZeroAmountNativeTx()

        // No signed balance-remove remains after retiring flat gas; only the fee is debited.
        balances.set(SENDER.toLowerCase(), 0n)
        await Mempool.receive([mergeRow(tx)], false)
        expect(inserted).toHaveLength(0)
        expect((await Mempool.ingestGossiped(gossipValidity(tx))).accepted).toBe(false)

        balances.set(SENDER.toLowerCase(), fee - 1n)
        await Mempool.receive([mergeRow(tx)], false)
        expect(inserted).toHaveLength(0)
        expect((await Mempool.ingestGossiped(gossipValidity(tx))).accepted).toBe(false)

        balances.set(SENDER.toLowerCase(), fee)
        await Mempool.receive([mergeRow(tx)], false)
        expect(inserted.map(r => r.hash)).toEqual([tx.hash])
        expect((await Mempool.ingestGossiped(gossipValidity(tx))).accepted).toBe(true)
    })

    it("matches the balance change HandleGCR.applyTransactions makes with osDenomination on", async () => {
        configureNativeFeeForks(100, 100, {
            osPostFork: true,
            networkFee: 1,
            rpcFee: 2,
            additionalFee: 0,
        })
        const amount = 5n * OS
        const tx = onTheWire(await DemosTransactions.pay(PEER, amount, demos)) as Transaction

        const appliedDebit = await appliedSenderDebit(tx, 100n * OS)
        expect(appliedDebit).toBe(8n * OS)

        // Refused one OS below the applied debit, accepted at exactly the applied debit.
        balances.set(SENDER.toLowerCase(), appliedDebit - 1n)
        await Mempool.receive([mergeRow(tx)], false)
        expect(inserted).toHaveLength(0)
        expect((await Mempool.ingestGossiped(gossipValidity(tx))).accepted).toBe(false)

        balances.set(SENDER.toLowerCase(), appliedDebit)
        await Mempool.receive([mergeRow(tx)], false)
        expect(inserted.map(r => r.hash)).toEqual([tx.hash])
        expect((await Mempool.ingestGossiped(gossipValidity(tx))).accepted).toBe(true)
    })

    it("counts the uniform fee of a non-native transaction as apply charges it", async () => {
        configureNativeFeeForks(100, 100, { osPostFork: true, networkFee: 1, rpcFee: 1, additionalFee: 0 })
        getSharedState.forkConfig.uniformTxFee.activationHeight = 0
        const tx = await buildStorageTx()

        const appliedDebit = await appliedSenderDebit(tx, 100n * OS)
        // The storage fee alone (1 DEM) would pass a payer short of the 2 DEM fee
        expect(appliedDebit).toBeGreaterThan(OS)

        balances.set(SENDER.toLowerCase(), appliedDebit - 1n)
        await Mempool.receive([mergeRow(tx)], false)
        expect(inserted).toHaveLength(0)
        expect((await Mempool.ingestGossiped(gossipValidity(tx))).accepted).toBe(false)

        balances.set(SENDER.toLowerCase(), appliedDebit)
        await Mempool.receive([mergeRow(tx)], false)
        expect(inserted.map(r => r.hash)).toEqual([tx.hash])
        expect((await Mempool.ingestGossiped(gossipValidity(tx))).accepted).toBe(true)
    })

    it("matches the balance change HandleGCR.applyTransactions makes with osDenomination off", async () => {
        configureNativeFeeForks(100, 100, {
            osPostFork: false,
            networkFee: 1,
            rpcFee: 2,
            additionalFee: 0,
        })
        const amount = 5
        const tx = onTheWire(await DemosTransactions.pay(PEER, amount, demos)) as Transaction

        const appliedDebit = await appliedSenderDebit(tx, 100n)
        expect(appliedDebit).toBe(8n)

        // Refused one DEM below the applied debit, accepted at exactly the applied debit.
        balances.set(SENDER.toLowerCase(), appliedDebit - 1n)
        await Mempool.receive([mergeRow(tx)], false)
        expect(inserted).toHaveLength(0)
        expect((await Mempool.ingestGossiped(gossipValidity(tx))).accepted).toBe(false)

        balances.set(SENDER.toLowerCase(), appliedDebit)
        await Mempool.receive([mergeRow(tx)], false)
        expect(inserted.map(r => r.hash)).toEqual([tx.hash])
        expect((await Mempool.ingestGossiped(gossipValidity(tx))).accepted).toBe(true)
    })

    it("leaves merge and gossip unchanged for underfunded native transactions when mempoolBalanceCheck is off", async () => {
        configureNativeFeeForks(100, null, { networkFee: 1, rpcFee: 1, additionalFee: 0 })
        const sendTx = onTheWire(await DemosTransactions.pay(PEER, 5n * OS, demos)) as Transaction
        const zeroTx = await buildZeroAmountNativeTx()

        balances.set(SENDER.toLowerCase(), 0n)
        await Mempool.receive([mergeRow(sendTx), mergeRow(zeroTx)], false)
        expect(inserted.map(r => r.hash)).toEqual([sendTx.hash, zeroTx.hash])
        expect((await Mempool.ingestGossiped(gossipValidity(sendTx))).accepted).toBe(true)
        expect((await Mempool.ingestGossiped(gossipValidity(zeroTx))).accepted).toBe(true)
        expect(balanceReads).toHaveLength(0)
    })
})
