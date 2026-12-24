/* LICENSE

© 2026 by KyneSys Labs, licensed under CC BY-NC-ND 4.0

Full license text: https://creativecommons.org/licenses/by-nc-nd/4.0/legalcode
Human readable license: https://creativecommons.org/licenses/by-nc-nd/4.0/

KyneSys Labs: https://www.kynesys.xyz/

*/

import type { GCREdit, Transaction } from "@kynesyslabs/demosdk/types"

import { isForkActive } from "@/forks/forkGates"
import { tlsnVerifiedParams } from "@/forks/tlsnVerifiedGate"
import { TLSN_REQUEST_TTL_BLOCKS, TLSN_TOKEN_ID, tlsnRequestOf, tlsnRequestRefusal } from "@/libs/tlsnotary/onchainRequests"
import { canonicallyOrderable, compareTxDeterministic } from "@/libs/consensus/v2/routines/deterministicOrder"
import { senderOf as turnSenderOf, takeTurns } from "@/libs/consensus/v2/routines/blockCaps"
import { grantedChecks, type PresentationGrant } from "@/libs/tlsnotary/presentationGate"
import { TLSN_PRESENTATION_CHECKS_PER_BLOCK, TLSN_REFUSED_BROADCASTS_KEPT } from "@/utilities/constants"
import { keptRefusal, startBroadcastCheck, type KeptRefusal, type StorePass } from "@/libs/tlsnotary/broadcastChecks"
import * as tlsnChainReads from "@/libs/tlsnotary/tlsnChainReads"
import { decodeStoredProof, verifyStoredPresentation } from "@/libs/tlsnotary/storedPresentation"
import { TlsnVerifierUnavailableAtApplyError } from "@/libs/tlsnotary/verifiedIdentity"
import { TlsnVerifierUnavailableError } from "@/libs/tlsnotary/wasmVerifier"
import { getSharedState } from "@/utilities/sharedState"
import { applyTime } from "./applyTime"
import { normalizePubkey } from "./normalizePubkey"
import { StateReadError } from "./stateReadError"

/**
 * The state a native `tlsn_request` or `tlsn_store` changes under
 * `tlsnVerified`, as `tlsnotary` edits the node derives from the signed body
 * and the block, never edits the client ships. The SDK builds only the burn,
 * so the signed edits and their binding are unchanged; like a fee credit,
 * the derived edit exists only in the copy the block applies.
 *
 * A request writes its token row; a store whose presentation verifies fills
 * in the proof of the sender's own pending, unexpired token. Rollback
 * derives the same edits from the body, so a reverted block undoes them.
 */

/** Writes the token of a `tlsn_request`. */
export interface GCREditTlsnRequest {
    type: "tlsnotary"
    operation: "request"
    account: string
    txhash: string
    isRollback: boolean
    data: {
        tokenId: string
        domain: string
        requestHeight: number
        expiresAtHeight: number
    }
}

/** Stores a verified presentation on the token a `tlsn_store` names. */
export interface GCREditTlsnVerifiedStore {
    type: "tlsnotary"
    operation: "verifiedStore"
    account: string
    txhash: string
    isRollback: boolean
    data: {
        tokenId: string
        proof: string
        storageType: "onchain"
        attestationId: string
        serverName: string
        attestedTimeSec: number
        storedAtHeight: number
    }
}

export type GCREditTlsnDerived = GCREditTlsnRequest | GCREditTlsnVerifiedStore

// Identity, not a field: a field could be shipped by a client to pass as
// node-derived, an object the node built itself cannot.
const derived = new WeakSet<object>()

/** Longest URL a request may name; the token keeps only its host. */
const MAX_REQUEST_URL_CHARS = 2048

/** Whether `tlsnVerified` governs TLSNotary transactions applied on this node's tip. */
export function tlsnVerifiedAtTip(): boolean {
    return isForkActive("tlsnVerified", getSharedState.lastBlockNumber ?? 0)
}

