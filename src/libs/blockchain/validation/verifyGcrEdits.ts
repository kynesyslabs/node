/* LICENSE

© 2023 by KyneSys Labs, licensed under CC BY-NC-ND 4.0

Full license text: https://creativecommons.org/licenses/by-nc-nd/4.0/legalcode
Human readable license: https://creativecommons.org/licenses/by-nc-nd/4.0/

KyneSys Labs: https://www.kynesys.xyz/

*/

/**
 * verifyGcrEdits — bind a transaction's shipped `gcr_edits` to the edits the
 * node would deterministically regenerate from the signed tx body.
 *
 * WHY THIS EXISTS (audit C1):
 * A native tx carries `gcr_edits[]` describing the balance/nonce mutations it
 * will cause. The signature proves the SENDER authored the tx — it does NOT
 * prove the attached edits are legitimate, because a self-signed tx can carry
 * any forged edit (e.g. `{balance, add, self, HUGE}` with no matching remove).
 * The only thing that proves edit legitimacy is regenerating the expected edit
 * set from `tx.content` via `GCRGeneration.generate` and comparing.
 *
 * That binding used to live ONLY inside `handleValidateTransaction` (the local
 * `execute`/`confirmTx` RPC). The peer-gossip `mempool` ingress and the
 * consensus apply path never ran it, so a forged-edit tx admitted via gossip
 * was applied by every validator — an unauthenticated balance mint. This
 * module extracts the check so the mempool-admission path can reject forged
 * edits before they ever enter the mempool (a non-consensus, admission-side
 * defence; apply-time enforcement is tracked separately as a fork-gated fix).
 *
 * The function is pure-ish: it reads chain height + the active denomination
 * fork to normalise edit shapes, regenerates, and compares hashes. It NEVER
 * throws on a mismatch — it returns a structured result so the caller decides
 * how to react (reject-at-ingress vs throw-at-execute).
 */

import type { Transaction, GCREdit } from "@kynesyslabs/demosdk/types"
import { generateGcrEdits } from "./generateGcrEdits"
import { denomination } from "@kynesyslabs/demosdk"

import Chain from "src/libs/blockchain/chain"
import Hashing from "src/libs/crypto/hashing"
import { isForkActive } from "@/forks/forkGates"
import { getSharedState } from "@/utilities/sharedState"
import { generateFeeDistributionEdits } from "@/libs/blockchain/gcr/gcr_routines/feeDistribution"
import { feePayer } from "./feePayer"
import {
    chargedFromShippedFee,
    legacyGasCredited,
    legacyGasRetired,
    storageFeeCredited,
    tlsnBurnCredited,
    withStorageFeeCredit,
    withTrailingDebitCredit,
    withoutLegacyGas,
} from "./legacyGas"
import log from "src/utilities/logger"

