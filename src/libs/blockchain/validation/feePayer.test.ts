/**
 * Who pays the fee of a native transfer signed with a PQC key and co-signed
 * with the account's ed25519 key, as the SDK signs it after
 * `connectWallet(seed, { algorithm, dual_sign: true })`: `from` is the PQC
 * public key, an address that holds nothing, and `from_ed25519_address` is
 * the account whose amount and nonce the transfer spends.
 *
 * Before `feePayerBinding` the confirm fee check and the fee edits of the
 * block name `from`, so confirm refuses every such transfer. From the fork
 * both name the account of the nonce edit: confirm reads the fork at the
 * live tip, apply at the tip the block is applied on.
 *
 * Transfers are built and signed by the real SDK and sent through a JSON
 * round trip. The chain, the GCR reads, pool admission and the validity
 * signature are replaced.
 */

import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test"

let tip = 100
/** Balances the confirm step reads, by account; absent is 0. */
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
mock.module("src/libs/blockchain/validation/txAdmission", () => ({
    checkTxAdmissible: async () => ({ ok: true }),
}))
mock.module("src/libs/blockchain/validation/validityData", () => ({
    signValidityData: async (v: unknown) => v,
}))

import { Demos, DemosTransactions } from "@kynesyslabs/demosdk/websdk"
import type { Transaction } from "@kynesyslabs/demosdk/types"
import { getSharedState } from "@/utilities/sharedState"
import type { GCREntityCaches } from "@/libs/blockchain/gcr/handleGCR"
import { OS, PEER, SENDER, chainIs, demos, onTheWire } from "./editBinding.fixtures"

const { confirmTransaction } = await import("@/libs/blockchain/routines/validateTransaction")
const { applyGasFeeSeparation } = await import("@/libs/blockchain/routines/applyGasFeeSeparation")
const { default: HandleGCR, withDerivedFeeEdits } = await import("@/libs/blockchain/gcr/handleGCR")
const { verifyGcrEditsMatch } = await import("./verifyGcrEdits")
const { feePayer } = await import("./feePayer")
const { generateGcrEdits } = await import("./generateGcrEdits")

const AMOUNT = 3n * OS
const FEE = 2n * OS // network_fee 1 DEM + rpc_fee 1 DEM
const TREASURY = "0x" + "f7".repeat(32)
const BURN = "0x" + "00".repeat(32)
const SHEET = {
    burnAddress: BURN,
    treasuryAddress: TREASURY,
    networkFee: { burnPct: 50, treasuryPct: 50 },
    additionalFee: { burnPct: 25, treasuryPct: 75 },
    specialOps: { burnPct: 25, rpcPct: 50, treasuryPct: 25 },
}
const VERIFIED = "[Tx Validation] Transaction signature verified\n"

/** A wallet on the fixtures' seed that signs with `algorithm` and co-signs with ed25519. */
async function dualSigner(algorithm: "falcon" | "ml-dsa"): Promise<any> {
    const wallet: any = new Demos()
    await wallet.connectWalletFromPrivateKey("0x" + "11".repeat(32), { algorithm, dual_sign: true })
    for (const answer of [
        "getAddressNonce",
        "getLastBlockNumber",
        "_isPostForkCached",
        "_assertAmountAcceptableOnTargetNode",
        "_chainIdCached",
        "_isSignatureDomainActiveCached",
    ]) {
        wallet[answer] = (...args: unknown[]) => demos[answer](...args)
    }
    wallet._getNetworkParametersCached = async () => ({ networkFee: 1, rpcFee: 1 })
    return wallet
}

const signers = {
    falcon: await dualSigner("falcon"),
    "ml-dsa": await dualSigner("ml-dsa"),
}

/** The mainnet fork set, with feePayerBinding from `feePayerAt` (null: dormant), on tip `at`. */
function forks(feePayerAt: number | null, at = 100, feeBinding = true) {
    chainIs(true, 0)
    const config = getSharedState.forkConfig as any
    for (const name of ["nonceIntegrity", "nativeSendBinding", "canonicalAddresses"]) {
        config[name] = { ...config[name], activationHeight: 0 }
    }
    config.gasFeeSeparation.activationHeight = 0
    config.feeBinding = { activationHeight: feeBinding ? 0 : null }
    config.feePayerBinding = { activationHeight: feePayerAt }
    onTip(at)
}

