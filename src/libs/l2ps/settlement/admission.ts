import * as crypto from "node:crypto"
import Chain from "@/libs/blockchain/chain"
import { StateReadError } from "@/libs/blockchain/gcr/stateReadError"
import { canonicallyOrderable } from "@/libs/consensus/v2/routines/deterministicOrder"
import { chooseSenderOverflow } from "@/libs/blockchain/mempoolLimits"
import log from "@/utilities/logger"
import { MAX_SETTLEMENT_BATCHES_PER_BLOCK } from "./blockCap"
import { producerFeeRefusal, settledTransferRefusal, tipL2PSNonces, tipStateRefusal, type TipAccounts, type TipL2PSNonces } from "./batchSeats"
import { l2psBatchSeatsActive } from "@/forks/l2psBatchSeatsGate"
import { isForkActive } from "@/forks/forkGates"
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
    /** Batches already held locally that can advance a signer's next nonce. */
    pendingBatches?: () => Promise<readonly { hash: string; content?: unknown }[]>
    pendingProjection?: (settlement: ParsedSettlement, hash: string, readNonces: TipL2PSNonces) => Promise<string | null>
    producerFeeRefusal?: typeof producerFeeRefusal
    tipNonces?: TipL2PSNonces
    /** The tip accounts the coverage and subnet-limit checks read (tests inject them). */
    tipAccounts?: TipAccounts
    /** Cached cheap-refusal verdict for this admission batch. */
    cheapRefusal?: (
        tx: { hash?: unknown; content?: unknown },
        validators: ReadonlySet<string>,
    ) => Promise<SettlementCheapResult>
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

export type SettlementCheapResult = { refusal: string | null; parsed?: ParsedSettlement; sender?: string }

const MERGE_UNCHECKED_REFUSAL = `settlement proof was not checked: this merge carries more than ${MAX_SETTLEMENT_BATCHES_PER_BLOCK} settlement batches of its sender`

/**
 * Why a settlement batch may not enter the pool, or null. Its edits and fee are judged first
 * (settlementBatchFeeRefusal). The producer is staked at the tip and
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
    if (!context.lockedCandidate && context.mergeUnchecked?.has(String(tx.hash))) {
        return MERGE_UNCHECKED_REFUSAL
    }
    const feeRefusal = await settlementBatchFeeRefusal(tx, context.tip)
    if (feeRefusal) return feeRefusal
    const checked = await (context.cheapRefusal ?? settlementCheapRefusal)(tx, validators)
    if (checked.refusal) return checked.refusal
    const { parsed, sender } = checked
    return (
        (l2psBatchSeatsActive(context.tip + 1) && !context.lockedCandidate
            ? await (context.producerFeeRefusal ?? producerFeeRefusal)(tx as never) : null) ??
        (l2psBatchSeatsActive(context.tip + 1) && !context.lockedCandidate && !context.listChecks
            ? await pendingTransferRefusal(parsed!, String(tx.hash), context.pendingBatches, context.tipNonces, context.pendingProjection)
            : null) ??
        (l2psBatchSeatsActive(context.tip + 1) && !context.lockedCandidate && !context.listChecks
            ? await tipStateRefusal(tx as never, parsed!, context.tipAccounts)
            : null) ??
        (context.lockedCandidate ? null : await proofAdmission(sender!, String(tx.hash), parsed!, context))
    )
}

/**
 * Why a settlement batch is refused before any settlement check, or null: it carries gcr_edits, or
 * under `feeBinding` at `tip` its shipped fee is not the network's (feeBindingRefusal, in the unit
 * `osDenomination` sets at `tip`, the fork state editBindingState reads). The edits are judged first,
 * since the fee rule reads them. Both entry points to the proof checks, settlementAdmissionRefusal and
 * pooledProofRefusal, run it first, as does the merge preload (loadAdmissionReads).
 */
