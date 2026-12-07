/** The TLSNotary presentation checks broadcasts start here (an identity link sent to the RPC or gossiped, a tlsn_store sent to the RPC); the mempool
 * merge and block apply check every presentation. One outside the pool's age window (checkTxAge) is refused first, unchecked. At most
 * TLSN_BROADCAST_CHECKS_AT_ONCE checks and RPC link simulations (inBroadcastSlot) run until their work ends; more are refused, retryable. A check runs
 * to its caller's admission deadline; one reached after or answered at it starts no verifier or read. Refused unchecked: one refused for its bytes or
 * transcript or a claim not proven; until the tip moves, one refused after the verifier returned for a reason a later block may lift (the notary key,
 * attested time, a wasm trap, the request or links), or by the simulation or staked check after its check passed (a stale store is checked if the
 * clock reads earlier, a future one always). A pool refusal after a passed check is not kept: resent at its tip, the pass is reused with no check (a
 * store's attested time is judged again) and the pool judges it again. Each record keeps the last TLSN_REFUSED_BROADCASTS_KEPT. Busy, timeout and age
 * refusals, throws, failed reads and an unavailable verifier are not kept. A hash is the one confirmTx or gossip matched to its bytes. */
import type { Transaction } from "@kynesyslabs/demosdk/types"
import {
    TLSN_BROADCAST_CHECKS_AT_ONCE,
    TLSN_REFUSED_BROADCASTS_KEPT,
} from "@/utilities/constants"
import { applyTime } from "@/libs/blockchain/gcr/applyTime"
import { checkTxAge, getMempoolLimits, rejectMessage } from "@/libs/blockchain/mempoolLimits"
import { getSharedState } from "@/utilities/sharedState"
import { IDENTITY_ADMISSION_TIMEOUT_MS } from "@/libs/blockchain/validation/identityAdmission"

let running = 0
/** Refused for good, up to TLSN_REFUSED_BROADCASTS_KEPT, oldest first (a Map's insertion order): hash → its check's tip. */
const refused = new Map<string, number>()
/** Refused after the verifier returned, or after a passed check, until the tip moves, up to TLSN_REFUSED_BROADCASTS_KEPT: hash → its check's tip, and `at`, the wall-clock second a stale store was judged at. */
const refusedAtTip = new Map<string, { tip: number; at?: number }>()
/** A store's facts its pass keeps, without its proof, to derive its edit again (storedPresentation). */
export type StorePass = { attestationId: string; serverName: string; attestedTimeSec: number }
/** Checks that passed, up to TLSN_REFUSED_BROADCASTS_KEPT (`keep`), emptied when the tip moves (`tipHeight`): hash → their tip, a store's facts. */
const passed = new Map<string, { tip: number; facts?: StorePass }>()
let recordTip = -1

/** Keeps `hash` in `kept`, dropping the oldest past TLSN_REFUSED_BROADCASTS_KEPT; a dropped hash is checked again. */
function keep<V>(kept: Map<string, V>, hash: string, value: V): void {
    kept.set(hash, value)
    if (kept.size > TLSN_REFUSED_BROADCASTS_KEPT) kept.delete(kept.keys().next().value as string)
}

/** The tip, read where the checks read it (verifiedIdentity `judge`); a new one empties `refusedAtTip` and `passed`. */
function tipHeight(): number {
    const tip = getSharedState.lastBlockNumber ?? 0
    if (tip !== recordTip) for (const kept of [refusedAtTip, passed]) kept.clear()
    recordTip = tip
    return tip
}

/** How a refused check is kept: for good, or while the tip it ran at holds (a stale store's while the wall clock reads `staleAt` or later). */
export type KeptRefusal = "permanent" | "afterVerify" | { staleAt: number }

/** A slot, whose `end` frees it and keeps the hash as `refusal` says, or as passed with a store's `facts` (once only), or a refusal; with `passed`, the pass this tip holds, reused without a slot. */
export type BroadcastCheck = { ok: true; passed?: { facts?: StorePass }; end: (refusal?: KeptRefusal | "passed", facts?: StorePass) => void } | { ok: false; reason: string; retryable: boolean }

/** What a presentation check reports. */
interface CheckResult {
    success: boolean
    message: string
    retryable?: boolean
    /** The transaction was refused for its presentation, at every height. */
    presentationRefused?: boolean
    /** Refused after the verifier returned, for a reason a later block may lift. */
    afterVerify?: boolean
}

/** How a refusal is kept, from the marks the checks set on it; a store's "stale" one with `judgedAt`, the wall-clock second its check read. */
export function keptRefusal(r: { presentationRefused?: boolean; afterVerify?: boolean | "stale" }, judgedAt = 0): KeptRefusal | undefined {
    if (r.presentationRefused === true) return "permanent"
    return r.afterVerify === "stale" ? { staleAt: judgedAt } : r.afterVerify === true ? "afterVerify" : undefined
}

