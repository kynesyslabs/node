import type { AtomicWorkProfile, WorkEffects } from "@/libs/atomic-work/profile"
import {
    computeConflictDigest,
    derivePaymentSlotKey,
    type PaymentSlotKeyFields,
} from "@/libs/atomic-work/dacs/paymentSlotKey"

/**
 * Binding a DACS purchase's effects to its signed payment operations.
 *
 * The node credits whatever recipient and amount a transfer names, and keys
 * a slot by whatever the slot edit says. The receipt then reports the signed
 * `payment` and `payment-slot` operations as committed. So each effect has
 * to be exactly what its operation says, or the receipt misstates what was
 * paid, and two Works can settle one job phase under keys of their own.
 */

type Operation = { operationId?: unknown; kind?: unknown; payload?: unknown }

function isPlainObject(v: unknown): v is Record<string, unknown> {
    return typeof v === "object" && v !== null && !Array.isArray(v)
}

/** Balances are keyed by the exact string, so only one spelling is allowed. */
const NATIVE_ACCOUNT = /^0x[0-9a-f]{64}$/
const CANONICAL_AMOUNT = /^[1-9]\d*$/
const DIGEST = /^[0-9a-f]{64}$/

function operation(intent: Record<string, unknown>, operationId: string, kind: string): Record<string, unknown> {
    const ops = Array.isArray(intent.operations) ? (intent.operations as Operation[]) : []
    const op = ops.find(o => o?.operationId === operationId)
    if (!op || op.kind !== kind || !isPlainObject(op.payload)) {
        throw new Error(`the intent has no ${kind} operation '${operationId}'`)
    }
    return op.payload
}

interface SignedPayment {
    from: string
    to: string
    asset: "DEM"
    amount: string
}

function signedPayment(intent: Record<string, unknown>): SignedPayment {
    const p = operation(intent, "payment", "native-dem-transfer")
    if (typeof p.from !== "string" || p.from.length === 0) {
        throw new Error("the payment operation names no payer account")
    }
    if (typeof p.to !== "string" || !NATIVE_ACCOUNT.test(p.to)) {
        throw new Error("the payment operation must pay a native account: 0x and 64 lowercase hex characters")
    }
    if (p.asset !== "DEM") throw new Error("a native payment moves DEM only")
    if (typeof p.amount !== "string" || !CANONICAL_AMOUNT.test(p.amount)) {
        throw new Error("the payment amount must be a positive integer string")
    }
    return { from: p.from, to: p.to, asset: "DEM", amount: p.amount }
}

interface SignedSlot {
    key: PaymentSlotKeyFields
    expected: { state: string; generation: number }
    conflictDigest: string
}

function signedSlot(intent: Record<string, unknown>): SignedSlot {
    const p = operation(intent, "payment-slot", "payment-slot-cas")
    const key = p.slotKey
    if (!isPlainObject(key)) throw new Error("the payment-slot operation carries no slotKey")
    // The slot is the intent's own job phase, never one the payer picks.
    for (const field of ["networkId", "railId", "jobId", "phaseIndex"] as const) {
        if (key[field] !== intent[field]) {
            throw new Error(`the slotKey ${field} is not the intent's`)
        }
    }
    if (Object.keys(key).length !== 4) throw new Error("the slotKey carries fields beyond its four")
    const expected = p.expected
    if (
        !isPlainObject(expected) ||
        (expected.state !== "vacant" && expected.state !== "rolled-back") ||
        !Number.isSafeInteger(expected.generation) ||
        (expected.generation as number) < 0
    ) {
        throw new Error("the payment-slot operation must expect a vacant or rolled-back slot")
    }
    if (typeof p.conflictDigest !== "string" || !DIGEST.test(p.conflictDigest)) {
        throw new Error("the payment-slot operation carries no conflictDigest")
    }
    return {
        key: key as unknown as PaymentSlotKeyFields,
        expected: { state: expected.state, generation: expected.generation as number },
        conflictDigest: p.conflictDigest,
    }
}

/** The commitment fields the conflict digest binds, as the orchestrator signed them. */
function signedCommitment(intent: Record<string, unknown>): { agreementHash: string; logicalAddress: string | null } {
    const p = operation(intent, "commitment", "storage-program-put")
    const artifact = p.artifact
    if (!isPlainObject(artifact) || typeof artifact.agreementHash !== "string") {
        throw new Error("the commitment carries no agreementHash")
    }
    if (p.logicalAddress !== null && typeof p.logicalAddress !== "string") {
        throw new Error("the commitment carries no logicalAddress")
    }
    return { agreementHash: artifact.agreementHash, logicalAddress: p.logicalAddress as string | null }
}

function assertTransferIsPayment(effects: WorkEffects, payment: SignedPayment): void {
    if (effects.transfers.length === 0) return
    if (payment.from.toLowerCase() !== effects.submitter.toLowerCase()) {
        throw new Error("the payment's payer is not the submitter, who is the one debited")
    }
    if (effects.transfers.length !== 1) {
        throw new Error("a purchase pays exactly once")
    }
    const [t] = effects.transfers
    if (t?.to !== payment.to || t?.amount !== payment.amount) {
        throw new Error("the transfer is not the payment the intent's payment operation authorizes")
    }
}

function assertSlotEditIsSigned(effects: WorkEffects, slot: SignedSlot): void {
    const resourceKey = derivePaymentSlotKey(slot.key)
    for (const edit of effects.slots) {
        if (edit.resourceKey !== resourceKey) {
            throw new Error("the slot edit does not claim the slot derived from the intent's job phase")
        }
        if (edit.conflictDigest !== slot.conflictDigest) {
            throw new Error("the slot edit's conflictDigest is not the signed one")
        }
        const expected = edit.expected
        if (
            !isPlainObject(expected) ||
            expected.state !== slot.expected.state ||
            expected.generation !== slot.expected.generation
        ) {
            throw new Error("the slot edit's expected state is not the signed one")
        }
    }
}

/**
 * The DACS purchase profile's effect binding: the transfer is the signed
 * payment, the slot is the intent's job phase, and the signed conflict
 * digest commits to exactly that agreement and payment.
 */
export const assertPaymentBinding: NonNullable<AtomicWorkProfile["assertEffects"]> = (intent, effects) => {
    const payment = signedPayment(intent)
    const slot = signedSlot(intent)
    const commitment = signedCommitment(intent)
    const digest = computeConflictDigest({
        ...slot.key,
        agreementHash: commitment.agreementHash,
        commitmentLogicalAddress: commitment.logicalAddress,
        payer: payment.from,
        payee: payment.to,
        asset: payment.asset,
        amount: payment.amount,
    })
    if (digest !== slot.conflictDigest) {
        throw new Error("the signed conflictDigest does not commit to this agreement and payment")
    }
    assertTransferIsPayment(effects, payment)
    assertSlotEditIsSigned(effects, slot)
}