export async function settlementBatchFeeRefusal(tx: { content?: unknown }, tip: number): Promise<string | null> {
    const edits = (tx.content as { gcr_edits?: unknown } | undefined)?.gcr_edits
    if (edits != null && !(Array.isArray(edits) && edits.length === 0)) return "l2psBatch transactions carry no gcr_edits"
    if (!isForkActive("feeBinding", tip)) return null
    // Lazy: the fee rule reaches gcr.ts, as the settlement checks do.
    const { feeBindingRefusal } = await import("@/libs/blockchain/validation/feeBinding")
    return feeBindingRefusal(tx as never, isForkActive("osDenomination", tip))
}

/** Checks that require no pending-pool or tip-account read, in admission order. */
export async function settlementCheapRefusal(
    tx: { hash?: unknown; content?: unknown }, validators: ReadonlySet<string>,
): Promise<SettlementCheapResult> {
    if (!canonicallyOrderable(tx as never)) return { refusal: "settlement batch has no sender address to order it by" }
    const content = tx.content as { from?: unknown; from_ed25519_address: string }
    if (typeof content.from !== "string" || validatorKey(content.from) !== validatorKey(content.from_ed25519_address))
        return { refusal: "settlement batch is ordered under a key other than its signer's" }
    const sender = validatorKey(content.from)
    if (!validators.has(sender)) return { refusal: "settlement batch is not signed by a validator staked at the tip" }
    const parsed = parseSettlement(tx as never)
    if (parsed.ok === false) return { refusal: parsed.reason }
    const refusal = (
        settlementFeeRefusal(parsed.value, await nativeTransferFeeOs()) ??
        settlementFeeCreditRefusal(parsed.value) ??
        settlementSignatureRefusal(parsed.value, settlementChainId(), true)
    )
    return { refusal, parsed: parsed.value, sender }
}

async function pendingTransferRefusal(
    settlement: ParsedSettlement,
    hash: string,
    readPending?: () => Promise<readonly { hash: string; content?: unknown }[]>,
    readNonces: TipL2PSNonces = tipL2PSNonces,
    pendingProjection?: SettlementAdmissionContext["pendingProjection"],
): Promise<string | null> {
    const nonces = await readNonces([...new Set(settlement.transfers.map(t => t.signer))], settlement.l2psUid)
    const done = settlement.transfers.find(t => t.nonce <= (nonces.get(t.signer) ?? 0n))
    if (done) return `transfer nonce ${done.nonce} of ${done.signer} is already settled in subnet ${settlement.l2psUid}`
    const tipRefusal = await settledTransferRefusal(settlement, async () => nonces)
    if (tipRefusal === null || (!readPending && !pendingProjection)) return tipRefusal
    return pendingProjection ? pendingProjection(settlement, hash, readNonces)
        : createPendingProjection(readPending!).refusal(settlement, hash, readNonces)
}

