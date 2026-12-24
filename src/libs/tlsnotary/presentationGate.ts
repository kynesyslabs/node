/**
 * The node's verdict on a TLSNotary presentation under the `tlsnVerified`
 * fork: the pinned wasm verifier, the notary keys and limits of the fork
 * payload, and the block's time. The verdict is consensus (it runs at apply),
 * so:
 * - every input is judged by values every node holds for the same block:
 *   the payload at the tip and the time of the block being applied, never
 *   this node's clock;
 * - only `ok` is a consensus value; `reason` is for logs and RPC replies, and
 *   no rule may branch on it;
 * - a node that cannot run the verifier (instance exhaustion, a verifier
 *   other than the one the chain pins) has no verdict and throws
 *   TlsnVerifierUnavailableError instead of refusing.
 */
import { isTrustedNotaryKey, tlsnVerifiedParams } from "@/forks/tlsnVerifiedGate"
import type { TlsnVerifiedParams } from "@/forks/forkConfig"
import { TLSN_PRESENTATION_CHECKS_PER_BLOCK } from "@/utilities/constants"
import { blockTimeSec } from "@/libs/blockchain/gcr/applyTime"
import {
    TLSN_VERIFY_WASM_SHA256,
    TlsnVerifierLoadError,
    TlsnVerifierUnavailableError,
    loadTlsnVerifier,
    type TlsnVerifiedPresentation,
    type TlsnVerifyResult,
} from "./wasmVerifier"

/** Facts of a presentation the node accepted, with the transcript as bytes. */
export interface AcceptedPresentation {
    attestationId: string
    serverName: string
    /** Notary-attested connection time, unix seconds. */
    time: number
    verifyingKey: { alg: string; hex: string }
    sent: Uint8Array
    sentAuthed: readonly (readonly [number, number])[]
    recv: Uint8Array
    recvAuthed: readonly (readonly [number, number])[]
}

export type PresentationVerdict =
    | { ok: true; presentation: AcceptedPresentation }
    | {
          ok: false
          reason: string
          /** Set when the bytes alone refuse it, at every height: malformed, too large, not verifying, or without what the chain requires of the attestation. Never for the notary key, attested time or block. Admission only. */
          permanent?: true
          /** Set on the other refusals after the verifier returned; admission keeps them for one tip (a store's "stale" one with its wall-clock time, not its "future" one). */
          afterVerify?: true | "stale" | "future"
      }

/** Where in the chain the presentation is judged. */
export interface PresentationClock {
    /** The tip the block is applied on; fork rules are judged there. */
    height: number
    /** Time of the block the transaction lands in, unix seconds. */
    blockTimeSec: number
    /** Admission only: upper-bound clock for future-skew checks when the next block may be later than `blockTimeSec`. */
    futureTimeSec?: number
    /** Rebuild only: defer freshness checks to block apply's consensus timestamp. */
    deferFreshness?: boolean
}

/**
 * The presentation checks a block's apply granted one transaction
 * (`tlsnProofBudget`), its store's and its links' together, and how many it
 * has started.
 */
export interface PresentationChecks {
    used: number
    limit: number
}

/** The checks a block's apply granted, by tx hash (`tlsnProofBudget`). */
export type PresentationGrant = Map<string, PresentationChecks>

/**
 * The checks `grant` gives tx `txHash`: none when the block granted it none;
 * undefined, so no limit, when there is no grant (outside a block's apply,
 * below the fork, a rollback).
 */
export function grantedChecks(
    grant: PresentationGrant | undefined,
    txHash: unknown,
): PresentationChecks | undefined {
    if (!grant) return undefined
    return grant.get(String(txHash)) ?? { used: 0, limit: 0 }
}

/** Why a presentation past its transaction's grant is refused (`tlsnProofBudget`). */
export const TLSN_PRESENTATION_BUDGET_SPENT =
    `this block grants this transaction no TLSNotary presentation check (a block runs at most ${TLSN_PRESENTATION_CHECKS_PER_BLOCK}); send the transaction again`

/** The verifier a node runs, named by the sha256 of its wasm. */
export interface PresentationVerifier {
    wasmSha256: string
    verify(bytes: Uint8Array, onRefusal: (reason: string) => void): TlsnVerifyResult
}

const pinnedVerifier: PresentationVerifier = {
    wasmSha256: TLSN_VERIFY_WASM_SHA256,
    verify: (bytes, onRefusal) => loadTlsnVerifier().verifyPresentation(bytes, { onRefusal }),
}

let activeVerifier: PresentationVerifier = pinnedVerifier