/** Whether `edit` is one the node derived, not one a transaction shipped. */
export function isNodeDerivedTlsnEdit(edit: unknown): boolean {
    return typeof edit === "object" && edit !== null && derived.has(edit)
}

/**
 * Why `tx` is refused for shipping its own `tlsnotary` edit under
 * `tlsnVerified`, or null. Only the node writes the table under the fork.
 */
export function shippedTlsnEditRefusal(tx: Pick<Transaction, "content">): string | null {
    const edits = tx.content?.gcr_edits
    if (!Array.isArray(edits)) return null
    const shipped = edits.some(
        e => (e as { type?: unknown })?.type === "tlsnotary" && !isNodeDerivedTlsnEdit(e),
    )
    return shipped ? "a tlsnotary edit is derived by the node, never shipped (tlsnVerified)" : null
}

/** The host a request URL locks its token to, or null when it names none over https. */
export function tlsnRequestDomain(url: unknown): string | null {
    if (typeof url !== "string" || url.length === 0 || url.length > MAX_REQUEST_URL_CHARS) return null
    let parsed: URL
    try {
        parsed = new URL(url)
    } catch {
        return null
    }
    if (parsed.protocol !== "https:" || parsed.hostname.length === 0) return null
    return parsed.hostname.toLowerCase()
}

type NativeView = { nativeOperation?: unknown; args?: unknown }

function nativeOf(tx: Transaction): { operation: string; args: unknown[] } | null {
    if ((tx.content?.type as string) !== "native" || !Array.isArray(tx.content.data)) return null
    const payload = tx.content.data[1] as NativeView | undefined
    const operation = payload?.nativeOperation
    if (operation !== "tlsn_request" && operation !== "tlsn_store") return null
    return { operation, args: Array.isArray(payload?.args) ? payload.args : [] }
}

/**
 * Why apply refuses a native TLSNotary transaction for its arguments alone,
 * or null: the checks that need neither chain state nor the verifier, in the
 * order apply runs them. Admission runs them too, on every path, so a
 * transaction apply would only store as failed never enters the pool.
 */
export function tlsnArgsRefusal(tx: Transaction): string | null {
    const native = nativeOf(tx)
    if (!native) return null
    if (native.operation === "tlsn_request") {
        return tlsnRequestDomain(native.args[0]) === null ? "tlsn_request needs an https URL with a host" : null
    }
    const [tokenId, proof, storageType] = native.args
    if (typeof tokenId !== "string" || !TLSN_TOKEN_ID.test(tokenId)) {
        return "tlsn_store must name a tlsn_request tx hash"
    }
    if (storageType !== "onchain") {
        return `tlsn_store storage "${String(storageType)}" is refused; only onchain is stored`
    }
    if (typeof proof !== "string") return "tlsn_store carries no proof"
    return null
}

function senderOf(tx: Transaction): string {
    return normalizePubkey(
        (tx.content.from_ed25519_address || tx.content.from) as string,
    )
}

function mark<T extends GCREditTlsnDerived>(edit: T): T {
    derived.add(edit)
    return edit
}

/** Whether `tx` is a native `tlsn_store` transaction. */
export function isTlsnStore(tx: Transaction): boolean {
    return nativeOf(tx)?.operation === "tlsn_store"
}

export interface TlsnTransitionContext {
    /** Height of the block the transactions apply in. */
    height: number
    isRollback: boolean
    /** Called once per transaction that cannot apply under the fork; it joins the block's refused set. `kept`: admission only. */
    refuse: (tx: Transaction, reason: string, kept?: KeptRefusal) => void
    passed?: StorePass // admission only: the pass the one store admitted holds at the tip (broadcastChecks)
    /** The checks the block granted its transactions (`tlsnProofBudget`); none at admission. */
    grant?: PresentationGrant
    /** Block time in unix seconds; defaults to `applyTime()`. */
    blockTimeSec?: number
    /** Admission only: upper-bound clock for future-skew checks; defaults to `blockTimeSec`. */
    futureTimeSec?: number
    /** Rebuild only: defer freshness checks to block apply's consensus timestamp. */
    deferFreshness?: boolean
}