function onTip(at: number) {
    getSharedState.lastBlockNumber = at
    tip = at
}

let caches: GCREntityCaches
function freshCaches(senderBalance: bigint, others: string[]): GCREntityCaches {
    const row = (pubkey: string, balance: bigint, nonce = 0) => [pubkey, { pubkey, balance, nonce } as any] as const
    return {
        accounts: new Map([
            row(SENDER, senderBalance, 7),
            row(PEER, 0n),
            row(TREASURY, 0n),
            row(BURN, 0n),
            ...others.map(key => row(key, 0n)),
        ]),
        storagePrograms: new Map(),
        tlsNotaries: new Map(),
        atomicWorks: new Map(),
        resourceSlots: new Map(),
    }
}
const balanceOf = (key: string) => BigInt((caches.accounts.get(key) as any).balance)
const nonceOf = (key: string) => (caches.accounts.get(key) as any).nonce as number
const balances = () => new Map([...caches.accounts].map(([key, row]: [string, any]) => [key, BigInt(row.balance)]))

/** Applies `txs` as the block on the current tip. */
const block = (txs: Transaction[]) =>
    HandleGCR.applyTransactions(txs, false, { height: tip + 1, timestampSec: 1_800_000_000 })

const confirm = async (tx: Transaction) =>
    (await confirmTransaction(tx as never, tx.content.from as string)).data

const transfer = async (signer: any): Promise<Transaction> =>
    onTheWire(await DemosTransactions.pay(PEER, AMOUNT, signer))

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
    prepareEntities: HandleGCR.prepareEntities,
    saveGCREditChanges: HandleGCR.saveGCREditChanges,
    bulkUpdateAssignedTxs: HandleGCR.bulkUpdateAssignedTxs,
    storedAccountKeys: (HandleGCR as any).storedAccountKeys,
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
    getSharedState.rpcFee = 1
    getSharedState.additionalFee = 0
    getSharedState.feeDistribution = structuredClone(SHEET)
    demos._getNetworkParametersCached = async () => ({ networkFee: 1, rpcFee: 1 })
    ;(HandleGCR as any).prepareEntities = async () => caches
    ;(HandleGCR as any).saveGCREditChanges = async () => {}
    ;(HandleGCR as any).bulkUpdateAssignedTxs = async () => {}
    // No account row exists under a PQC public key: it is not 64 hex digits,
    // so no node can create one.
    ;(HandleGCR as any).storedAccountKeys = async () => new Set<string>()
})

afterEach(() => {
    held.clear()
    Object.assign(getSharedState, saved)
    Object.assign(HandleGCR, original)
    demos._getNetworkParametersCached = savedParams
})

