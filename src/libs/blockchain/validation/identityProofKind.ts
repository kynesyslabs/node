import type { Transaction } from "@kynesyslabs/demosdk/types"

/**
 * Identity kinds whose proof block application checks again by itself,
 * without the network. Admitting one of these unverified cannot store an
 * unproven claim: a bad proof fails at apply on every node alike.
 */
export function proofRecheckedAtApply(tx: Transaction): boolean {
    const payload = tx.content?.data?.[1] as
        | { method?: string; payload?: { context?: string } }
        | undefined
    const method = payload?.method
    if (typeof method !== "string") return false
    if (method.endsWith("_identity_remove")) return true
    if (
        method === "tlsn_identity_assign" ||
        method === "zk_attestationadd" ||
        method === "zk_commitmentadd"
    ) {
        return true
    }
    return (
        method === "web2_identity_assign" &&
        payload.payload?.context === "telegram"
    )
}

/**
 * Whether `tx` is an identity transaction whose proof only admission judges
 * (a provider score, a web2 post, a cross-chain signature): apply stores the
 * claim as signed and does not check the proof again.
 */
export function proofJudgedAtAdmissionOnly(tx: Transaction): boolean {
    return tx?.content?.type === "identity" && !proofRecheckedAtApply(tx)
}