/**
 * Whether the identity routines apply `edit` as a TLSN link, which judges
 * one presentation: an identity edit whose context and operation make
 * "tlsnadd" (GCRIdentityRoutines.apply).
 */
export function appliesAsTlsnLink(edit: unknown): boolean {
    const { type, context, operation } = (edit ?? {}) as { type?: unknown; context?: unknown; operation?: unknown }
    return type === "identity" && String(context) + String(operation) === "tlsnadd"
}

/** Pure argument check for native `tlsn_request`/`tlsn_store` under `tlsnVerified` at `tip`. */
export function tlsnArgumentsRefusal(tx: Transaction, tip = getSharedState.lastBlockNumber ?? 0): string | null {
    if (!isForkActive("tlsnVerified", tip)) return null
    const native = nativeOf(tx)
    if (!native) return null
    if (native.operation === "tlsn_request") {
        return tlsnRequestDomain(native.args[0]) === null ? "tlsn_request needs an https URL with a host" : null
    }
    const [tokenId, proof, storageType] = native.args
    if (typeof tokenId !== "string" || !TLSN_TOKEN_ID.test(tokenId)) return "tlsn_store must name a tlsn_request tx hash"
    if (storageType !== "onchain") return `tlsn_store storage "${String(storageType)}" is refused; only onchain is stored`
    if (typeof proof !== "string") return "tlsn_store carries no proof"
    const params = tlsnVerifiedParams(tip)
    if (!params) return null
    const decoded = decodeStoredProof(proof, params.maxPresentationBytes)
    return decoded.ok === false ? decoded.reason : null
}

/** How many presentations a block's apply can judge for `tx`: its store's and its TLSN links'. */
export function presentationsOf(tx: Transaction, tip: number): number {
    const edits: unknown[] = Array.isArray(tx.content?.gcr_edits) ? tx.content.gcr_edits : []
    const store =
        nativeOf(tx)?.operation === "tlsn_store" &&
        (!isForkActive("tlsnRefusalAccounting", tip) || tlsnArgumentsRefusal(tx, tip) === null)
            ? 1 : 0
    return store + edits.filter(appliesAsTlsnLink).length
}

/**
 * The presentation checks block `height` grants its transactions under
 * `tlsnProofBudget`, by tx hash. Senders take turns, one transaction per
 * turn in block order, in an order drawn per block from the height
 * (takeTurns). A transaction gets all the checks it can use or none, a
 * sender whose next transaction does not fit what is left gets no more, and
 * the block grants at most TLSN_PRESENTATION_CHECKS_PER_BLOCK; under
 * tlsnRefusalAccounting each sender's stores before its first identity link take
 * their turns before the links. Depends only on `txs`, their order and the height, so every node
 * grants the same.
 */
export function grantPresentationChecks(txs: readonly Transaction[], height: number): PresentationGrant {
    const tip = height - 1
    const need = new Map<Transaction, number>()
    for (const tx of txs) {
        const count = presentationsOf(tx, tip)
        // A sender the canonical order cannot place gets no turn.
        if (count > 0 && canonicallyOrderable(tx)) need.set(tx, count)
    }
    const grant: PresentationGrant = new Map()
    const needing = [...need.keys()]
    // Under tlsnRefusalAccounting the stores, which pay, take their turns
    // first and the identity links, which are free, share what is left: a
    // free link with a bad proof never makes a paying store fail. A sender's
    // stores after its first link wait with that link, in nonce order: a
    // store granted ahead of its sender's earlier link could never run.
    const phases = isForkActive("tlsnRefusalAccounting", tip)
        ? storesBeforeLinks(needing)
        : [needing]
    let left = TLSN_PRESENTATION_CHECKS_PER_BLOCK
    // A sender stopped in one phase takes no turn in the next, as takeTurns
    // stops it within a phase.
    const stopped = new Set<string>()
    for (const phase of phases) {
        const open = phase.filter(tx => !stopped.has(turnSenderOf(tx)))
        const taken = takeTurns(open, height, tx => need.get(tx), left)
        for (const tx of open) {
            if (!taken.has(tx)) { stopped.add(turnSenderOf(tx)); continue }
            grant.set(tx.hash, { used: 0, limit: need.get(tx) })
            left -= need.get(tx)
        }
    }
    return grant
}