export function createPendingProjection(
    readPending: () => Promise<readonly { hash: string; content?: unknown }[]>,
    parse: typeof parseSettlement = parseSettlement,
) {
    type Batch = { hash: string; value: ParsedSettlement }
    let rows: Promise<{ bySubnet: Map<string, Batch[]>; hashes: Set<string> }> | undefined
    const projected = new Map<string, { nonces: Map<string, bigint>; remaining: Batch[]; seen: number }>()
    const added: Batch[] = []
    const load = () => (rows ??= (async () => {
        const bySubnet = new Map<string, Batch[]>()
        const hashes = new Set<string>()
        for (const tx of await readPending()) {
            hashes.add(tx.hash)
            const parsed = parse(tx as never)
            if (!parsed.ok) continue
            const list = bySubnet.get(parsed.value.l2psUid) ?? []
            list.push({ hash: tx.hash, value: parsed.value })
            bySubnet.set(parsed.value.l2psUid, list)
        }
        return { bySubnet, hashes }
    })())
    const advance = async (state: { nonces: Map<string, bigint>; remaining: Batch[] }) => {
        for (let changed = true; changed;) {
            changed = false
            for (let i = 0; i < state.remaining.length; i++) {
                const batch = state.remaining[i]
                if (await settledTransferRefusal(batch.value, async () => state.nonces)) continue
                for (const transfer of batch.value.transfers) state.nonces.set(transfer.signer, transfer.nonce)
                state.remaining.splice(i--, 1)
                changed = true
            }
        }
    }
    return {
        addAccepted(tx: { hash: string; content?: unknown }) {
            const parsed = parse(tx as never)
            if (parsed.ok) added.push({ hash: tx.hash, value: parsed.value })
        },
        async refusal(settlement: ParsedSettlement, hash: string, readNonces: TipL2PSNonces): Promise<string | null> {
            const { bySubnet, hashes } = await load()
            let state = projected.get(settlement.l2psUid)
            // Exclude a re-received row from its own nonce projection.
            const ownRow = hashes.has(hash)
            if (!state || ownRow) {
                const extra = added.filter(b => b.value.l2psUid === settlement.l2psUid && !hashes.has(b.hash))
                const all = [...(bySubnet.get(settlement.l2psUid) ?? []), ...extra].filter(b => b.hash !== hash)
                const signers = [...new Set([...all, { value: settlement }].flatMap(b => b.value.transfers.map(t => t.signer)))]
                state = { nonces: await readNonces(signers, settlement.l2psUid), remaining: all, seen: added.length }
                await advance(state)
                if (!ownRow) projected.set(settlement.l2psUid, state)
            } else {
                const extra = added.slice(state.seen).filter(b => b.value.l2psUid === settlement.l2psUid && !hashes.has(b.hash))
                const missing = [...new Set([...extra, { value: settlement }].flatMap(b => b.value.transfers.map(t => t.signer)))]
                    .filter(s => !state!.nonces.has(s))
                if (missing.length) for (const [s, n] of await readNonces(missing, settlement.l2psUid)) state.nonces.set(s, n)
                state.remaining.push(...extra)
                state.seen = added.length
                if (extra.length) await advance(state)
            }
            return settledTransferRefusal(settlement, async () => state!.nonces)
        },
    }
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
 * cannot be checked on this node. Its edits and fee are judged first (settlementBatchFeeRefusal).
 * Judged at a tip checksAt finds stale, it throws a StateReadError.
 */
export async function pooledProofRefusal(tx: { content?: unknown }, tip: number): Promise<string | null> {
    const feeRefusal = await settlementBatchFeeRefusal(tx, tip)
    if (feeRefusal) return feeRefusal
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
 * The verdict on each statement whose proof was checked at one tip height, the proof checks each
 * sender's batches started there, the senders one of whose proofs failed there, and each sender's
 * last new check (see proofAdmission). The table is replaced only for the live tip: a call judged at a tip
 * that is neither the table's nor the live one starts no check and keeps nothing. At most
 * MAX_KEPT_PROOF_VERDICTS verdicts are kept, the oldest dropped first: a statement dropped that comes
 * back is checked, and counted, again, as any new check is.
 */
let checks = proofChecksAt(-1)

function proofChecksAt(height: number) {
    return {
        height,
        verdicts: new Map<string, Promise<string | null>>(),
        senders: new Map<string, ProofChecks>(),
        failed: new Set<string>(),
        running: new Map<string, Promise<string | null>>(),
    }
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
 * second, all peers together 20 at once and 20 a second. MERGE_PEER_RESERVED tokens of the all-peers
 * bucket are reserved for peers with an unused per-peer reserved check (MERGE_PEER_RESERVED_PER_PEER
 * a second). Every check a peer starts spends its reserved check, so the reserve keeps a check for a
 * peer only while fewer than MERGE_PEER_CHECKS_PER_SECOND / MERGE_PEER_RESERVED_PER_PEER peers spend
 * theirs.
 */
export const MERGE_PEER_CHECKS_PER_SECOND = MAX_SETTLEMENT_BATCHES_PER_BLOCK
export const MERGE_PEER_CHECKS_BURST = MERGE_PEER_CHECKS_PER_SECOND
export const MERGE_PEER_SHARE = 4
export const MERGE_PEER_RESERVED = MERGE_PEER_CHECKS_BURST / MERGE_PEER_SHARE
export const MERGE_PEER_RESERVED_PER_PEER = 1
const mergePeerBuckets = new Map<string, { tokens: number; reserved?: number; at: number }>()

function takeMergePeerCheck(peer: string, now = performance.now()): boolean {
    const level = ({ tokens, at } = { tokens: MERGE_PEER_CHECKS_BURST, at: now }) =>
        Math.min(MERGE_PEER_CHECKS_BURST, tokens + ((now - at) * MERGE_PEER_CHECKS_PER_SECOND) / 1000)
    const prev = mergePeerBuckets.get(peer)
    const own = level(prev)
    const reserved = prev
        ? Math.min(
            MERGE_PEER_RESERVED_PER_PEER,
            (prev.reserved ?? MERGE_PEER_RESERVED_PER_PEER) +
                ((now - prev.at) * MERGE_PEER_RESERVED_PER_PEER) / 1000,
        )
        : MERGE_PEER_RESERVED_PER_PEER
    const all = level(mergePeerBuckets.get("*"))
    const take =
        own >= MERGE_PEER_SHARE &&
        (all >= MERGE_PEER_RESERVED + 1 || (all >= 1 && reserved >= 1))
    mergePeerBuckets.set(peer, {
        tokens: take ? own - MERGE_PEER_SHARE : own,
        reserved: take ? Math.max(0, reserved - 1) : reserved,
        at: now,
    })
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
 * A sender's new checks, other than a released list's, start in turn, each once the one before it
 * is judged; once one of them finds its proof fails at this height, the sender's further new
 * statements there are refused unchecked, before they are counted or take from a bucket.
 * None of these refusals is kept, so the batch is judged again when it comes back.
 */
async function proofAdmission(
    sender: string,
    hash: string,
    settlement: ParsedSettlement,
    { tip, listChecks, mergeUnchecked, mergePeer }: SettlementAdmissionContext,
): Promise<string | null> {
    if (mergeUnchecked?.has(hash)) {
        return MERGE_UNCHECKED_REFUSAL
    }
    // At a stale tip a released list's batch is checked on the list's count, in a table kept nowhere.
    const current = (await checksAt(tip)) ?? (listChecks ? proofChecksAt(tip) : undefined)
    if (!current) return TIP_MOVED
    const statement = statementKey(settlement)
    const known = current.verdicts.get(statement)
    if (known !== undefined) return known
    const start = () => {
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
        return startProofCheck(current, statement, sender, settlement, !listChecks)
    }
    if (listChecks) return start()
    const next = async () =>
        checks !== current ? TIP_MOVED
            : current.failed.has(sender) ? SENDER_FAILED
                : (current.verdicts.get(statement) ?? start())
    const prior = current.running.get(sender)
    const verdict = prior !== undefined ? prior.then(next, next) : next()
    current.running.set(sender, verdict)
    return verdict
}

const TIP_MOVED = "settlement proof was not checked: the tip moved while the batch was judged; send it again"
const SENDER_FAILED = "settlement proof was not checked: a proof of this sender's failed at this height"

/** A new check of the statement's proof; with `fence`, a proof that fails fences its sender (see proofAdmission). */
function startProofCheck(current: ProofChecksAt, statement: string, sender: string, settlement: ParsedSettlement, fence = false) {
    const verdict = settlementProofRefusal(settlement).then(refusal => {
        if (fence && refusal !== null) current.failed.add(sender)
        return refusal
    }, (error: unknown) => {
        current.verdicts.delete(statement)
        const reason = error instanceof Error ? error.message : String(error)
        log.error(`[L2PS Settlement] Cannot check the proof of a settlement batch from ${sender}: ${reason}`)
        return `settlement proof could not be checked on this node: ${reason}`
    })
    current.verdicts.set(statement, verdict)
    if (current.verdicts.size > MAX_KEPT_PROOF_VERDICTS) current.verdicts.delete(current.verdicts.keys().next().value as string)
    return verdict
}