/** Refusals a throw or failed read made (handleGCR, verifiedIdentity, editBinding, Mempool.addTransaction); not kept. */
const FROM_A_THROW = /; try again later \(|^Error applying GCREdit: |^gcr_edits verification error: |^Error: /

/** Keeps `txHash`, refused for `why` after its check passed by the simulation (GCR state at the tip) or the staked check (the staked set), until the tip moves; not a refusal from a throw, nor one by the pool. */
export function refusedAfterCheck(txHash: string, why = ""): void {
    const tip = passed.get(txHash)?.tip
    if (tip === undefined || FROM_A_THROW.test(why)) return
    keep(refusedAtTip, txHash, { tip })
}

const BUSY = "this node is checking other TLSNotary presentations; send the transaction again shortly"
/** Runs `work` in a slot the checks share, freed when it settles, keeping nothing; with none free, `work` is not run: the busy refusal. */
export async function inBroadcastSlot<T>(work: () => Promise<T>): Promise<T | { busy: string }> {
    if (running >= TLSN_BROADCAST_CHECKS_AT_ONCE) return { busy: BUSY }
    running++
    try {
        return await work()
    } finally {
        running--
    }
}

/** A slot for checking the presentation of transaction `tx`, or why the broadcast is refused without a check. */
export function startBroadcastCheck(tx: Pick<Transaction, "hash" | "content">): BroadcastCheck {
    const age = checkTxAge(tx, Date.now(), getMempoolLimits()) // as the pool's insert judges it
    if (age) return { ok: false, retryable: false, reason: rejectMessage(age) }
    const tip = tipHeight()
    if (refused.has(tx.hash)) {
        const reason = "this node refused this transaction for its TLSNotary presentation and does not check it again"
        return { ok: false, retryable: false, reason }
    }
    const atTip = refusedAtTip.get(tx.hash) // a stale store's only while the wall clock reads its `at` or later
    if (atTip?.tip === tip && (atTip.at ?? 0) <= Math.floor(applyTime().getTime() / 1000)) {
        const reason = "this node refused this transaction for its TLSNotary presentation at this block; send it again after the next block"
        return { ok: false, retryable: true, reason }
    }
    const pass = passed.get(tx.hash)?.tip === tip ? passed.get(tx.hash) : undefined // a pass from an earlier tip is never reused
    if (!pass && running >= TLSN_BROADCAST_CHECKS_AT_ONCE) return { ok: false, retryable: true, reason: BUSY }
    if (!pass) running++
    let ended = false
    return {
        ok: true,
        passed: pass,
        end: (refusal, facts) => {
            if (ended) return
            ended = true
            if (!pass) running--
            if (typeof tx.hash !== "string") return
            // Under the tip the check ran at, so it refuses nothing once the tip moved.
            if (refusal === "permanent") keep(refused, tx.hash, tip)
            else if (refusal === "passed") keep(passed, tx.hash, { tip, facts })
            else if (refusal) keep(refusedAtTip, tx.hash, { tip, at: refusal === "afterVerify" ? undefined : refusal.staleAt })
        },
    }
}

export const NOT_IN_TIME = "this node could not check the TLSNotary presentation in time; send the transaction again shortly"

/** Runs `check`, the presentation check of a broadcast of `tx`, in a slot freed when `check` settles. Its caller gets NOT_IN_TIME at `deadlineAt`, the
 * admission deadline of the call that started it (else IDENTITY_ADMISSION_TIMEOUT_MS from the slot); from then `live` is false and nothing the
 * check returns is kept. Reached after it, it starts nothing. */
export async function inBroadcastCheck<T extends CheckResult>(
    tx: Pick<Transaction, "hash" | "content">,
    check: (live: () => boolean) => Promise<T>,
    deadlineAt = performance.now() + IDENTITY_ADMISSION_TIMEOUT_MS,
): Promise<T | CheckResult> {
    if (performance.now() >= deadlineAt) return { success: false, retryable: true, message: NOT_IN_TIME }
    const slot = startBroadcastCheck(tx)
    if (slot.ok === false) {
        return { success: false, message: slot.reason, ...(slot.retryable ? { retryable: true } : {}) }
    }
    if (slot.passed) return { success: true, message: "TLSNotary presentation verified" } // its pass at this tip: `check` is not run
    let live = true
    let timer: ReturnType<typeof setTimeout> | undefined
    const late = new Promise<CheckResult>(resolve => {
        timer = setTimeout(() => {
            live = false
            resolve({ success: false, retryable: true, message: NOT_IN_TIME })
        }, deadlineAt - performance.now())
    })
    const run = async (): Promise<T> => {
        let refusal: KeptRefusal | "passed" | undefined
        try {
            const result = await check(() => live)
            if (live) refusal = result.success === false ? keptRefusal(result) : "passed"
            return result
        } finally {
            clearTimeout(timer)
            slot.end(refusal)
        }
    }
    return await Promise.race([run(), late])
}