/**
 * `needing` (block order) split in two phases: each sender's stores before
 * its first other transaction, then the rest.
 */
function storesBeforeLinks(needing: readonly Transaction[]): [Transaction[], Transaction[]] {
    const first: Transaction[] = []
    const rest: Transaction[] = []
    const linked = new Set<string>()
    for (const tx of needing) {
        const sender = turnSenderOf(tx)
        if (nativeOf(tx)?.operation === "tlsn_store" && !linked.has(sender)) {
            first.push(tx)
        } else {
            linked.add(sender)
            rest.push(tx)
        }
    }
    return [first, rest]
}

/**
 * The derived edit of each TLSNotary transaction of `txs`, by tx hash. The
 * checks that need no chain state run here, once per block, and a
 * transaction that fails one is refused: it is included as failed with no
 * edits, as a refused settlement is. Those that need the token row run when
 * the edit applies. Empty unless `tlsnVerified` is active at the tip.
 *
 * Throws TlsnVerifierUnavailableAtApplyError, a StateReadError, when a
 * presentation cannot be judged on this node (the verifier is missing, is
 * not the one the chain pins, or cannot run): the block must not apply here
 * rather than fail the transaction on this node alone.
 */
export function prepareTlsnTransitions(
    txs: Transaction[],
    ctx: TlsnTransitionContext,
): Map<string, GCREditTlsnDerived> {
    const prepared = new Map<string, GCREditTlsnDerived>()
    if (!tlsnVerifiedAtTip()) return prepared
    const tip = getSharedState.lastBlockNumber ?? 0
    // The block's time at apply; at admission the wall clock stands in for
    // the time of the block the transaction will land in.
    const blockTimeSec = ctx.blockTimeSec ?? Math.floor(applyTime().getTime() / 1000)

    for (const tx of txs) {
        const native = nativeOf(tx)
        if (!native) continue
        const account = senderOf(tx)
        const argsRefusal = ctx.isRollback ? null : tlsnArgsRefusal(tx)
        if (argsRefusal !== null) {
            ctx.refuse(tx, argsRefusal)
            continue
        }

        if (native.operation === "tlsn_request") {
            const domain = tlsnRequestDomain(native.args[0])
            if (domain === null) continue // a rollback of a refused request
            prepared.set(
                tx.hash,
                mark({
                    type: "tlsnotary",
                    operation: "request",
                    account,
                    txhash: tx.hash,
                    isRollback: false,
                    data: {
                        tokenId: tx.hash,
                        domain,
                        requestHeight: ctx.height,
                        expiresAtHeight: ctx.height + TLSN_REQUEST_TTL_BLOCKS,
                    },
                }),
            )
            continue
        }

        const [tokenId, proof] = native.args as [string, string]
        if (ctx.isRollback) {
            // A refused store wrote no row: nothing to undo
            if (typeof tokenId !== "string" || !TLSN_TOKEN_ID.test(tokenId)) continue
            // Undone from the row the store wrote, which this edit names.
            prepared.set(tx.hash, mark(storeEdit(account, tx.hash, tokenId, null, ctx.height)))
            continue
        }
        let verdict: ReturnType<typeof verifyStoredPresentation>
        try {
            verdict = verifyStoredPresentation({
                proof,
                sender: account,
                requestTxHash: tokenId,
                tip,
                blockTimeSec,
                futureTimeSec: ctx.futureTimeSec,
                deferFreshness: ctx.deferFreshness,
                checks: grantedChecks(ctx.grant, tx.hash),
                passed: ctx.passed,
            })
        } catch (error) {
            // A StateReadError: consensus sits the round out instead of
            // failing the store on this node alone.
            if (error instanceof TlsnVerifierUnavailableError) {
                throw new TlsnVerifierUnavailableAtApplyError(error.message)
            }
            throw error
        }
        if (verdict.ok === false) {
            ctx.refuse(tx, `tlsn_store presentation refused: ${verdict.reason}`, keptRefusal(verdict, blockTimeSec))
            continue
        }
        prepared.set(tx.hash, mark(storeEdit(account, tx.hash, tokenId, verdict, ctx.height)))
    }
    return prepared
}

