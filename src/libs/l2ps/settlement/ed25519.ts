import crypto from "node:crypto"

import { isRefusedEd25519 } from "@/libs/crypto/ed25519Refusal"

/**
 * Ed25519 over raw bytes. The signed message is ASCII, and the account key is
 * the raw 32-byte public key, so the SPKI wrapping below is the whole
 * conversion; node:crypto keeps two hundred checks per block cheap on the
 * thread that applies the block.
 */
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex")

/**
 * With `refuseSmallOrder`, a key of small order or an S of zero or not below
 * L does not verify (src/libs/crypto/ed25519Refusal.ts): admission passes
 * true, block apply whether `ed25519SmallOrderRefusal` is active at the block.
 */
export function verifyEd25519(
    message: Uint8Array,
    signatureHex: string,
    account: string,
    refuseSmallOrder: boolean,
): boolean {
    try {
        const publicKey = Buffer.from(account.slice(2), "hex")
        const signature = Buffer.from(signatureHex.slice(2), "hex")
        if (refuseSmallOrder && isRefusedEd25519(publicKey, signature)) return false
        const key = crypto.createPublicKey({
            key: Buffer.concat([ED25519_SPKI_PREFIX, publicKey]),
            format: "der",
            type: "spki",
        })
        return crypto.verify(null, Buffer.from(message), key, signature)
    } catch {
        return false
    }
}
