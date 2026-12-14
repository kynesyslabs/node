import { createPublicKey, verify } from "node:crypto"

import { isRefusedEd25519 } from "./ed25519Refusal"

const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex")

/**
 * Ed25519 check of raw bytes through node:crypto, for transport and auth
 * paths that run per frame or per request: node-forge's pure-JS verify
 * holds the event loop for milliseconds a call. A key of small order or an
 * S of zero or not below L is refused first (ed25519Refusal.ts), as the
 * forge paths do. Never throws.
 */
export function verifyEd25519Native(
    message: Uint8Array,
    signature: Uint8Array,
    publicKey: Uint8Array,
): boolean {
    if (publicKey.length !== 32 || signature.length !== 64) return false
    if (isRefusedEd25519(publicKey, signature)) return false
    try {
        const key = createPublicKey({
            key: Buffer.concat([ED25519_SPKI_PREFIX, publicKey]),
            format: "der",
            type: "spki",
        })
        return verify(null, message, key, signature)
    } catch {
        return false
    }
}
