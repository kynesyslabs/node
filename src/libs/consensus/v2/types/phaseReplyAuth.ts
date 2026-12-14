import type { RPCResponse } from "@kynesyslabs/demosdk/types"
import { canonicalJson } from "src/libs/crypto/canonicalJson"

const PHASE_REPLY_DOMAIN = "DEMOS_PHASE_REPLY_V1"
const NONCE_PATTERN = /^[0-9a-f]{32}$/

/** Key of the secretary's signature inside a phase report answer's `extra`. */
export const PHASE_REPLY_KEY = "phaseReply"

/** Position of the member's nonce in the setValidatorPhase params. */
export const PHASE_REPLY_NONCE_PARAM = 4

export interface PhaseReplyProof {
    signature: { type: string; data: string }
}

/**
 * The part of a phase report answer a member acts on: its status, the reason
 * of a mismatch, and the round the secretary names. The rest of the answer
 * (a greenlight, the peerlist, the transaction list) is taken from the
 * secretary's own signed greenlight call, never from this answer.
 */
export interface PhaseReplyVerdict {
    nonce: string
    member: string
    phase: number | null
    seed: string | null
    blockRef: number | null
    result: number | null
    reason: string | null
    timestamp: number | null
    replyBlockRef: number | null
}

export function isPhaseReplyNonce(value: unknown): value is string {
    return typeof value === "string" && NONCE_PATTERN.test(value)
}

const integerOrNull = (value: unknown): number | null =>
    typeof value === "number" && Number.isSafeInteger(value) ? value : null

const finiteOrNull = (value: unknown): number | null =>
    typeof value === "number" && Number.isFinite(value) ? value : null

function extraObject(extra: unknown): Record<string, unknown> | null {
    return extra !== null && typeof extra === "object" && !Array.isArray(extra)
        ? (extra as Record<string, unknown>)
        : null
}

/**
 * The report an answer belongs to. The member is the report's authenticated
 * sender, so an answer the secretary gave someone else's report (one that
 * copied this report's nonce) does not verify for this member.
 */
export interface PhaseReport {
    nonce: string
    member: string
    phase: unknown
    seed: unknown
    blockRef: unknown
}

/** A key in one spelling: lowercase hex without the 0x prefix. */
export function phaseReplyMemberKey(key: string): string {
    return (key.startsWith("0x") || key.startsWith("0X") ? key.slice(2) : key).toLowerCase()
}

export function phaseReplyVerdict(
    report: PhaseReport,
    response: Pick<RPCResponse, "result" | "extra">,
): PhaseReplyVerdict {
    const extra = extraObject(response.extra)
    return {
        nonce: report.nonce,
        member: phaseReplyMemberKey(report.member),
        phase: integerOrNull(report.phase),
        seed: typeof report.seed === "string" ? report.seed : null,
        blockRef: integerOrNull(report.blockRef),
        result: integerOrNull(response.result),
        reason: typeof extra?.reason === "string" ? extra.reason : null,
        timestamp: finiteOrNull(extra?.timestamp),
        replyBlockRef: integerOrNull(extra?.blockRef),
    }
}

/**
 * Message a secretary signs over its answer to a phase report. Bound to the
 * member and its nonce, so an answer from one report cannot end another.
 */
export function phaseReplyMessage(verdict: PhaseReplyVerdict): Uint8Array {
    return new TextEncoder().encode(
        `${PHASE_REPLY_DOMAIN}:${canonicalJson(verdict)}`,
    )
}

/** The answer with the proof in `extra`; a non-object `extra` moves to `detail`. */
export function withPhaseReplyProof(
    response: RPCResponse,
    proof: PhaseReplyProof,
): RPCResponse {
    const extra = extraObject(response.extra)
    const base =
        extra ??
        (response.extra === null || response.extra === undefined
            ? {}
            : { detail: response.extra })
    return { ...response, extra: { ...base, [PHASE_REPLY_KEY]: proof } }
}

export function phaseReplyProof(
    response: Pick<RPCResponse, "extra">,
): PhaseReplyProof | null {
    const proof = extraObject(response.extra)?.[PHASE_REPLY_KEY]
    const signature = extraObject(extraObject(proof)?.signature)
    if (
        typeof signature?.type !== "string" ||
        typeof signature.data !== "string"
    ) {
        return null
    }
    return { signature: { type: signature.type, data: signature.data } }
}
