import * as crypto from "node:crypto"
import Chain from "@/libs/blockchain/chain"
import { StateReadError } from "@/libs/blockchain/gcr/stateReadError"
import { canonicallyOrderable } from "@/libs/consensus/v2/routines/deterministicOrder"
import { chooseSenderOverflow } from "@/libs/blockchain/mempoolLimits"
import log from "@/utilities/logger"
import { MAX_SETTLEMENT_BATCHES_PER_BLOCK } from "./blockCap"
import { settledTransferRefusal } from "./batchSeats"
import { l2psBatchSeatsActive } from "@/forks/l2psBatchSeatsGate"
import {
    nativeTransferFeeOs,
    parseSettlement,
    settlementChainId,
    settlementFeeCreditRefusal,
    settlementFeeRefusal,
    settlementProofRefusal,
    settlementSignatureRefusal,
    type ParsedSettlement,
} from "./validation"

/** What admission reads beside the batch itself. */
export interface SettlementAdmissionContext {
    /** The tip the batch is judged at: a proof's verdict is kept for that height. */
    tip: number
    /** The batch restores a locked or proof-of-lock candidate: its proof is left to block apply, which fails only the batch. */
    lockedCandidate?: boolean
    /** The batch is fetched for the round's released list: its new proof checks are counted for the list (see proofAdmission). */
    listChecks?: ProofChecks
    /**
     * The batch comes in a merge: the merge's batches whose proofs it leaves unchecked (see
     * mergeUncheckedBatches). A peer's merge request takes its new checks from the peer buckets
     * (mergePeer); the node's own merge counts them for their senders (see proofAdmission).
     */
    mergeUnchecked?: ReadonlySet<string>
    /** The validator handleMempool authenticated as the merge request's sender (see takeMergePeerCheck). */
    mergePeer?: string
}

/** Proof checks started at one tip height for one sender's batches, or for one released list. */
export interface ProofChecks { started: number }

function validatorKey(value: string): string {
    const lower = value.toLowerCase()
    return lower.startsWith("0x") ? lower : `0x${lower}`
}

/**
 * Why a settlement batch may not enter the pool, or null. The producer is staked at the tip and
 * orders the batch under its own key; the batch passes the checks apply makes before it reads state
 * (record shape, fee, fee credits, every transfer's signature); and its settlement proof verifies,
 * except in a locked candidate's rebuild (see SettlementAdmissionContext). The proof's statement is
 * rebuilt from the batch alone (settlementProofRefusal), so a proof gets the same verdict on every
 * node at any tip. Past the proof checks its sender's batches, or its released list, may start at
 * this height, a batch is refused unchecked (see proofAdmission).
 */
export async function settlementAdmissionRefusal(
    tx: { hash?: unknown; content?: unknown },
    validators: ReadonlySet<string>,
    context: SettlementAdmissionContext,
): Promise<string | null> {
    if (!canonicallyOrderable(tx as never)) return "settlement batch has no sender address to order it by"
    const content = tx.content as { from?: unknown; from_ed25519_address: string }
    if (typeof content.from !== "string" || validatorKey(content.from) !== validatorKey(content.from_ed25519_address)) {
        return "settlement batch is ordered under a key other than its signer's"
    }
    const sender = validatorKey(content.from)
    if (!validators.has(sender)) {
        return "settlement batch is not signed by a validator staked at the tip"
    }
    const parsed = parseSettlement(tx as never)
    if (parsed.ok === false) return parsed.reason
    return (
        settlementFeeRefusal(parsed.value, await nativeTransferFeeOs()) ??
        settlementFeeCreditRefusal(parsed.value) ??
        settlementSignatureRefusal(parsed.value, settlementChainId(), true) ??
        // A batch the tip settled can never apply. A locked candidate or a
        // released list is forged as bound, so only fresh intake is judged.
        (l2psBatchSeatsActive(context.tip + 1) && !context.lockedCandidate && !context.listChecks
            ? await settledTransferRefusal(parsed.value)
            : null) ??
        (context.lockedCandidate ? null : await proofAdmission(sender, String(tx.hash), parsed.value, context))
    )
}

