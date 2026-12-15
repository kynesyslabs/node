/* LICENSE

© 2026 by KyneSys Labs, licensed under CC BY-NC-ND 4.0

Full license text: https://creativecommons.org/licenses/by-nc-nd/4.0/legalcode
Human readable license: https://creativecommons.org/licenses/by-nc-nd/4.0/

KyneSys Labs: https://www.kynesys.xyz/

*/

import type { GCREdit, Transaction } from "@kynesyslabs/demosdk/types"

import { isForkActive } from "@/forks/forkGates"
import { TLSN_REQUEST_TTL_BLOCKS, TLSN_TOKEN_ID } from "@/libs/tlsnotary/onchainRequests"
import { canonicallyOrderable } from "@/libs/consensus/v2/routines/deterministicOrder"
import { takeTurns } from "@/libs/consensus/v2/routines/blockCaps"
import { grantedChecks, type PresentationGrant } from "@/libs/tlsnotary/presentationGate"
import { TLSN_PRESENTATION_CHECKS_PER_BLOCK } from "@/utilities/constants"
import { keptRefusal, startBroadcastCheck, type KeptRefusal, type StorePass } from "@/libs/tlsnotary/broadcastChecks"
import { verifyStoredPresentation } from "@/libs/tlsnotary/storedPresentation"
import { TlsnVerifierUnavailableAtApplyError } from "@/libs/tlsnotary/verifiedIdentity"
import { TlsnVerifierUnavailableError } from "@/libs/tlsnotary/wasmVerifier"
import { getSharedState } from "@/utilities/sharedState"
import { applyTime } from "./applyTime"
import { normalizePubkey } from "./normalizePubkey"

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

export interface TlsnTransitionContext {
    /** Height of the block the transactions apply in. */
    height: number
    isRollback: boolean
    /** Called once per transaction that cannot apply under the fork; it joins the block's refused set. `kept`: admission only. */
    refuse: (tx: Transaction, reason: string, kept?: KeptRefusal) => void
    passed?: StorePass // admission only: the pass the one store admitted holds at the tip (broadcastChecks)
    /** The checks the block granted its transactions (`tlsnProofBudget`); none at admission. */
    grant?: PresentationGrant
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

/** How many presentations a block's apply can judge for `tx`: its store's and its TLSN links'. */
function presentationsOf(tx: Transaction): number {
    const edits: unknown[] = Array.isArray(tx.content?.gcr_edits) ? tx.content.gcr_edits : []
    return (nativeOf(tx)?.operation === "tlsn_store" ? 1 : 0) + edits.filter(appliesAsTlsnLink).length
}

/**
 * The presentation checks block `height` grants its transactions under
 * `tlsnProofBudget`, by tx hash. Senders take turns, one transaction per
 * turn in block order, in an order drawn per block from the height
 * (takeTurns). A transaction gets all the checks it can use or none, a
 * sender whose next transaction does not fit what is left gets no more, and
 * the block grants at most TLSN_PRESENTATION_CHECKS_PER_BLOCK. Depends only
 * on `txs`, their order and the height, so every node grants the same.
 */
export function grantPresentationChecks(txs: readonly Transaction[], height: number): PresentationGrant {
    const need = new Map<Transaction, number>()
    for (const tx of txs) {
        const count = presentationsOf(tx)
        // A sender the canonical order cannot place gets no turn.
        if (count > 0 && canonicallyOrderable(tx)) need.set(tx, count)
    }
    const grant: PresentationGrant = new Map()
    const granted = takeTurns([...need.keys()], height, tx => need.get(tx), TLSN_PRESENTATION_CHECKS_PER_BLOCK)
    for (const tx of granted) grant.set(tx.hash, { used: 0, limit: need.get(tx) })
    return grant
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
    const blockTimeSec = Math.floor(applyTime().getTime() / 1000)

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