for (const algorithm of ["falcon", "ml-dsa"] as const) {
    describe(`a ${algorithm} dual-signed native transfer from a funded ed25519 account`, () => {
        it("names the PQC key as from and spends the ed25519 account's amount and nonce", async () => {
            forks(null)
            const tx = await transfer(signers[algorithm])
            expect(tx.signature.type).toBe(algorithm)
            expect(typeof tx.ed25519_signature).toBe("string")
            expect(tx.content.from).not.toBe(SENDER)
            expect(tx.content.from_ed25519_address).toBe(SENDER)
            const nonce = (tx.content.gcr_edits as any[]).find(e => e.type === "nonce")
            expect(nonce.account).toBe(SENDER)
        })

        it("before feePayerBinding: confirm refuses it as at base, the fee checked against the PQC key", async () => {
            forks(null)
            const tx = await transfer(signers[algorithm])
            held.set(SENDER, 100n * OS)
            const data = await confirm(tx)
            expect(data.valid).toBe(false)
            expect(data.message).toBe(`[Tx Validation] [FEE ERROR] sender balance 0 < fee ${FEE}\n`)
            expect(debits(tx).get(tx.content.from as string)).toBe(FEE)
        })

        it("after feePayerBinding: confirm admits it when the account holds amount plus fee", async () => {
            forks(0)
            const tx = await transfer(signers[algorithm])
            held.set(SENDER, AMOUNT + FEE)
            expect(await applyGasFeeSeparation(tx)).toEqual({ ok: true })
            const data = await confirm(tx)
            expect(data.message).toBe(VERIFIED)
            expect(data.valid).toBe(true)
        })

        it("after feePayerBinding: the block debits amount plus fee from the account and nothing from the PQC key", async () => {
            forks(0)
            const tx = await transfer(signers[algorithm])
            const pqc = tx.content.from as string
            expect(debits(tx)).toEqual(new Map([[SENDER, AMOUNT + FEE]]))

            caches = freshCaches(100n * OS, [pqc])
            const out = await block([tx])
            expect(out.failedTxs).toEqual([])
            expect(out.successfulTxs).toEqual([tx.hash])
            expect(balanceOf(SENDER)).toBe(100n * OS - AMOUNT - FEE)
            expect(balanceOf(pqc)).toBe(0n)
            expect(balanceOf(PEER)).toBe(AMOUNT)
            expect(balanceOf(BURN) + balanceOf(TREASURY)).toBe(FEE)
            expect(nonceOf(SENDER)).toBe(8)
        })

        it("after feePayerBinding: an account that holds the amount but not amount plus fee is refused", async () => {
            forks(0)
            const tx = await transfer(signers[algorithm])
            held.set(SENDER, AMOUNT + FEE - 1n)
            expect(await applyGasFeeSeparation(tx)).toEqual({
                ok: false,
                message: `sender balance ${AMOUNT + FEE - 1n} < amount ${AMOUNT} + fee ${FEE}`,
            })
            const data = await confirm(tx)
            expect(data.valid).toBe(false)
            expect(data.message).toBe(
                `[Tx Validation] [FEE ERROR] sender balance ${AMOUNT + FEE - 1n} < amount ${AMOUNT} + fee ${FEE}\n`,
            )

            // In a block it fails, and pays its fee from the account, not the PQC key.
            const pqc = tx.content.from as string
            caches = freshCaches(AMOUNT, [pqc])
            const out = await block([tx])
            expect(out.failedTxs).toEqual([tx.hash])
            expect(balanceOf(PEER)).toBe(0n)
            expect(balanceOf(pqc)).toBe(0n)
            expect(balanceOf(SENDER)).toBe(AMOUNT - FEE)
            expect(nonceOf(SENDER)).toBe(8)
        })

        it("after feePayerBinding without feeBinding: the account pays the fee besides amount and gas", async () => {
            forks(0, 100, false)
            const tx = await transfer(signers[algorithm])
            expect(debits(tx)).toEqual(new Map([[SENDER, AMOUNT + OS + FEE]]))
            held.set(SENDER, AMOUNT + OS + FEE)
            expect((await confirm(tx)).valid).toBe(true)
            held.set(SENDER, AMOUNT + OS + FEE - 1n)
            expect((await confirm(tx)).valid).toBe(false)
        })
    })
}

describe("the feePayerBinding boundary, activation at 101", () => {
    it("confirm reads the live tip: refused as at base on tip 100, admitted on tip 101", async () => {
        forks(101)
        const tx = await transfer(signers.falcon)
        held.set(SENDER, AMOUNT + FEE)

        const before = await confirm(tx)
        expect(before.valid).toBe(false)
        expect(before.message).toBe(`[Tx Validation] [FEE ERROR] sender balance 0 < fee ${FEE}\n`)

        onTip(101)
        const after = await confirm(tx)
        expect(after.message).toBe(VERIFIED)
        expect(after.valid).toBe(true)
    })

    it("apply reads the tip the block is applied on: block 101 charges the PQC key, block 102 the account", async () => {
        forks(101)
        const tx = await transfer(signers.falcon)
        const pqc = tx.content.from as string

        // Block 101 (tip 100): the base rule. The fee edits name the PQC key,
        // which is not an account key, so the block refuses the transfer
        // before applying it.
        expect(debits(tx).get(pqc)).toBe(FEE)
        caches = freshCaches(100n * OS, [pqc])
        const pre = await block([tx])
        expect(pre.failedTxs).toEqual([tx.hash])
        expect(balanceOf(SENDER)).toBe(100n * OS)
        expect(balanceOf(PEER)).toBe(0n)
        expect(nonceOf(SENDER)).toBe(7)

        // Block 102 (tip 101): the account pays amount and fee.
        onTip(101)
        expect(debits(tx)).toEqual(new Map([[SENDER, AMOUNT + FEE]]))
        caches = freshCaches(100n * OS, [pqc])
        const post = await block([tx])
        expect(post.failedTxs).toEqual([])
        expect(balanceOf(SENDER)).toBe(100n * OS - AMOUNT - FEE)
        expect(balanceOf(pqc)).toBe(0n)
        expect(balanceOf(PEER)).toBe(AMOUNT)
    })
})