function storeEdit(
    account: string,
    txhash: string,
    tokenId: string,
    facts: { attestationId: string; serverName: string; attestedTimeSec: number; canonicalProof: string } | null,
    height: number,
): GCREditTlsnVerifiedStore {
    return {
        type: "tlsnotary",
        operation: "verifiedStore",
        account,
        txhash,
        isRollback: false,
        data: {
            tokenId,
            proof: facts?.canonicalProof ?? "",
            storageType: "onchain",
            attestationId: facts?.attestationId ?? "",
            serverName: facts?.serverName ?? "",
            attestedTimeSec: facts?.attestedTimeSec ?? 0,
            storedAtHeight: height,
        },
    }
}

function withEdits(tx: Transaction, edits: GCREdit[]): Transaction {
    return Object.assign(Object.create(Object.getPrototypeOf(tx)), tx, {
        content: { ...tx.content, gcr_edits: edits },
    }) as Transaction
}

/** The copy of `tx` the block applies: its edits, then the derived one. */
export function withTlsnEdit(tx: Transaction, edit: GCREditTlsnDerived | undefined): Transaction {
    if (!edit) return tx
    return withEdits(tx, [...(tx.content.gcr_edits ?? []), edit as unknown as GCREdit])
}

/** `tx` without the edits the node derived: the set its signer is bound to. */
export function withoutNodeDerivedTlsnEdits(tx: Transaction): Transaction {
    const edits = tx.content?.gcr_edits
    if (!Array.isArray(edits) || !edits.some(isNodeDerivedTlsnEdit)) return tx
    return withEdits(tx, edits.filter(e => !isNodeDerivedTlsnEdit(e)))
}

/**
 * Admission of one transaction under `tlsnVerified`: the copy to simulate,
 * with its derived edit, or why it is refused. The simulation then judges
 * the token row as the block would. A verifier that cannot run here refuses
 * the transaction at this node only, which is safe: nothing is admitted.
 * The edit is derived from `tx` as received and appended to `onto`, the
 * copy the block applies before it (its derived fee edits).
 * Called only for broadcasts: a store's check is one broadcasts share, its pass at the tip reused (tlsnotary/broadcastChecks).
 */
export function tlsnAdmissionCopy(
    tx: Transaction,
    onto: Transaction = tx,
): { ok: true; tx: Transaction } | { ok: false; reason: string; retryable?: boolean } {
    const native = tlsnVerifiedAtTip() ? nativeOf(tx) : null
    if (!native) return { ok: true, tx: onto }
    const check = native.operation === "tlsn_store" ? startBroadcastCheck(tx) : null
    if (check?.ok === false) {
        return { ok: false, reason: check.reason, ...(check.retryable ? { retryable: true } : {}) }
    }
    const refusal: { reason?: string; kept?: KeptRefusal } = {}
    let prepared: Map<string, GCREditTlsnDerived>
    try {
        prepared = prepareTlsnTransitions([tx], {
            height: (getSharedState.lastBlockNumber ?? 0) + 1,
            isRollback: false,
            passed: check?.passed?.facts,
            refuse: (_, why, kept) => {
                refusal.reason = why
                refusal.kept = kept
            },
        })
    } catch (error) {
        check?.end()
        return { ok: false, reason: `the TLSNotary verifier cannot run on this node: ${error instanceof Error ? error.message : String(error)}` }
    }
    const d = (prepared.get(tx.hash) as GCREditTlsnVerifiedStore | undefined)?.data // a store's facts, kept without its proof
    check?.end(refusal.reason === undefined ? "passed" : refusal.kept, d && { attestationId: d.attestationId, serverName: d.serverName, attestedTimeSec: d.attestedTimeSec })
    if (refusal.reason !== undefined) return { ok: false, reason: refusal.reason }
    return { ok: true, tx: withTlsnEdit(onto, prepared.get(tx.hash)) }
}

