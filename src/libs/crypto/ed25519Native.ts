import nodeCrypto, { type KeyObject, createPrivateKey, createPublicKey, verify } from "node:crypto"

import { isRefusedEd25519 } from "./ed25519Refusal"

const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex")
const ED25519_PKCS8_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex")

let lastSeed: Buffer | null = null
let lastKey: KeyObject | null = null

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

/**
 * Ed25519 signature of raw bytes through node:crypto, the same 64 bytes
 * node-forge produces. `privateKey` is the 32-byte seed or the 64-byte
 * seed-and-public-key form. Throws on any other length.
 */
export function signEd25519Native(message: Uint8Array, privateKey: Uint8Array): Uint8Array {
    if (privateKey.length !== 32 && privateKey.length !== 64) {
        throw new Error(`ed25519 private key must be 32 or 64 bytes, got ${privateKey.length}`)
    }
    const seed = Buffer.from(privateKey.buffer, privateKey.byteOffset, 32)
    if (!lastKey || !lastSeed || !lastSeed.equals(seed)) {
        lastKey = createPrivateKey({
            key: Buffer.concat([ED25519_PKCS8_PREFIX, seed]),
            format: "der",
            type: "pkcs8",
        })
        lastSeed = Buffer.from(seed)
    }
    return new Uint8Array(nodeCrypto.sign(null, message, lastKey))
}

/**
 * The signature the SDK's ed25519 signer gives `data`: it signs the UTF-8
 * text the bytes decode to, which differs from the bytes when they are not
 * valid UTF-8.
 */
export function signEd25519AsSdk(data: Uint8Array, privateKey: Uint8Array): Uint8Array {
    return signEd25519Native(new TextEncoder().encode(new TextDecoder().decode(data)), privateKey)
}
