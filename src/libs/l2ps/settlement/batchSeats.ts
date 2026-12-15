// The validator and the tip reader load on first use: block judgement imports
// this module, and their import graph would otherwise load with consensus.
import type { ParsedSettlement } from "./validation"
import type { GCREditBalance } from "@kynesyslabs/demosdk/types"

/** The L2PS nonce each signer holds in `l2psUid` at the tip. */
/** Every node orders keys alike, whatever its locale. */
function byCodeUnits(a: string, b: string): number {
    return a < b ? -1 : a > b ? 1 : 0
}

export type TipL2PSNonces = (signers: string[], l2psUid: string) => Promise<Map<string, bigint>>

type FeeBalances = Map<string, bigint>

async function feeEdits(tx: { hash: string; content?: unknown }): Promise<GCREditBalance[]> {
    const { deriveFeeEditsForApply } = await import("@/libs/blockchain/gcr/gcr_routines/applyFeeEdits")
    return deriveFeeEditsForApply(tx as never)
}

export async function tipFeeBalances(edits: readonly GCREditBalance[]): Promise<FeeBalances> {
    const { readTipAccounts } = await import("./tipState")
    const accounts = await readTipAccounts(new Set(edits.map(e => e.account)), "")
    return new Map([...accounts].map(([account, value]) => [account, value.balance]))
}

function feeBalanceRefusal(edits: readonly GCREditBalance[], balances: FeeBalances): string | null {
    const next = new Map(balances)
    for (const edit of edits) {
        const balance = next.get(edit.account) ?? 0n
        let amount: bigint
        if (!["number", "string", "bigint"].includes(typeof edit.amount)) return `account ${edit.account} cannot cover the batch fee`
        try {
            amount = BigInt(edit.amount)
        } catch {
            return `account ${edit.account} cannot cover the batch fee`
        }
        if (amount < 0n || (typeof edit.amount === "number" && !Number.isSafeInteger(edit.amount)))
            return `account ${edit.account} cannot cover the batch fee`
        const after = balance + (edit.operation === "add" ? 1n : -1n) * amount
        if (after < 0n) return `account ${edit.account} cannot cover the batch fee`
        next.set(edit.account, after)
    }
    for (const [account, balance] of next) balances.set(account, balance)
    return null
}

export async function producerFeeRefusal(
    tx: { hash: string; content?: unknown },
    readBalances: (edits: readonly GCREditBalance[]) => Promise<FeeBalances> = tipFeeBalances,
): Promise<string | null> {
    const edits = await feeEdits(tx)
    if (edits.length === 0) {
        const [{ isForkActive }, { getSharedState }, { chargedFromShippedFee }] = await Promise.all([
            import("@/forks/forkGates"),
            import("@/utilities/sharedState"),
            import("@/libs/blockchain/validation/legacyGas"),
        ])
        const height = getSharedState.lastBlockNumber ?? 0
        if (chargedFromShippedFee(tx as never) && isForkActive("gasFeeSeparation", height)) {
            const { feeBindingRefusal } = await import("@/libs/blockchain/validation/feeBinding")
            const bound = await feeBindingRefusal(tx as never, isForkActive("osDenomination", height))
            if (bound) return bound
            const { calculateFeeBreakdown } = await import("@/libs/blockchain/routines/calculateCurrentGas")
            if ((await calculateFeeBreakdown(tx)).total > 0) {
                return "settlement batch carries no chargeable fee"
            }
        }
        return null
    }
    return feeBalanceRefusal(edits, await readBalances(edits))
}

export interface UnseatableBatches {
    /** Batches a transfer of which the tip already settled, with the reason: they can never apply. */
    settled: Map<string, string>
    /** Batches waiting on nonce or fee coverage, or repeating a transfer. */
    repeated: Set<string>
}

export async function tipL2PSNonces(signers: string[], l2psUid: string): Promise<Map<string, bigint>> {
    const { readTipAccounts } = await import("./tipState")
    const accounts = await readTipAccounts(signers, l2psUid)
    return new Map([...accounts].map(([key, account]) => [key, account.nonce]))
}

/**
 * The settlement batches of `ordered` (canonical order) that a block must not
 * seat: settled transfers, nonce gaps, uncovered fees, and repeated transfers.
 * A batch that does not parse is left to apply, which refuses it.
 */
export async function unseatableBatches(
    ordered: readonly { hash: string; content?: unknown }[],
    readNonces: TipL2PSNonces = tipL2PSNonces,
): Promise<UnseatableBatches> {
    const { parseSettlement, settlementNonceRefusal } = await import("./validation")
    const parsed = ordered.flatMap(tx => {
        const verdict = parseSettlement(tx as never)
        return verdict.ok ? [{ hash: tx.hash, settlement: verdict.value, tx }] : []
    })
    const signersBySubnet = new Map<string, Set<string>>()
    for (const { settlement } of parsed) {
        const signers = signersBySubnet.get(settlement.l2psUid) ?? new Set<string>()
        for (const t of settlement.transfers) signers.add(t.signer)
        signersBySubnet.set(settlement.l2psUid, signers)
    }
    const tipNonces = new Map<string, Map<string, bigint>>()
    for (const [uid, signers] of [...signersBySubnet].sort(([a], [b]) => byCodeUnits(a, b))) {
        tipNonces.set(uid, await readNonces([...signers].sort(byCodeUnits), uid))
    }

    const settled = new Map<string, string>()
    const repeated = new Set<string>()
    const seen = new Set<string>()
    const projected = new Map<string, Map<string, bigint>>()
    const fees = await Promise.all(parsed.map(({ tx }) => feeEdits(tx)))
    const allFeeEdits = fees.flat()
    const feeBalances = allFeeEdits.length > 0 ? await tipFeeBalances(allFeeEdits) : new Map<string, bigint>()
    for (const [index, { hash, settlement }] of parsed.entries()) {
        const nonces = tipNonces.get(settlement.l2psUid) ?? new Map<string, bigint>()
        const already = settlement.transfers.find(t => t.nonce <= (nonces.get(t.signer) ?? 0n))
        if (already) {
            settled.set(hash, `transfer nonce ${already.nonce} of ${already.signer} is already settled in subnet ${settlement.l2psUid}`)
            continue
        }
        const keys = settlement.transfers.map(t => `${settlement.l2psUid}\u0000${t.signer}\u0000${t.nonce}`)
        if (keys.some(key => seen.has(key))) {
            repeated.add(hash)
            continue
        }
        const next = projected.get(settlement.l2psUid) ?? new Map(nonces)
        const refusal = settlementNonceRefusal(settlement, signer => next.get(signer) ?? 0n)
        if (refusal) {
            repeated.add(hash)
            continue
        }
        if (feeBalanceRefusal(fees[index], feeBalances)) {
            repeated.add(hash)
            continue
        }
        for (const key of keys) seen.add(key)
        for (const t of settlement.transfers) next.set(t.signer, t.nonce)
        projected.set(settlement.l2psUid, next)
    }
    return { settled, repeated }
}

/** Why a settlement cannot apply at the tip's next L2PS nonce, or null. */
export async function settledTransferRefusal(
    settlement: ParsedSettlement,
    readNonces: TipL2PSNonces = tipL2PSNonces,
): Promise<string | null> {
    const signers = [...new Set(settlement.transfers.map(t => t.signer))].sort(byCodeUnits)
    const nonces = await readNonces(signers, settlement.l2psUid)
    const { settlementNonceRefusal } = await import("./validation")
    return settlementNonceRefusal(settlement, signer => nonces.get(signer) ?? 0n)
}