/** Like `tlsnArgumentsRefusal`, converting a missing `tlsnVerified` payload throw into a refusal string. */
export function safeTlsnArgumentsRefusal(
    tx: Transaction,
    tip = getSharedState.lastBlockNumber ?? 0,
): string | null {
    try {
        return tlsnArgumentsRefusal(tx, tip)
    } catch (error) {
        return `the tlsnVerified payload is unavailable at this height: ${error instanceof Error ? error.message : String(error)}`
    }
}

export const TLSN_MERGE_PEER_CHECKS_PER_SECOND = TLSN_PRESENTATION_CHECKS_PER_BLOCK
export const TLSN_MERGE_PEER_SHARE = 4
export const TLSN_MERGE_REPLY_SOURCE_REFUSED_LIMIT = 2
type PeerLimiter = { peers: Map<string, { tokens: number; at: number }>; all?: { tokens: number; at: number } }
const mergePermanentRefused = new Map<string, string>()
const mergeTipRefused = new Map<string, string>()
const mergeTipPassed = new Map<string, StorePass>()
const mergeLimiter: PeerLimiter = { peers: new Map() }
const gossipLimiter: PeerLimiter = { peers: new Map() }
let mergeRecordTip = -1

function keepBounded<V>(map: Map<string, V>, key: string, value: V): void {
    map.set(key, value)
    if (map.size > TLSN_REFUSED_BROADCASTS_KEPT) map.delete(map.keys().next().value as string)
}

function takeTlsnCheck(state: PeerLimiter, peer?: string, now = performance.now()): boolean {
    const burst = TLSN_MERGE_PEER_CHECKS_PER_SECOND
    const level = ({ tokens, at } = { tokens: burst, at: now }) =>
        Math.min(burst, tokens + ((now - at) * burst) / 1000)
    const all = level(state.all)
    const key = peer?.toLowerCase().replace(/^0x/, "")
    const own = key ? level(state.peers.get(key)) : burst
    const take = own >= TLSN_MERGE_PEER_SHARE && all >= 1
    if (key) keepBounded(state.peers, key, { tokens: take ? own - TLSN_MERGE_PEER_SHARE : own, at: now })
    state.all = { tokens: take ? all - 1 : all, at: now }
    return take
}

// eslint-disable-next-line @typescript-eslint/naming-convention
export function __resetTlsnMergeChecks(): void {
    mergePermanentRefused.clear(); mergeTipRefused.clear(); mergeTipPassed.clear()
    mergeLimiter.peers.clear(); mergeLimiter.all = undefined
    gossipLimiter.peers.clear(); gossipLimiter.all = undefined
    mergeRecordTip = -1
}

/** Deterministic sender-fair order for checking `tlsn_store` transactions in a merge batch. */
export function orderTlsnMergeStores(txs: readonly Transaction[], nextHeight: number): Transaction[] {
    const orderable = txs.filter(canonicallyOrderable).sort(compareTxDeterministic)
    return [...takeTurns(orderable, nextHeight, () => 1, orderable.length), ...txs.filter(tx => !canonicallyOrderable(tx))]
}

async function tlsnStoreTokenPreRefusal(tx: Transaction, nextHeight: number): Promise<{ ok: true; domain: string } | { ok: false; reason: string }> {
    const request = tlsnRequestOf(await tlsnChainReads.findTlsnRequest(nativeOf(tx)!.args[0] as string))
    const refusal = tlsnRequestRefusal(request, { sender: senderOf(tx), height: nextHeight, pendingOnly: true })
    return refusal !== null ? { ok: false, reason: `tlsn_store token refused: ${refusal}` } : { ok: true, domain: request!.domain }
}

