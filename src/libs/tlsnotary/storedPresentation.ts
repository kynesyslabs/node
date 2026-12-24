/* LICENSE

© 2026 by KyneSys Labs, licensed under CC BY-NC-ND 4.0

Full license text: https://creativecommons.org/licenses/by-nc-nd/4.0/legalcode
Human readable license: https://creativecommons.org/licenses/by-nc-nd/4.0/

KyneSys Labs: https://www.kynesys.xyz/

*/

import { tlsnVerifiedParams } from "@/forks/tlsnVerifiedGate"
import { isForkActive } from "@/forks/forkGates"
import { judgeStoreTranscript } from "./identityPolicy"
import { judgePresentation, type PresentationChecks } from "./presentationGate"
import type { StorePass } from "./broadcastChecks"

/**
 * The checks a `tlsn_store` presentation must pass under `tlsnVerified`
 * before its proof row can be written: the presentation gate every TLSN
 * verdict goes through, then the store's transcript rules. The token checks
 * (owner, expiry, domain, single use) need the chain's rows and are made
 * where the row is written.
 */

/** Room for the JSON envelope around the hex presentation (`version`, `meta`). */
export const STORED_PROOF_ENVELOPE_CHARS = 4096

export interface StoredPresentationInput {
    /** The `proof` arg of the store: JSON of a tlsn-js presentation `{version, data, meta}`. */
    proof: string
    /** Sender of the store, as the bind header must name it. */
    sender: string
    /** The `tlsn_request` tx hash the store names: 64 lowercase hex, no 0x. */
    requestTxHash: string
    /** Tip the fork payload (keys, caps) is read at. */
    tip: number
    /** Block time, unix seconds, that freshness is judged against. */
    blockTimeSec: number
    /** Admission only: upper-bound clock for future-skew checks; defaults to `blockTimeSec`. */
    futureTimeSec?: number
    /** Rebuild only: defer freshness checks to block apply's consensus timestamp. */
    deferFreshness?: boolean
    /** The checks the block granted this transaction (`tlsnProofBudget`); none outside a block's apply. */
    checks?: PresentationChecks
    /** Admission only: the facts of this store's pass at `tip` (broadcastChecks), reused without the verifier. */
    passed?: StorePass
}

export interface StoredPresentationFacts {
    attestationId: string
    /** Lowercase; the token's domain must equal it. */
    serverName: string
    /** Notary-attested connection time, unix seconds. */
    attestedTimeSec: number
    /** What the chain stores: `{version, data}` with lowercase hex, without the unsigned `meta`. */
    canonicalProof: string
}

export type StoredPresentationVerdict =
    | ({ ok: true } & StoredPresentationFacts)
    | {
          ok: false
          reason: string
          /** Refused at every height (broadcastChecks; every `refuse`): a proof that does not decode, bytes the gate refuses as `permanent`, or their transcript. */
          presentationRefused?: boolean
          /** Refused for this tip only (broadcastChecks): the gate's `afterVerify`, "stale" kept with the time judged at, except "future", which is checked again. */
          afterVerify?: true | "stale"
      }

const refuse = (reason: string): StoredPresentationVerdict => ({ ok: false, reason, presentationRefused: true })

const HEX = /^(?:[0-9a-fA-F]{2})*$/

/** The presentation bytes and canonical proof of a store's `proof` arg, or why it is refused. */
export function decodeStoredProof(
    proof: string,
    maxBytes: number,
): { ok: true; data: string; canonical: string } | { ok: false; reason: string } {
    // Checked before parsing, so a huge arg costs no parse.
    if (proof.length > maxBytes * 2 + STORED_PROOF_ENVELOPE_CHARS) {
        return { ok: false, reason: `proof is larger than the ${maxBytes}-byte presentation cap` }
    }
    let parsed: unknown
    try {
        parsed = JSON.parse(proof)
    } catch {
        return { ok: false, reason: "proof is not JSON" }
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
        return { ok: false, reason: "proof is not a presentation object" }
    }
    const { version, data } = parsed as { version?: unknown; data?: unknown }
    if (typeof version !== "string" || version.length === 0 || version.length > 64) {
        return { ok: false, reason: "proof has no version" }
    }
    if (typeof data !== "string" || data.length === 0 || !HEX.test(data)) {
        return { ok: false, reason: "proof data is not hex" }
    }
    if (data.length > maxBytes * 2) {
        return { ok: false, reason: `presentation is larger than the ${maxBytes} bytes the chain verifies` }
    }
    const hex = data.toLowerCase()
    return { ok: true, data: hex, canonical: JSON.stringify({ version, data: hex }) }
}

/**
 * Verifies the presentation of a `tlsn_store` under `tlsnVerified`.
 *
 * A refusal is a verdict. A throw is none: the verifier cannot give the
 * chain's verdict on this node (TlsnVerifierUnavailableError), or the fork
 * is not active at `tip`, and the caller must not judge the transaction on it.
 */
export function verifyStoredPresentation(input: StoredPresentationInput): StoredPresentationVerdict {
    const params = tlsnVerifiedParams(input.tip)
    if (!params) throw new Error(`[TLSNotary] tlsnVerified is not active at ${input.tip}`)

    const decoded = decodeStoredProof(input.proof, params.maxPresentationBytes)
    if (decoded.ok === false) return refuse(decoded.reason)

    // A reused pass is judged again only for its attested time, against the window and in the words judgePresentation uses.
    const t = input.passed?.attestedTimeSec
    if (!input.deferFreshness && t !== undefined) {
        const futureSec = input.futureTimeSec ?? input.blockTimeSec
        if (t < input.blockTimeSec - params.freshnessWindowSec) return { ok: false, afterVerify: "stale", reason: `attestation is stale: attested at ${t}, more than ${params.freshnessWindowSec}s before the block time ${input.blockTimeSec}` }
        if (t > futureSec + params.futureSkewSec) return { ok: false, reason: `attestation is from the future: attested at ${t}, more than ${params.futureSkewSec}s after the block time ${futureSec}` }
    }
    if (input.passed) return { ok: true, ...input.passed, canonicalProof: decoded.canonical }
    const verdict = judgePresentation(
        decoded.data,
        { height: input.tip, blockTimeSec: input.blockTimeSec, futureTimeSec: input.futureTimeSec, deferFreshness: input.deferFreshness },
        input.checks,
    )
    if (verdict.ok === false) {
        // At admission the wall clock judges a store: not `afterVerify` when "future", as the clock catches up.
        const marks = { presentationRefused: verdict.permanent === true, afterVerify: verdict.afterVerify === "future" ? undefined : verdict.afterVerify }
        return { ok: false, reason: verdict.reason, ...marks }
    }
    const p = verdict.presentation

    const transcript = judgeStoreTranscript(p, input.sender, input.requestTxHash, {
        singleExchange: isForkActive("txShapeBinding", input.tip),
    })
    if (transcript.ok === false) return refuse(transcript.reason)

    return {
        ok: true,
        attestationId: p.attestationId,
        serverName: p.serverName.toLowerCase(),
        attestedTimeSec: p.time,
        canonicalProof: decoded.canonical,
    }
}
