import { createHash } from "node:crypto"

/**
 * A bot's attestation is a few short fields (ids, a username, a challenge,
 * hex keys and a signature), about 600 bytes serialized. The bot signature
 * is verified over the whole serialized payload on the request thread, so a
 * larger one is refused before that verify instead of paying for it.
 */
export const TELEGRAM_ATTESTATION_MAX_BYTES = 2048
/** Hex of the largest signature a bot key could make (post-quantum included). */
export const TELEGRAM_BOT_SIGNATURE_MAX_CHARS = 10_000

const REFUSED_SIGNATURES_MAX = 4096
const refusedSignatures = new Set<string>()

/** Why the attestation is too large to verify, or null. */
export function telegramAttestationSizeRefusal(
    attestationPayload: unknown,
    signatureData: unknown,
): string | null {
    if (typeof signatureData !== "string" || signatureData.length > TELEGRAM_BOT_SIGNATURE_MAX_CHARS) {
        return "Telegram attestation signature is malformed or too large"
    }
    let size: number
    try {
        size = Buffer.byteLength(JSON.stringify(attestationPayload) ?? "")
    } catch {
        return "Telegram attestation payload is not serializable"
    }
    if (size > TELEGRAM_ATTESTATION_MAX_BYTES) {
        return `Telegram attestation payload is ${size} bytes, more than ${TELEGRAM_ATTESTATION_MAX_BYTES}`
    }
    return null
}

/**
 * A signature check depends only on the key, the signature and the signed
 * text, so one that failed fails again: a replayed attestation is refused
 * from this memo without verifying it a second time.
 */
export function signatureMemoKey(...parts: string[]): string {
    const h = createHash("sha256")
    for (const part of parts) h.update(String(part.length)).update(":").update(part)
    return h.digest("hex")
}

export function signatureRefusedBefore(memoKey: string): boolean {
    return refusedSignatures.has(memoKey)
}

export function noteRefusedSignature(memoKey: string): void {
    if (refusedSignatures.size >= REFUSED_SIGNATURES_MAX) {
        refusedSignatures.delete(refusedSignatures.values().next().value!)
    }
    refusedSignatures.add(memoKey)
}