async function tlsnStorePostVerifyRefusal(facts: Pick<StorePass, "serverName" | "attestationId">, expectedDomain: string): Promise<string | null> {
    if (facts.serverName.toLowerCase() !== expectedDomain) return "tlsn_store token refused: DOMAIN_MISMATCH"
    return (await tlsnChainReads.findTlsnAttestation(facts.attestationId)) ? `tlsn_store attestation ${facts.attestationId} is already stored` : null
}

async function resolveTipTimeSec(tipTime?: { value?: number }): Promise<number> {
    if (tipTime?.value !== undefined) return tipTime.value
    const tipSec = await tlsnChainReads.tipBlockTimestampSec()
    if (tipTime) tipTime.value = tipSec
    return tipSec
}

function runStorePrepare(
    tx: Transaction,
    ctx: Omit<TlsnTransitionContext, "isRollback" | "refuse">,
): { ok: true; facts?: StorePass } | { ok: false; reason: string; kept?: KeptRefusal } {
    const refusal: { reason?: string; kept?: KeptRefusal } = {}
    let prepared: Map<string, GCREditTlsnDerived>
    try {
        prepared = prepareTlsnTransitions([tx], {
            ...ctx, isRollback: false,
            refuse: (_, why, kept) => { refusal.reason = why; refusal.kept = kept },
        })
    } catch (error) {
        return { ok: false, reason: `the TLSNotary verifier cannot run on this node: ${error instanceof Error ? error.message : String(error)}` }
    }
    if (refusal.reason !== undefined) return { ok: false, reason: refusal.reason, kept: refusal.kept }
    const d = (prepared.get(tx.hash) as GCREditTlsnVerifiedStore | undefined)?.data
    return { ok: true, facts: ctx.passed ?? (d && { attestationId: d.attestationId, serverName: d.serverName, attestedTimeSec: d.attestedTimeSec }) }
}

/** Why a gossiped native `tlsn_request` or `tlsn_store` is refused under `tlsnVerified` at `tip`, or null. */
export async function tlsnGossipRefusal(tx: Transaction, tip = getSharedState.lastBlockNumber ?? 0, publisher?: string): Promise<string | null> {
    if (!isForkActive("tlsnVerified", tip)) return null
    const argRefusal = safeTlsnArgumentsRefusal(tx, tip)
    if (argRefusal !== null || !isTlsnStore(tx)) return argRefusal
    const check = startBroadcastCheck(tx)
    if (check.ok === false) return check.reason
    let endRefusal: KeptRefusal | "passed" | undefined
    let endFacts: StorePass | undefined
    try {
        let token: Awaited<ReturnType<typeof tlsnStoreTokenPreRefusal>>
        try { token = await tlsnStoreTokenPreRefusal(tx, tip + 1) } catch (error) {
            if (error instanceof StateReadError) return "failed to read TLSNotary request state"
            throw error
        }
        if (token.ok === false) return token.reason
        if (!check.passed && !takeTlsnCheck(gossipLimiter, publisher)) {
            return "tlsn_store presentation was not checked: gossip verification rate limit reached"
        }
        const prepared = runStorePrepare(tx, { height: tip + 1, passed: check.passed?.facts })
        if (prepared.ok === false) { endRefusal = prepared.kept; return prepared.reason }
        if (!prepared.facts) { endRefusal = "passed"; return null }
        let postRefusal: string | null
        try { postRefusal = await tlsnStorePostVerifyRefusal(prepared.facts, token.domain) } catch (error) {
            if (error instanceof StateReadError) return "failed to read TLSNotary attestation state"
            throw error
        }
        if (postRefusal !== null) { endRefusal = "afterVerify"; return postRefusal }
        endRefusal = "passed"; endFacts = prepared.facts
        return null
    } finally { check.end(endRefusal, endFacts) }
}

