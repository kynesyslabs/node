import { assertOsCanonicalAmount } from "@/libs/atomic-work/amountGuard"
import { domainDigest } from "@/libs/atomic-work/digest"
import { DACS_DOMAINS } from "@/libs/atomic-work/dacs/domains"

/**
 * How the DACS profile derives the key of a payment slot.
 *
 * This lives in the binding, not the substrate: the substrate knows that a
 * slot is contended and must be claimed by compare-and-set, and nothing about
 * rails, jobs or phases. Deriving the key from authenticated fields — rather
 * than letting a caller name a slot — is what stops one payment from claiming
 * another's reservation.
 */
export const PAYMENT_SLOT_DOMAIN = DACS_DOMAINS.paymentSlot

/**
 * The exact, normative field set of a payment-slot conflict digest.
 * The CAS key is the first four fields; the digest binds the full commitment.
 */
export interface PaymentSlotConflictFields {
    networkId: string
    railId: string
    jobId: string
    phaseIndex: number
    agreementHash: string
    commitmentLogicalAddress: string | null
    payer: string
    payee: string
    asset: string
    amount: string
}

/**
 * The four fields a payment slot is keyed by: one slot per job phase on one
 * rail of one network.
 */
export interface PaymentSlotKeyFields {
    networkId: string
    railId: string
    jobId: string
    phaseIndex: number
}

/**
 * Domain tag of the on-chain slot key. The DACS reference names the CAS key
 * fields but no encoding for them, so this tag is the node's own.
 */
export const PAYMENT_SLOT_KEY_DOMAIN = "dacs-atomic-payment-slot-key:v1:"

/**
 * resourceKey = SHA-256("dacs-atomic-payment-slot-key:v1:" ‖ JCS({networkId, railId, jobId, phaseIndex})).
 * Type-strict, so "2" and 2 never name the same slot.
 */
export function derivePaymentSlotKey(f: PaymentSlotKeyFields): string {
    for (const field of ["networkId", "railId", "jobId"] as const) {
        if (typeof f[field] !== "string" || f[field].length === 0) {
            throw new Error(`payment slot ${field} must be a non-empty string`)
        }
    }
    if (!Number.isSafeInteger(f.phaseIndex) || f.phaseIndex < 0) {
        throw new Error("payment slot phaseIndex must be a non-negative integer")
    }
    return domainDigest(PAYMENT_SLOT_KEY_DOMAIN, {
        networkId: f.networkId,
        railId: f.railId,
        jobId: f.jobId,
        phaseIndex: f.phaseIndex,
    })
}

/**
 * conflictDigest = SHA-256("dacs-atomic-payment-slot:v1:" ‖ JCS({...10 fields})).
 * Field SET and names are normative; JCS sorts keys so literal order is irrelevant.
 */
export function computeConflictDigest(f: PaymentSlotConflictFields): string {
    assertOsCanonicalAmount(f.amount, "amount")
    return domainDigest(PAYMENT_SLOT_DOMAIN, {
        networkId: f.networkId,
        railId: f.railId,
        jobId: f.jobId,
        phaseIndex: f.phaseIndex,
        agreementHash: f.agreementHash,
        commitmentLogicalAddress: f.commitmentLogicalAddress,
        payer: f.payer,
        payee: f.payee,
        asset: f.asset,
        amount: f.amount,
    })
}