/** JSON with object keys in code-unit order: key order is not part of an edit's meaning. */
export function canonical(value: unknown): string {
    if (Array.isArray(value)) {
        return `[${value.map(v => canonical(v === undefined ? null : v)).join(",")}]`
    }
    if (value !== null && typeof value === "object") {
        const entries = Object.entries(value as Record<string, unknown>)
            .filter(([, v]) => v !== undefined)
            .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        return `{${entries
            .map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`)
            .join(",")}}`
    }
    return JSON.stringify(value) ?? "null"
}

export interface GcrEditsVerification {
    /** true when the shipped edits match the regenerated set. */
    match: boolean
    /** sha256 of the normalised tx-shipped edits (for diagnostics). */
    txEditsHash: string
    /** sha256 of the normalised regenerated edits (for diagnostics). */
    regenEditsHash: string
}

/**
 * Strip fields that one side populates and the other blanks, so the hash is
 * invariant under those choices:
 *   - `txhash`: SDK ships it empty; some flows propagate the parent hash.
 *   - `expectedPrior` on nonce edits: SDK type allows it but never writes it;
 *     the node fills it at validation time. (Audit-sweep batch C PR 3.)
 */
function blankVolatileEditFields(edit: GCREdit): GCREdit {
    return { ...edit, txhash: "" }
}

/**
 * Returns a function that rewrites an edit set into the wire shape the SDK
 * ships: OS amount strings once osDenomination is active, the raw author
 * shape before. The fork decision comes from the local chain tip, never from
 * the transaction: tx.blockNumber is attacker controlled.
 */
async function osDenominationActive(): Promise<boolean> {
    const blockHeight = await Chain.getLastBlockNumber()
    return isForkActive("osDenomination", blockHeight)
}

function wireShapeNormaliser(
    tx: Transaction,
    postFork: boolean,
): (edits: GCREdit[]) => GCREdit[] {
    return (edits: GCREdit[]): GCREdit[] => {
        const envelope = {
            ...tx.content,
            gcr_edits: edits,
        }
        const serialised = denomination.serializeTransactionContent(
            envelope as any,
            postFork,
        )
        const parsed = JSON.parse(serialised) as { gcr_edits?: GCREdit[] }
        return parsed.gcr_edits ?? []
    }
}

/**
 * Verify that `tx.content.gcr_edits` equals the edits regenerated from the
 * signed tx body. Pure: does not mutate `tx` and never throws on mismatch
 * (only on an unexpected internal failure, which the caller should treat as
 * "could not verify" → reject).
 *
 * IMPORTANT: call this with the SDK-shipped edits intact — i.e. BEFORE any
 * code (e.g. `applyGasFeeSeparation` inside `confirmTransaction`) prepends
 * node-computed fee edits onto `tx.content.gcr_edits`. At mempool ingress the
 * array is still the raw shipped set, which is exactly what we want.
 */
export async function verifyGcrEditsMatch(
    tx: Transaction,
    options: { expectFeeEdits?: boolean; keyOrderInsensitive?: boolean } = {},
): Promise<GcrEditsVerification> {
    // expectFeeEdits distinguishes WHERE the tx is being checked:
    //   - APPLY time (block txs, post-confirmTransaction): the shipped edits
    //     carry node-computed gasFeeSeparation fee edits, so the regen must
    //     reproduce them too -> pass true.
    //   - INGRESS time (peer gossip, pre-confirmTransaction): the shipped edits
    //     are the raw SDK shape with NO fee edits, so the regen must NOT add
    //     them -> pass false (default).
    const { expectFeeEdits = false, keyOrderInsensitive = false } = options
    // Admission under editBinding compares edits without regard to key order,
    // so the same set must not be refused here for how its keys were written.
    const digest = (edits: GCREdit[]): string =>
        Hashing.sha256(
            keyOrderInsensitive ? canonical(edits) : JSON.stringify(edits),
        )

    // Snapshot the shipped edits (deep copy) so nothing downstream observes a
    // mutation from this read-only check.
    const txShippedGcrEdits: GCREdit[] = JSON.parse(
        JSON.stringify(tx.content.gcr_edits ?? []),
    )

    // Regenerate the expected edit set from the signed body. At apply the tx
    // went through withDerivedFeeEdits, which leaves out the SDK gas edit
    // once the fee edits replace it; the regen does the same.
    const generated = await generateGcrEdits(tx)
    const normalise = wireShapeNormaliser(tx, await osDenominationActive())
    const retired = expectFeeEdits && legacyGasRetired(tx)
    // Under uniformTxFee a Storage Program fee is credited on the signed edits
    // without their gas, before the fee edits go in front, as apply does; the
    // credits come from the wire amounts, so the regen gets that shape first.
    const regen = !retired
        ? generated
        : storageFeeCredited(tx)
          ? normalise(withStorageFeeCredit(normalise(withoutLegacyGas(generated)), "", true))
          : withoutLegacyGas(generated)

    // When gasFeeSeparation is active, confirmTransaction PREPENDS
    // node-computed fee-distribution edits onto tx.content.gcr_edits before the
    // tx is stored/gossiped/applied (applyGasFeeSeparation,
    // validateTransaction.ts). The shipped edits therefore carry those fee
    // edits, but GCRGeneration.generate does NOT emit them — so a naive compare
    // would mismatch every legit tx (audit C1-apply / 184). Reproduce them on
    // the regen side and prepend, matching the shipped ordering.
    //
    // CRITICAL: derive the fee edits from the SHIPPED transaction_fee
    // (amounts + rpc_address), NOT by re-running applyGasFeeSeparation —
    // that re-stamps rpc_address with THIS node's pubkey, so a verifying node
    // would route the rpc-fee to itself and diverge from the originator's
    // edits, false-rejecting every cross-node tx. generateFeeDistributionEdits
    // is a pure function of (sender, shipped rpc_address, shipped fee amounts,
    // txHash) + the deterministic fee-distribution config, so feeding it the
    // shipped values reproduces the originator's exact fee edits on any node.
    const gasFeeActive = isForkActive(
        "gasFeeSeparation",
        getSharedState.lastBlockNumber ?? 0,
    )
    if (expectFeeEdits && gasFeeActive && chargedFromShippedFee(tx)) {
        const fee = tx.content.transaction_fee
        // FAIL CLOSED (Greptile P1): with the fork active, a native tx MUST
        // carry transaction_fee (applyGasFeeSeparation stamps it on every
        // confirmed tx). A null fee means the tx never went through
        // applyGasFeeSeparation on its originator — i.e. it bypassed fee
        // deduction. Reject it rather than verifying against a fee-free regen,
        // which would silently admit a no-fee tx.
        if (!fee) {
            return {
                match: false,
                txEditsHash: "",
                regenEditsHash: "",
            }
        }
        // The account the derived fee edits debit (feePayer). FAIL CLOSED on
        // one that cannot be resolved: apply derives no fee edits for it.
        const senderAddress = feePayer(tx)
        if (senderAddress === null) {
            return {
                match: false,
                txEditsHash: "",
                regenEditsHash: "",
            }
        }
        const networkFee = Number(fee.network_fee)
        const rpcFee = Number(fee.rpc_fee)
        const additionalFee = Number(fee.additional_fee)
        const feeEdits = generateFeeDistributionEdits({
            senderAddress,
            rpcAddress: fee.rpc_address ?? null,
            networkFee,
            rpcFee,
            additionalFee,
            txHash: tx.hash ?? "",
            isRollback: false,
            quiet: true,
        })
        // FAIL CLOSED (Greptile P1, iter2): generateFeeDistributionEdits
        // returns [] both when fees are genuinely zero AND when
        // getSharedState.feeDistribution is null (a bootstrap race where the
        // fork is active but the runtime view wasn't primed). If the shipped
        // tx declares a positive fee but we produced no fee edits, the two are
        // indistinguishable — and a tx with {0,0,0} fees + no fee edits would
        // pass the match. Reject when any declared fee component is positive
        // but no fee edits were generated, so a fee-bearing tx can never be
        // admitted/applied without its fee edits.
        if (
            feeEdits.length === 0 &&
            (networkFee > 0 || rpcFee > 0 || additionalFee > 0)
        ) {
            return {
                match: false,
                txEditsHash: "",
                regenEditsHash: "",
            }
        }
        regen.unshift(...feeEdits)
    }

    regen.forEach((gcredit: GCREdit) => {
        gcredit.txhash = ""
    })

    // withDerivedFeeEdits credits a non-native gas edit, a TLSNotary burn or
    // a Storage Program fee from its shipped wire amount, so the regen
    // credits it once it has that shape too.
    const withStorageFee = (edits: GCREdit[]) =>
        storageFeeCredited(tx) ? withStorageFeeCredit(edits, "") : edits
    const normalisedRegen =
        expectFeeEdits && (legacyGasCredited(tx) || tlsnBurnCredited(tx))
            ? normalise(withTrailingDebitCredit(withStorageFee(normalise(regen)), ""))
            : normalise(regen)
    const regenEditsHash = digest(normalisedRegen)

    const normalisedTxEdits = normalise(
        txShippedGcrEdits.map(blankVolatileEditFields),
    )
    const txEditsHash = digest(normalisedTxEdits)

    const match = txEditsHash === regenEditsHash
    if (!match) {
        log.error(
            `[verifyGcrEditsMatch] GCREdit mismatch ${txEditsHash} <> ${regenEditsHash} ` +
                `(tx ${tx.hash})`,
        )
    }
    return { match, txEditsHash, regenEditsHash }
}

/**
 * Edits that move something scarce: funds, stake, or incentive points.
 *
 * `verifyGcrEditsMatch` binds the whole edit set, but it only runs for native
 * transactions — the rest were assumed to carry nothing worth forging. They
 * do: `handleGCR` applies `gcr_edits` from a transaction of ANY type, and
 * `GCRIdentityRoutines` has `pointsadd`/`pointsremove` operations, so a
 * self-signed `identity` transaction carrying a balance or points edit is
 * applied as written. The peer-gossip `mempool` RPC is unauthenticated, so
 * such a transaction can be pushed straight into the mempool without ever
 * passing the `confirm` path, which does bind the full set for every type.
 *
 * This is the narrow version of that binding for non-native transactions:
 * instead of demanding the whole set match (which risks false-rejecting legit
 * traffic wherever regeneration is not byte-deterministic across nodes), it
 * demands that every value-moving edit a transaction ships is one the node
 * would have generated for it. Everything else is left to the per-type
 * handlers.
 */
function projectValueEdits(edits: GCREdit[]): string[] {
    const keys: string[] = []
    for (const edit of edits) {
        const anyEdit = edit as unknown as Record<string, unknown>
        const type = String(anyEdit.type ?? "")
        const operation = String(anyEdit.operation ?? "")
        const account = String(anyEdit.account ?? "").toLowerCase()
        const amount = String(anyEdit.amount ?? "")

        if (type === "balance" || type === "validatorStake") {
            keys.push(`${type}|${account}|${operation}|${amount}`)
            continue
        }
        // Points ride on identity edits; the SDK's typed union does not name
        // them, but the node's identity routines apply them.
        if (type === "identity" && operation.startsWith("points")) {
            keys.push(
                `points|${account}|${operation}|${JSON.stringify(anyEdit.data ?? null)}`,
            )
        }
    }
    // Sorted by code unit, explicitly. The order only has to be the same on
    // both sides of the containment check, but it has to be the same
    // everywhere the check runs: `localeCompare` would order these by the
    // node's locale, so two validators with different ICU data could disagree
    // about whether a transaction's edits were explained.
    return keys.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
}

export interface ValueEditsVerification {
    /** true when every value-moving edit shipped was one the node regenerates. */
    ok: boolean
    /** Descriptors of the shipped edits with no counterpart, for the log. */
    unexplained: string[]
}

/**
 * Admission-side guard for non-native transactions: reject any funds, stake or
 * points edit the node would not have produced from the signed body.
 *
 * Fails closed — a transaction whose edits cannot be regenerated at all is
 * reported as unexplained rather than waved through.
 */
export async function verifyNoUnexplainedValueEdits(
    tx: Transaction,
): Promise<ValueEditsVerification> {
    const shipped = projectValueEdits(
        (tx.content?.gcr_edits ?? []) as GCREdit[],
    )
    if (shipped.length === 0) {
        return { ok: true, unexplained: [] }
    }

    // The shipped amounts are compared exactly as the balance routines will
    // apply them, so a shipped amount is never reinterpreted here. Only the
    // regenerated side is brought to the wire shape: once osDenomination is
    // active the SDK ships amounts as OS strings while regeneration yields the
    // author shape, and comparing those as text explains nothing a peer sends.
    // Before the fork both sides are already in the author shape.
    let regenerated: string[]
    try {
        const regen = await generateGcrEdits(tx)
        regenerated = projectValueEdits(
            (await osDenominationActive())
                ? wireShapeNormaliser(tx, true)(regen)
                : regen,
        )
    } catch (e) {
        log.error(
            `[verifyNoUnexplainedValueEdits] regeneration failed for tx ${tx.hash}: ` +
                (e instanceof Error ? e.message : String(e)),
        )
        return { ok: false, unexplained: shipped }
    }

    // Multiset containment: two identical edits shipped need two regenerated.
    const remaining = [...regenerated]
    const unexplained: string[] = []
    for (const key of shipped) {
        const at = remaining.indexOf(key)
        if (at === -1) {
            unexplained.push(key)
        } else {
            remaining.splice(at, 1)
        }
    }

    if (unexplained.length > 0) {
        log.error(
            `[verifyNoUnexplainedValueEdits] tx ${tx.hash} ships value edits the node ` +
                `would not generate: ${unexplained.join(", ")}`,
        )
    }
    return { ok: unexplained.length === 0, unexplained }
}
