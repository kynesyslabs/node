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

export type TipAccounts = (accounts: string[]) => Promise<Map<string, { balance: bigint; l2psNonces: Record<string, unknown> }>>

export async function tipAccounts(accounts: string[]): Promise<Map<string, { balance: bigint; l2psNonces: Record<string, unknown> }>> {
    const { readTipAccounts } = await import("./tipState")
    return readTipAccounts(accounts, "")
}

/** Every account a settlement debits or whose subnet count it may grow. */
function stateAccounts(settlement: ParsedSettlement): string[] {
    return [...settlement.changes.map(c => c.account), ...settlement.transfers.map(t => t.signer)]
}

/** The accounts a batch's fee and settlement read, in one order. */
export async function settlementReadAccounts(
    tx: { hash: string; content?: unknown },
    settlement: ParsedSettlement,
): Promise<string[]> {
    const fee = await feeEdits(tx)
    return [...new Set([...stateAccounts(settlement), ...fee.map(e => e.account)])].sort(byCodeUnits)
}

/**
 * Why a settlement would fail apply's coverage or subnet-limit check on
 * `balances` and `subnets` (each account's subnets), or null. A batch apply
 * would fail must not take a seat a payable batch could have.
 */
async function stateSeatRefusal(
    settlement: ParsedSettlement,
    balances: Map<string, bigint>,
    subnets: Map<string, Record<string, unknown>>,
): Promise<string | null> {
    const [{ settlementCoverageRefusal, settlementNonceSpend }, { subnetCapRefusal }, { l2psSubnetCapActive }] =
        await Promise.all([import("./validation"), import("./l2psNonce"), import("@/forks/l2psSubnetCapGate")])
    if (l2psSubnetCapActive()) {
        for (const signer of [...settlementNonceSpend(settlement).keys()].sort(byCodeUnits)) {
            const capped = subnetCapRefusal({ l2psNonces: subnets.get(signer) ?? {} }, settlement.l2psUid)
            if (capped) return `account ${signer}: ${capped}`
        }
    }
    return settlementCoverageRefusal(settlement, account => balances.get(account) ?? 0n)
}

/**
 * Why a settlement batch fails coverage or the subnet limit on the tip's
 * accounts alone, after its own fee, or null: admission refuses such a batch
 * before it is pooled. Apply charges a block's batch fees before any
 * settlement, so a producer that signs a transfer pays both from one balance.
 */
export async function tipStateRefusal(
    tx: { hash: string; content?: unknown },
    settlement: ParsedSettlement,
    readAccounts: TipAccounts = tipAccounts,
): Promise<string | null> {
    const accounts = await readAccounts(await settlementReadAccounts(tx, settlement))
    const balances = new Map([...accounts].map(([k, v]) => [k, v.balance]))
    const feeRefusal = feeBalanceRefusal(await feeEdits(tx), balances)
    if (feeRefusal) return feeRefusal
    return stateSeatRefusal(settlement, balances, new Map([...accounts].map(([k, v]) => [k, v.l2psNonces])))
}

export interface UnseatableBatches {
    /** Batches a transfer of which the tip already settled, with the reason: they can never apply. */
    settled: Map<string, string>
    /** Batches waiting on nonce, fee or balance coverage or the subnet limit, or repeating a transfer. */
    repeated: Set<string>
}

export async function tipL2PSNonces(signers: string[], l2psUid: string): Promise<Map<string, bigint>> {
    const { readTipAccounts } = await import("./tipState")
    const accounts = await readTipAccounts(signers, l2psUid)
    return new Map([...accounts].map(([key, account]) => [key, account.nonce]))
}

/**
 * The settlement batches of `ordered` (canonical order) that a block must not
 * seat: settled transfers, nonce gaps, uncovered fees, balances that do not
 * cover a batch's net debits, signers past the subnet limit, and repeated
 * transfers. Balances and subnets are projected over the batches seated
 * before, from the tip, as apply moves them: every seated batch's fee first,
 * then each settlement in order. Seating a batch takes its fee before the
 * settlements seated earlier, so each account keeps the lowest point its
 * settlements reach and a fee must leave that point covered. A batch that
 * does not parse is left to apply, which refuses it.
 */
export async function unseatableBatches(
    ordered: readonly { hash: string; content?: unknown }[],
    readNonces: TipL2PSNonces = tipL2PSNonces,
    readAccounts: TipAccounts = tipAccounts,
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
    const read = [...new Set([...parsed.flatMap(({ settlement }) => stateAccounts(settlement)), ...fees.flat().map(e => e.account)])]
    const accounts = read.length > 0
        ? await readAccounts(read.sort(byCodeUnits))
        : new Map<string, { balance: bigint; l2psNonces: Record<string, unknown> }>()
    // Tip balances less the fees of the seated batches.
    let funds = new Map([...accounts].map(([k, v]) => [k, v.balance]))
    // Each account's settlement deltas so far, and the lowest they reached.
    const moved = new Map<string, bigint>()
    const lowest = new Map<string, bigint>()
    const subnets = new Map([...accounts].map(([k, v]) => [k, { ...v.l2psNonces }]))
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
        const charged = new Map(funds)
        if (feeBalanceRefusal(fees[index], charged)) {
            repeated.add(hash)
            continue
        }
        const payers = fees[index].filter(e => e.operation !== "add").map(e => e.account)
        if (payers.some(a => (charged.get(a) ?? 0n) + (lowest.get(a) ?? 0n) < 0n)) {
            repeated.add(hash)
            continue
        }
        const atApply = new Map(read.map(a => [a, (charged.get(a) ?? 0n) + (moved.get(a) ?? 0n)]))
        if (await stateSeatRefusal(settlement, atApply, subnets)) {
            repeated.add(hash)
            continue
        }
        funds = charged
        for (const c of settlement.changes) {
            const after = (moved.get(c.account) ?? 0n) + c.delta
            moved.set(c.account, after)
            if (after < (lowest.get(c.account) ?? 0n)) lowest.set(c.account, after)
        }
        for (const t of settlement.transfers) {
            const held = subnets.get(t.signer) ?? {}
            held[settlement.l2psUid] = true
            subnets.set(t.signer, held)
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