/**
 * Replaces the verifier, for tests that verify vectors issued under a test
 * CA; null restores the pinned one.
 */
export function setPresentationVerifierForTests(v: PresentationVerifier | null): void {
    activeVerifier = v ?? pinnedVerifier
}

/** A refusal after the verifier returned that a later block may lift (`afterVerify`). */
const refuse = (reason: string, afterVerify: true | "stale" | "future" = true): PresentationVerdict => ({ ok: false, reason, afterVerify })
/** A refusal that follows from the bytes alone (`permanent`). */
const refuseBytes = (reason: string): PresentationVerdict => ({ ok: false, reason, permanent: true })

const HEX = /^[0-9a-fA-F]*$/

function hexToBytes(hex: string): Uint8Array {
    return new Uint8Array(Buffer.from(hex, "hex"))
}

/** A notary signature's algorithm id (one byte) and length (u64). */
const SIGNATURE_HEAD_BYTES = 9

/** Why the pinned verifier's decode refuses `bytes` before reading past the notary signature, or null. It decodes a tlsn-core Presentation with
 * bincode, fixint and little endian (native/tlsn-verify/src/lib.rs), whose first field is the attestation's signature: an algorithm id byte, then a
 * u64 length and that many bytes (tlsn-core at the rev native/tlsn-verify/Cargo.toml pins: presentation.rs `Presentation`, attestation/proof.rs
 * `AttestationProof`, signing.rs `Signature`). Bytes ending inside it cannot decode. Only the pinned verifier, whose format it is. */
function signatureOverrun(bytes: Uint8Array): string | null {
    if (bytes.length < SIGNATURE_HEAD_BYTES) return "decode: shorter than a notary signature"
    const length = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getBigUint64(1, true)
    return length > BigInt(bytes.length - SIGNATURE_HEAD_BYTES)
        ? "decode: the notary signature runs past the end"
        : null
}

function rangesOf(
    raw: [number, number][] | null,
    length: number,
): (readonly [number, number])[] | null {
    if (raw === null) return []
    const out: (readonly [number, number])[] = []
    for (const r of raw) {
        if (
            !Array.isArray(r) ||
            !Number.isSafeInteger(r[0]) ||
            !Number.isSafeInteger(r[1]) ||
            r[0] < 0 ||
            r[0] > r[1] ||
            r[1] > length
        ) {
            return null
        }
        out.push([r[0], r[1]] as const)
    }
    return out
}

/**
 * The transcript of a verified presentation as bytes plus authed ranges.
 * Null when the verifier's output is not self-consistent, which is no
 * verdict on the input: the pinned build always emits a consistent one.
 */
function transcriptOf(out: TlsnVerifiedPresentation): {
    sent: Uint8Array
    sentAuthed: (readonly [number, number])[]
    recv: Uint8Array
    recvAuthed: (readonly [number, number])[]
} | null {
    const sent = out.sent === null ? new Uint8Array(0) : hexToBytes(out.sent)
    const recv = out.recv === null ? new Uint8Array(0) : hexToBytes(out.recv)
    const sentAuthed = rangesOf(out.sentAuthed, sent.length)
    const recvAuthed = rangesOf(out.recvAuthed, recv.length)
    if (!sentAuthed || !recvAuthed) return null
    return { sent, sentAuthed, recv, recvAuthed }
}

/**
 * Judges presentation bytes, given as the hex `data` of a tlsn-js
 * presentation, against the payload of the `tlsnVerified` fork at
 * `clock.height`. Throws TlsnVerifierUnavailableError when this node has no
 * verdict; throws a plain Error when the fork is not active there (the
 * caller must keep the pre-fork path).
 *
 * With `checks` (the transaction's grant, under `tlsnProofBudget`) the
 * verify runs only while fewer than `checks.limit` have started, and
 * starting it uses one.
 */
export function judgePresentation(
    dataHex: unknown,
    clock: PresentationClock,
    checks?: PresentationChecks,
): PresentationVerdict {
    const params = tlsnVerifiedParams(clock.height)
    if (!params) {
        throw new Error(`tlsnVerified is not active at ${clock.height}`)
    }
    return judgeWith(params, dataHex, clock, checks)
}