describe("an ed25519-signed native transfer", () => {
    it("gets the same fee edits, confirm verdict and block before and after feePayerBinding", async () => {
        forks(null)
        const signed = await transfer(demos)
        expect(signed.content.from).toBe(SENDER)
        const runs: Array<{ edits: unknown; message: string; state: Map<string, bigint> }> = []
        for (const feePayerAt of [null, 0]) {
            forks(feePayerAt)
            const tx = onTheWire(signed)
            held.set(SENDER, AMOUNT + FEE)
            const message = (await confirm(tx)).message
            caches = freshCaches(100n * OS, [])
            const out = await block([tx])
            expect(out.failedTxs).toEqual([])
            runs.push({
                edits: withDerivedFeeEdits(tx).content.gcr_edits.slice(0, -3),
                message,
                state: balances(),
            })
        }
        const [base, gated] = runs
        expect(base.message).toBe(VERIFIED)
        expect(gated).toEqual(base)
        const feeDebits = (base.edits as any[]).filter(e => e.operation === "remove")
        expect(feeDebits.map(e => e.account)).toEqual(feeDebits.map(() => SENDER))
        expect(feeDebits.reduce((sum, e) => sum + BigInt(e.amount), 0n)).toBe(FEE)
        expect(balanceOf(SENDER)).toBe(100n * OS - AMOUNT - FEE)
    })
})

describe("a payer that cannot be resolved after feePayerBinding", () => {
    it("is refused at confirm and in a block, and never charged to the PQC key", async () => {
        forks(0)
        const tx = await transfer(signers.falcon)
        const pqc = tx.content.from as string
        tx.content.from_ed25519_address = "0x1234"
        held.set(pqc, 100n * OS)

        const result = await applyGasFeeSeparation(tx)
        expect(result.ok).toBe(false)
        expect((result as { message: string }).message).toStartWith("failed to resolve sender address: ")
        expect(debits(tx).has(pqc)).toBe(false)
        expect((await verifyGcrEditsMatch(withDerivedFeeEdits(tx), { expectFeeEdits: true })).match).toBe(false)
    })
})

describe("a from_ed25519_address without the 0x prefix after feePayerBinding", () => {
    // A hand-built transaction: the SDK's sign path adds the prefix, but a
    // client may leave it out. The SDK's edit generator, which the edit checks
    // regenerate with, adds the `0x` to every edit account, so the nonce and
    // amount edits of any transaction those checks admit name `0x` + the
    // address. The ledger keys accounts by exact string, so the fee edits must
    // name that same string, not the address as the transaction carries it.
    for (const spelling of ["lower case", "upper case"] as const) {
        it(`charges the fee to the account its nonce edit names (${spelling})`, async () => {
            forks(0)
            const tx = onTheWire(await transfer(signers.falcon))
            const bare = spelling === "lower case" ? SENDER.slice(2) : SENDER.slice(2).toUpperCase()
            tx.content.from_ed25519_address = bare
            tx.content.gcr_edits = await generateGcrEdits(tx)
            const nonce = (tx.content.gcr_edits as any[]).find(e => e.type === "nonce")
            expect(nonce.account).toBe("0x" + bare)

            expect(feePayer(tx)).toBe(nonce.account)
            expect(debits(tx)).toEqual(new Map([[nonce.account, AMOUNT + FEE]]))
            expect((await verifyGcrEditsMatch(withDerivedFeeEdits(tx), { expectFeeEdits: true })).match).toBe(true)
        })
    }
})

describe("a PQC-signed transaction of another type", () => {
    it("has its fee checked at confirm against the account its gas is charged to", async () => {
        const signer = signers.falcon
        const build = async () => {
            const tx = DemosTransactions.empty()
            tx.content.type = "demoswork" as never
            tx.content.to = SENDER
            tx.content.nonce = 8
            tx.content.timestamp = Date.now()
            tx.content.data = ["demoswork", {}] as never
            return onTheWire(await signer.sign(tx)) as Transaction
        }
        held.set(SENDER, 100n * OS)

        forks(null)
        expect(await applyGasFeeSeparation(await build())).toEqual({
            ok: false,
            message: "sender balance 0 < total fee 2",
        })

        forks(0)
        expect(await applyGasFeeSeparation(await build())).toEqual({ ok: true })
    })
})