/**
 * The settlement batches of a peer's merge whose proofs it leaves unchecked:
 * those past each sender's first MAX_SETTLEMENT_BATCHES_PER_BLOCK by (nonce,
 * hash), the sender cap's ranking (chooseSenderOverflow). Which batches a
 * merge checks depends on what it carries, not on the order they arrive in.
 */
export function mergeUncheckedBatches(txs: readonly { hash: string; content?: unknown }[]): Set<string> {
    const slots = txs.flatMap(tx => {
        const content = tx.content as { type?: unknown; from?: unknown; nonce?: unknown } | undefined
        if (content?.type !== "l2psBatch" || typeof content.from !== "string") return []
        return [{ hash: tx.hash, sender: validatorKey(content.from), nonce: content.nonce }]
    })
    return chooseSenderOverflow([], slots, MAX_SETTLEMENT_BATCHES_PER_BLOCK).refuse
}

/**
 * Why the proof of a pooled settlement batch keeps it out of the pool, or null, for the rows
 * Mempool.dropUnprovenBatches checks: not counted against the sender's checks, and refused when it
 * cannot be checked on this node. Judged at a tip checksAt finds stale, it throws a StateReadError.
 */
export async function pooledProofRefusal(tx: { content?: unknown }, tip: number): Promise<string | null> {
    const parsed = parseSettlement(tx as never)
    if (parsed.ok === false) return parsed.reason
    const current = await checksAt(tip)
    if (!current) throw new StateReadError("chain tip", `the tip moved from ${tip} while pooled batches were checked`)
    const statement = statementKey(parsed.value)
    const sender = String((tx.content as { from?: unknown } | undefined)?.from)
    return current.verdicts.get(statement) ?? startProofCheck(current, statement, sender, parsed.value)
}

export const MAX_KEPT_PROOF_VERDICTS = 4096
/**
 * The verdict on each statement whose proof was checked at one tip height, and the proof checks each
 * sender's batches started there. The table is replaced only for the live tip: a call judged at a tip
 * that is neither the table's nor the live one starts no check and keeps nothing. At most
 * MAX_KEPT_PROOF_VERDICTS verdicts are kept, the oldest dropped first: a statement dropped that comes
 * back is checked, and counted, again, as any new check is.
 */
let checks = proofChecksAt(-1)

function proofChecksAt(height: number) {
    return { height, verdicts: new Map<string, Promise<string | null>>(), senders: new Map<string, ProofChecks>() }
}
type ProofChecksAt = ReturnType<typeof proofChecksAt>

/** The table for `tip`, or undefined (stale) if `tip` is neither its height nor the live tip, read as editBindingState does, or another call replaced it meanwhile. */
async function checksAt(tip: number): Promise<ProofChecksAt | undefined> {
    const before = checks
    if (tip !== before.height && tip === (await Chain.getLastBlockNumber()) && checks === before) checks = proofChecksAt(tip)
    return checks.height === tip ? checks : undefined
}

/**
 * The proof checks merge peers' requests may start. Each peer's bucket and one for all peers (key "*")
 * hold 20 tokens, refilled at 20 a second on a monotonic clock. A check takes one token from the bucket
 * for all peers and MERGE_PEER_SHARE from its peer's: one peer starts at most 5 checks at once and 5 a
 * second, all peers together 20 at once and 20 a second.
 */
export const MERGE_PEER_CHECKS_PER_SECOND = MAX_SETTLEMENT_BATCHES_PER_BLOCK
export const MERGE_PEER_CHECKS_BURST = MERGE_PEER_CHECKS_PER_SECOND
export const MERGE_PEER_SHARE = 4
const mergePeerBuckets = new Map<string, { tokens: number; at: number }>()

function takeMergePeerCheck(peer: string, now = performance.now()): boolean {
    const level = ({ tokens, at } = { tokens: MERGE_PEER_CHECKS_BURST, at: now }) =>
        Math.min(MERGE_PEER_CHECKS_BURST, tokens + ((now - at) * MERGE_PEER_CHECKS_PER_SECOND) / 1000)
    const own = level(mergePeerBuckets.get(peer)), all = level(mergePeerBuckets.get("*")), take = own >= MERGE_PEER_SHARE && all >= 1
    mergePeerBuckets.set(peer, { tokens: take ? own - MERGE_PEER_SHARE : own, at: now })
    mergePeerBuckets.set("*", { tokens: take ? all - 1 : all, at: now })
    return take
}

