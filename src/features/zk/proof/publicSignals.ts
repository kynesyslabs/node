/**
 * How to read the public signals of an identity attestation proof.
 *
 * The verifier loads `keys/verification_key_merkle.json`, i.e. the
 * `identity_with_merkle` circuit. That circuit declares one output and two
 * public inputs:
 *
 * ```circom
 * signal output nullifier;
 * component main {public [context, merkle_root]} = IdentityProofWithMerkle(20);
 * ```
 *
 * Circom emits outputs first, then public inputs in the order of the `public`
 * list, so the signals are `[nullifier, context, merkle_root]`.
 */
export interface IdentityPublicSignals {
    nullifier: string
    context: string
    merkleRoot: string
}

export const IDENTITY_PUBLIC_SIGNAL_COUNT = 3

/**
 * The only context a points-earning attestation may prove under. The
 * nullifier is Poseidon(provider_id, secret, context), so with a free
 * context one identity yields a fresh nullifier, and fresh points, per
 * context. The SDK prover takes the context as a string and uses its UTF-8
 * bytes as one big-endian number; this string is 29 bytes, inside the field.
 */
export const ATTESTATION_CONTEXT = "demos-identity-attestation-v1"

/** `ATTESTATION_CONTEXT` as the public signal the prover emits for it. */
export const ATTESTATION_CONTEXT_SIGNAL = BigInt(
    "0x" + Buffer.from(ATTESTATION_CONTEXT, "utf8").toString("hex"),
).toString(10)

export interface ParsedIdentityPublicSignals {
    /** Null when the signals cannot be read; `reason` then says why. */
    signals: IdentityPublicSignals | null
    reason: string | null
}

/**
 * Read the signals by position, or explain why they cannot be trusted.
 *
 * Fails closed on any other length: a proof carrying fewer signals comes from
 * a circuit without the membership statement, and one carrying more is not
 * the circuit this verification key belongs to.
 *
 * With `canonicalOnly` (the default) every signal must already be written in
 * its canonical decimal form (see isCanonicalSignal), and the signals read are
 * the text as sent: the context rule, the nullifier record and the proof check
 * then all see one value. Without it, signals are read through
 * canonicalFieldElement, the reading blocks applied before `zkCanonicalSignals`
 * keep.
 */
export function parseIdentityPublicSignals(
    publicSignals: string[] | undefined | null,
    canonicalOnly = true,
): ParsedIdentityPublicSignals {
    if (!Array.isArray(publicSignals)) {
        return {
            signals: null,
            reason: "Invalid public signals: expected an array",
        }
    }
    if (publicSignals.length !== IDENTITY_PUBLIC_SIGNAL_COUNT) {
        return {
            signals: null,
            reason:
                `Invalid public signals: expected ${IDENTITY_PUBLIC_SIGNAL_COUNT} ` +
                `([nullifier, context, merkle_root]), got ${publicSignals.length}`,
        }
    }
    const [rawNullifier, rawContext, rawMerkleRoot] = publicSignals
    if (!rawNullifier || !rawContext || !rawMerkleRoot) {
        return {
            signals: null,
            reason:
                "Invalid public signals: empty nullifier, context or merkle root",
        }
    }

    if (canonicalOnly) {
        const malformed = nonCanonicalSignalError(publicSignals)
        if (malformed) return { signals: null, reason: malformed }
        return {
            signals: { nullifier: rawNullifier, context: rawContext, merkleRoot: rawMerkleRoot },
            reason: null,
        }
    }

    // Canonicalise before anything compares or stores these as text — see
    // canonicalFieldElement.
    const nullifier = canonicalFieldElement(rawNullifier)
    const context = canonicalFieldElement(rawContext)
    const merkleRoot = canonicalFieldElement(rawMerkleRoot)
    if (!nullifier || !context || !merkleRoot) {
        return {
            signals: null,
            reason: "Invalid public signals: not field elements",
        }
    }

    return { signals: { nullifier, context, merkleRoot }, reason: null }
}

/**
 * BN254's scalar field order — the modulus snarkjs reduces public signals by
 * before checking a Groth16 proof.
 */
export const BN254_FIELD_ORDER = BigInt(
    "21888242871839275222246405745257275088548364400416034343698204186575808495617",
)

/**
 * The canonical decimal form of a field element.
 *
 * Signals arrive as strings and are only meaningful as field elements: the
 * proof check parses them, so "42", "042" and "0x2a" are the same element and
 * all verify. Anything that compares or stores them as text — the used
 * nullifier table, the Merkle root check — sees three different values, which
 * turns a spent nullifier into a fresh one and lets the same identity attest
 * again and again.
 *
 * Reducing modulo the field order closes the same gap from the other side: a
 * value and that value plus the order are one element to the verifier.
 *
 * Returns null when the text is not a number at all, so callers fail closed
 * rather than storing something that compares equal to nothing.
 *
 * Reads stored values (the Merkle root, a nullifier looked up by hash) and,
 * for blocks applied before `zkCanonicalSignals`, an attestation's signals.
 * A signal is otherwise accepted only as written by isCanonicalSignal.
 */
export function canonicalFieldElement(value: string): string | null {
    const text = value.trim()
    if (!/^(0x[0-9a-fA-F]+|[0-9]+)$/.test(text)) {
        return null
    }
    try {
        const asBigInt = BigInt(text) % BN254_FIELD_ORDER
        return asBigInt.toString(10)
    } catch {
        return null
    }
}

/** At most the 77 digits of BN254_FIELD_ORDER, no sign, no leading zero. */
const CANONICAL_DECIMAL = /^(0|[1-9][0-9]{0,76})$/

export const NON_CANONICAL_SIGNAL =
    "Invalid public signals: a ZK public signal counts only in its canonical decimal form " +
    "(digits only, no sign, whitespace or leading zero, below the BN254 field order)"

/**
 * Whether a public signal is written as its field element's canonical
 * decimal: the form snarkjs, and so the SDK prover, emits.
 */
export function isCanonicalSignal(value: unknown): value is string {
    return typeof value === "string" && CANONICAL_DECIMAL.test(value) && BigInt(value) < BN254_FIELD_ORDER
}

/**
 * Why a list of public signals holds one that is not canonical (see
 * isCanonicalSignal), or null. Anything but an array passes here: the parser
 * refuses it with its own reason. A pure function of the signed payload.
 */
export function nonCanonicalSignalError(publicSignals: unknown): string | null {
    if (!Array.isArray(publicSignals)) return null
    return publicSignals.every(isCanonicalSignal) ? null : NON_CANONICAL_SIGNAL
}

/**
 * Why an attestation does not prove under the launch context, or null.
 * Unreadable signals pass here: the proof check refuses them with its own
 * reason. A pure function of the signed payload, so admission and every
 * node's apply reach the same verdict. `canonicalOnly` as in
 * parseIdentityPublicSignals.
 */
export function attestationContextError(
    publicSignals: string[] | undefined | null,
    canonicalOnly = true,
): string | null {
    const signals = parseIdentityPublicSignals(publicSignals, canonicalOnly).signals
    if (signals && signals.context !== ATTESTATION_CONTEXT_SIGNAL) {
        return `ZK attestation must prove under the context "${ATTESTATION_CONTEXT}"`
    }
    return null
}
