import type { Transaction } from "@kynesyslabs/demosdk/types"
import { proofRecheckedAtApply } from "./identityProofKind"
import { nonCanonicalSignalError } from "@/features/zk/proof/publicSignals"

/**
 * How long one identity transaction may spend on provider calls before it is
 * refused. The consensus mempool merge answers a peer within its call timeout
 * (10 s), so a slow provider must not hold the reply past it.
 */
export const IDENTITY_ADMISSION_TIMEOUT_MS = 5_000

export type IdentityAdmission = { ok: true } | { ok: false; reason: string }

/**
 * Where the transaction arrives from. "gossip" is gossip at this node, judged
 * as "ingest" is, its TLSN check in a slot broadcasts share (broadcastChecks);
 * "ingest" is the consensus mempool merge before `blockCaps`; "merge" is the
 * merge under `blockCaps`; "rebuild" is that merge fetching a released list
 * or rebuilding a locked candidate, whose txs the committee already chose.
 */
export type IdentityAdmissionMode = "ingest" | "gossip" | "merge" | "rebuild"

/**
 * Whether the merge in `mode` admits `tx` without its proof check, apply
 * checking it again. A ZK attestation is checked in a merge all the same:
 * the pairing is local and its verdict the same on every member, and one
 * admitted unchecked would take one of its block's ZK_PROOF_CHECKS_PER_BLOCK
 * checks for free, ahead of honest attestations. A rebuild checks none:
 * dropping a listed tx would leave the member a different block.
 */
function mergeSkipsProof(tx: Transaction, mode: IdentityAdmissionMode): boolean {
    if (mode === "rebuild") return proofRecheckedAtApply(tx)
    if (mode !== "merge") return false
    return proofRecheckedAtApply(tx) && !isZkAttestation(tx)
}

function isZkAttestation(tx: Transaction): boolean {
    return (tx.content?.data?.[1] as { method?: unknown } | undefined)?.method === "zk_attestationadd"
}

/**
 * Why a `zk_attestationadd` carries a public signal that is not in canonical
 * decimal form, or null. Read from the signed payload alone, so every member
 * decides it alike and the merge refuses it too.
 */
function nonCanonicalAttestation(tx: Transaction): string | null {
    const payload = tx.content?.data?.[1] as
        | { method?: string; payload?: unknown }
        | undefined
    if (payload?.method !== "zk_attestationadd" || !Array.isArray(payload.payload)) {
        return null
    }
    const first = payload.payload[0] as { public_signals?: unknown } | undefined
    return nonCanonicalSignalError(first?.public_signals)
}

/**
 * Whether checkIdentityAdmission runs a full proof check on `tx` in `mode`,
 * rather than answering from the payload alone.
 */
export function runsFullIdentityProof(tx: Transaction, mode: IdentityAdmissionMode): boolean {
    if (tx?.content?.type !== "identity") return false
    const data = tx.content.data as unknown
    if (Array.isArray(data) && data[0] === "awardPoints") return false
    const sender = tx.content.from_ed25519_address
    if (typeof sender !== "string" || sender.length === 0) return false
    return !mergeSkipsProof(tx, mode)
}

/**
 * Runs the identity proof checks the RPC confirm path runs (signatures, web2
 * posts, provider scores) for a transaction reaching this node by gossip or by
 * the consensus mempool merge. Without it, a transaction pushed straight into
 * a peer's mempool skips every proof check, and block application stores
 * whatever the signed payload says.
 *
 * This is admission policy, not a consensus rule. Block application stays
 * free of network calls, so every node that applies a block writes the same
 * state. The cost is that nodes may disagree about admitting a transaction
 * while a provider is flapping, or after its score changed: a node holding
 * the transaction proposes a block the others do not build, which can cost a
 * round until the transaction leaves its mempool, but never splits state.
 *
 * Fails closed: an unreachable provider, a thrown error or the deadline
 * refuses the transaction. The one exception is the merge, for kinds whose
 * proof apply checks again other than a ZK attestation (see mergeSkipsProof),
 * and a rebuild, for every such kind: there the check is not run and the
 * transaction is admitted, unless it is a ZK attestation with a public signal
 * not in canonical decimal form, which the payload alone decides. Whether a check
 * finishes in time differs between members, so
 * admitting only on a timeout, or refusing only on a definite failure, would
 * have members keep different txs and forge different blocks; admitting
 * every one is the same decision on every member, and apply refuses a bad
 * proof on every node alike. Kinds whose claim apply stores as signed
 * (provider scores, web2 posts) stay closed in the merge too, since a
 * provider outage an attacker can provoke would otherwise let a forged claim
 * through.
 */
export async function checkIdentityAdmission(
    tx: Transaction,
    timeoutMs = IDENTITY_ADMISSION_TIMEOUT_MS,
    mode: IdentityAdmissionMode = "ingest",
): Promise<IdentityAdmission> {
    if (tx.content?.type !== "identity") {
        return { ok: true }
    }

    // An award carries an account list, not an identity proof; the award
    // rule in editBinding decides whether it is valid. Tested here, not with
    // isAwardPointsTx: importing editBinding into this module is a cycle.
    const data = tx.content.data as unknown
    if (Array.isArray(data) && data[0] === "awardPoints") {
        return { ok: true }
    }

    // The validator already tied from_ed25519_address to the signature, so it
    // stands in for the authenticated request sender the RPC path uses.
    const sender = tx.content.from_ed25519_address
    if (typeof sender !== "string" || sender.length === 0) {
        return { ok: false, reason: "identity transaction has no ed25519 sender" }
    }

    if (mergeSkipsProof(tx, mode)) {
        const malformed = nonCanonicalAttestation(tx)
        return malformed ? { ok: false, reason: malformed } : { ok: true }
    }

    let timer: ReturnType<typeof setTimeout> | undefined
    const deadlineAt = performance.now() + timeoutMs
    const deadline = new Promise<IdentityAdmission>(resolve => {
        timer = setTimeout(
            () =>
                resolve({
                    ok: false,
                    reason: "identity proof could not be verified in time",
                }),
            timeoutMs,
        )
    })

    const verify = async (): Promise<IdentityAdmission> => {
        try {
            // Loaded on demand: the handler pulls in every identity verifier,
            // which the mempool module should not load for other traffic.
            const { default: handleIdentityRequest } = await import(
                "@/libs/network/routines/transactions/handleIdentityRequest"
            )
            const { withAdmissionDeadline } = await import("@/libs/identity/admissionDeadline")
            const result = await withAdmissionDeadline(
                deadlineAt,
                () => handleIdentityRequest(tx, sender, { broadcast: mode === "gossip", deadlineAt }),
                mode,
            )
            return result.success
                ? { ok: true }
                : { ok: false, reason: result.message }
        } catch (e) {
            return {
                ok: false,
                reason: `identity proof verification error: ${e instanceof Error ? e.message : String(e)}`,
            }
        }
    }

    // The caller is answered at the deadline, the one a broadcast check runs to. That check keeps its slot until its
    // work ends; reached after the deadline it starts nothing, answered at it neither the verifier nor another read.
    try {
        return await Promise.race([verify(), deadline])
    } finally {
        clearTimeout(timer)
    }
}