// eslint-disable-next-line @typescript-eslint/naming-convention
export function __resetSettlementProofChecks(): void {
    checks = proofChecksAt(-1)
    mergePeerBuckets.clear()
}

/** One key per statement and proof, whichever transaction carries them. */
function statementKey(settlement: ParsedSettlement): string {
    const text = JSON.stringify(settlement, (_key, value: unknown) =>
        typeof value === "bigint" ? value.toString() : value,
    )
    return crypto.createHash("sha256").update(text).digest("hex")
}

/**
 * Why the batch's proof keeps it out of the pool, or null. A batch a merge leaves unchecked is
 * refused, as is one judged at a stale tip (see checksAt) other than a released list's. A statement
 * already judged at this height, by a check done or still running, takes that verdict without a
 * second check. A new check a peer's merge request starts takes from the peer buckets
 * (takeMergePeerCheck); every other is counted when it starts: for the released list the batch was
 * fetched for, else for its sender at this height, in the node's own merge as well. Past
 * MAX_SETTLEMENT_BATCHES_PER_BLOCK checks, or with either bucket empty, the batch is refused
 * unchecked. The buckets apply wherever settlement admission runs: a genesis that schedules
 * l2psSettlement before the released list is refused at boot (loadForkConfig.ts). A verifier that
 * cannot judge (missing key, curve not built) refuses the batch on this node only and is logged.
 * None of these refusals is kept, so the batch is judged again when it comes back.
 */
async function proofAdmission(
    sender: string,
    hash: string,
    settlement: ParsedSettlement,
    { tip, listChecks, mergeUnchecked, mergePeer }: SettlementAdmissionContext,
): Promise<string | null> {
    if (mergeUnchecked?.has(hash)) {
        return `settlement proof was not checked: this merge carries more than ${MAX_SETTLEMENT_BATCHES_PER_BLOCK} settlement batches of its sender`
    }
    // At a stale tip a released list's batch is checked on the list's count, in a table kept nowhere.
    const current = (await checksAt(tip)) ?? (listChecks ? proofChecksAt(tip) : undefined)
    if (!current) return "settlement proof was not checked: the tip moved while the batch was judged; send it again"
    const statement = statementKey(settlement)
    const known = current.verdicts.get(statement)
    if (known !== undefined) return known
    if (!mergeUnchecked || mergePeer === undefined) {
        let counted = listChecks ?? current.senders.get(sender)
        if (!counted) current.senders.set(sender, (counted = { started: 0 }))
        if (counted.started >= MAX_SETTLEMENT_BATCHES_PER_BLOCK) {
            return listChecks
                ? `settlement proof was not checked: the released list holds more settlement batches than a block takes (${MAX_SETTLEMENT_BATCHES_PER_BLOCK})`
                : `settlement proof was not checked: this sender's batches started ${MAX_SETTLEMENT_BATCHES_PER_BLOCK} proof checks at this height`
        }
        counted.started++
    } else if (!takeMergePeerCheck(validatorKey(mergePeer))) {
        return `settlement proof was not checked: merges start at most ${MERGE_PEER_CHECKS_PER_SECOND / MERGE_PEER_SHARE} proof checks a second for each peer and ${MERGE_PEER_CHECKS_PER_SECOND} for all peers; retry later`
    }
    return startProofCheck(current, statement, sender, settlement)
}

function startProofCheck(current: ProofChecksAt, statement: string, sender: string, settlement: ParsedSettlement) {
    const verdict = settlementProofRefusal(settlement).catch((error: unknown) => {
        current.verdicts.delete(statement)
        const reason = error instanceof Error ? error.message : String(error)
        log.error(`[L2PS Settlement] Cannot check the proof of a settlement batch from ${sender}: ${reason}`)
        return `settlement proof could not be checked on this node: ${reason}`
    })
    current.verdicts.set(statement, verdict)
    if (current.verdicts.size > MAX_KEPT_PROOF_VERDICTS) current.verdicts.delete(current.verdicts.keys().next().value as string)
    return verdict
}