function judgeWith(
    params: TlsnVerifiedParams,
    dataHex: unknown,
    clock: PresentationClock,
    checks: PresentationChecks | undefined,
): PresentationVerdict {
    if (typeof dataHex !== "string" || dataHex.length === 0) {
        return refuseBytes("presentation data must be a non-empty hex string")
    }
    // Before any decode: the cap bounds what the node copies and hands to
    // the verifier, whose decode allocates by sizes the input declares.
    if (dataHex.length > params.maxPresentationBytes * 2) {
        return refuseBytes(
            `presentation is larger than the ${params.maxPresentationBytes} bytes the chain verifies`,
        )
    }
    if (dataHex.length % 2 !== 0 || !HEX.test(dataHex)) {
        return refuseBytes("presentation data is not hex")
    }

    const verifier = activeVerifier
    // The chain pins the verifier it judges with; this node's verifier is a
    // different one, so whatever it said would be no verdict of the chain's.
    if (verifier.wasmSha256 !== params.verifierWasmSha256) {
        throw new TlsnVerifierUnavailableError(
            `this node's TLSN verifier ${verifier.wasmSha256} is not the one the chain pins (${params.verifierWasmSha256})`,
        )
    }

    if (checks) {
        if (checks.used >= checks.limit) return refuse(TLSN_PRESENTATION_BUDGET_SPENT)
        // Counted before the verify runs: a verify that throws is counted
        // like one that returns, on every node alike.
        checks.used++
    }

    const bytes = hexToBytes(dataHex)
    // Outside block apply, bytes the pinned verifier cannot decode are refused without an instance; apply runs the verifier on every input.
    if (verifier === pinnedVerifier && blockTimeSec() === undefined) {
        const overrun = signatureOverrun(bytes)
        if (overrun) return refuseBytes(`presentation does not verify: ${overrun}`)
    }

    let refusal = "presentation does not verify"
    let result: TlsnVerifyResult
    try {
        result = verifier.verify(bytes, reason => {
            refusal = `presentation does not verify: ${reason}`
        })
    } catch (err) {
        if (err instanceof TlsnVerifierUnavailableError) throw err
        if (err instanceof TlsnVerifierLoadError) {
            throw new TlsnVerifierUnavailableError(`verifier does not load: ${err.message}`)
        }
        throw new TlsnVerifierUnavailableError(
            `verifier failed: ${err instanceof Error ? err.message : String(err)}`,
        )
    }
    // A wasm refusal follows from the input alone; a trap may also come from a host short of memory, so it is kept for this tip only.
    if (result.ok === false) return result.trap === true ? refuse(refusal) : refuseBytes(refusal)
    const out = result.out

    // The server identity proof is optional in TLSN: without it the
    // presentation proves a transcript with an unnamed server.
    if (typeof out.serverName !== "string" || out.serverName.length === 0) {
        return refuseBytes("presentation omits the server identity proof")
    }
    // Notary key refusals are never `permanent`: which keys a block trusts depends on its height (validFrom / validUntil).
    if (out.verifyingKey.alg !== "k256") {
        return refuse(`notary key algorithm ${out.verifyingKey.alg} is not k256`)
    }
    if (!isTrustedNotaryKey(clock.height, out.verifyingKey.alg, out.verifyingKey.hex)) {
        return refuse("presentation is not signed by a notary key the chain trusts at this height")
    }
    if (out.attestationVersionIsCurrent !== true) {
        return refuseBytes("attestation header version is not the one the chain verifies")
    }
    if (!/^[0-9a-f]{2,128}$/.test(out.attestationId)) {
        return refuseBytes("attestation id is malformed")
    }

    // The notary's clock is the only time source the attestation has; it is
    // judged against the block, and a notary running ahead must not mint
    // attestations that stay fresh for longer than the window.
    if (!Number.isSafeInteger(out.time)) {
        return refuseBytes("attested time is not an integer")
    }
    if (!clock.deferFreshness && out.time < clock.blockTimeSec - params.freshnessWindowSec) {
        return refuse(
            `attestation is stale: attested at ${out.time}, more than ${params.freshnessWindowSec}s before the block time ${clock.blockTimeSec}`,
            "stale", // a store's admission judges it by the wall clock, which may be set back
        )
    }
    const futureSec = clock.futureTimeSec ?? clock.blockTimeSec
    if (!clock.deferFreshness && out.time > futureSec + params.futureSkewSec) {
        return refuse(
            `attestation is from the future: attested at ${out.time}, more than ${params.futureSkewSec}s after the block time ${futureSec}`,
            "future", // a store's admission judges it by the wall clock, which catches up
        )
    }

    const transcript = transcriptOf(out)
    if (!transcript) {
        throw new TlsnVerifierUnavailableError("verifier output has inconsistent transcript ranges")
    }

    return {
        ok: true,
        presentation: {
            attestationId: out.attestationId,
            serverName: out.serverName,
            time: out.time,
            verifyingKey: { alg: out.verifyingKey.alg, hex: out.verifyingKey.hex },
            ...transcript,
        },
    }
}