export interface TlsnMergeRefusalOptions {
    lockedCandidate?: boolean; rebuild?: boolean; blockTimeSec?: number; mergePeer?: string
    freshBudget?: { remaining: number }; replySourceBudget?: { remaining: number }; tipTime?: { value?: number }
}

/** Why a native `tlsn_request` or `tlsn_store` entering through merge or pool rebuild is refused under `tlsnVerified`, or null. */
export async function tlsnMergeRefusal(tx: Transaction, options: TlsnMergeRefusalOptions = {}): Promise<string | null> {
    if (options.lockedCandidate) return null
    const tip = getSharedState.lastBlockNumber ?? 0
    const argRefusal = safeTlsnArgumentsRefusal(tx, tip)
    if (argRefusal !== null || !tlsnVerifiedAtTip() || !isTlsnStore(tx)) return argRefusal
    const permanent = mergePermanentRefused.get(tx.hash)
    if (permanent !== undefined) return permanent
    let expectedDomain: string | null = null
    if (!options.rebuild) {
        const token = await tlsnStoreTokenPreRefusal(tx, tip + 1)
        if (token.ok === false) return token.reason
        expectedDomain = token.domain
    }
    const deferFreshness = options.rebuild === true && options.blockTimeSec === undefined
    const blockTimeSec = deferFreshness ? 0 : (options.blockTimeSec ?? (await resolveTipTimeSec(options.tipTime)))
    const futureTimeSec = deferFreshness ? undefined : (options.blockTimeSec ?? Math.max(blockTimeSec, Math.floor(applyTime().getTime() / 1000)))
    if (tip !== mergeRecordTip) { mergeTipRefused.clear(); mergeTipPassed.clear(); mergeRecordTip = tip }
    const tipKey = deferFreshness ? `${tx.hash}:rebuild` : `${tx.hash}:${blockTimeSec}`
    const cachedTipRefusal = mergeTipRefused.get(tipKey)
    if (cachedTipRefusal !== undefined) return cachedTipRefusal
    const cachedPass = mergeTipPassed.get(tx.hash)
    if (cachedPass === undefined) {
        if (options.freshBudget && options.freshBudget.remaining <= 0) {
            return `tlsn_store presentation was not checked: ${options.rebuild ? "rebuild" : "merge"} verification cap reached`
        }
        if (!options.rebuild && options.replySourceBudget && options.replySourceBudget.remaining <= 0) {
            return "tlsn_store presentation was not checked: merge reply source refused check cap reached"
        }
        if (options.mergePeer !== undefined && !options.rebuild && !takeTlsnCheck(mergeLimiter, options.mergePeer)) {
            return "tlsn_store presentation was not checked: merge peer verification rate limit reached"
        }
        if (options.freshBudget) options.freshBudget.remaining--
    }
    const prepared = runStorePrepare(tx, { height: tip + 1, blockTimeSec, futureTimeSec, deferFreshness, passed: cachedPass })
    if (prepared.ok === false) {
        if (cachedPass === undefined && options.replySourceBudget) options.replySourceBudget.remaining--
        if (prepared.kept === "permanent") keepBounded(mergePermanentRefused, tx.hash, prepared.reason)
        else if (prepared.kept !== undefined) keepBounded(mergeTipRefused, tipKey, prepared.reason)
        return prepared.reason
    }
    if (prepared.facts && cachedPass === undefined) keepBounded(mergeTipPassed, tx.hash, prepared.facts)
    if (prepared.facts && expectedDomain !== null) {
        const postRefusal = await tlsnStorePostVerifyRefusal(prepared.facts, expectedDomain)
        if (postRefusal !== null) {
            if (cachedPass === undefined && options.replySourceBudget) options.replySourceBudget.remaining--
            keepBounded(mergeTipRefused, tipKey, postRefusal)
            return postRefusal
        }
    }
    return null
}
