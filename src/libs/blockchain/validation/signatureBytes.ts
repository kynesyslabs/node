import { hexToUint8Array } from "@kynesyslabs/demosdk/encryption"

/**
 * The length in bytes of every signature on an algorithm whose signatures
 * have one length, as the SDK's signer makes them: ed25519 64, ML-DSA-65
 * 3309. Falcon signatures vary in length, so Falcon has no entry.
 */
const SIGNATURE_BYTES = new Map<string, number>([
    ["ed25519", 64],
    ["ml-dsa", 3309],
])

/**
 * The bytes of `signature` when it is a hex string of a length a signature
 * on `algorithm` can have, else null: a value that cannot verify.
 */
export function signatureBytesOf(
    algorithm: string,
    signature: unknown,
): Uint8Array | null {
    if (typeof signature !== "string") return null
    let bytes: Uint8Array
    try {
        bytes = hexToUint8Array(signature)
    } catch {
        return null
    }
    const length = SIGNATURE_BYTES.get(algorithm)
    return length === undefined || bytes.length === length ? bytes : null
}
