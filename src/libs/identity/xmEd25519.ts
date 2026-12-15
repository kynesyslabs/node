import { fromBech32 } from "@cosmjs/encoding"
import bs58 from "bs58"
import { isRefusedEd25519 } from "@/libs/crypto/ed25519Refusal"
import { nearKeyBytes } from "./xmProof"

type Ed25519Parts = { key: Uint8Array; signature: Uint8Array }

function hexBytes(value: string): Uint8Array {
    return Uint8Array.from(Buffer.from(value.replace(/^0x/i, ""), "hex"))
}

/**
 * The key and signature an xm proof's ed25519 verify reads, decoded the way
 * the SDK verifier of `chain` decodes them; null for a chain that does not
 * sign with ed25519, or input that does not decode (the verify refuses it).
 */
function ed25519Parts(
    chain: string,
    signature: string,
    publicKey: unknown,
    targetAddress: string,
): Ed25519Parts | null {
    if (typeof signature !== "string" || typeof targetAddress !== "string" || (publicKey != null && typeof publicKey !== "string")) return null
    try {
        switch (chain) {
            case "solana":
                return {
                    key: targetAddress.length <= 64 ? bs58.decode(targetAddress) : new Uint8Array(0),
                    signature: Uint8Array.from(Buffer.from(signature, "base64")),
                }
            case "ton":
                return {
                    key: hexBytes(String(publicKey)),
                    signature: Uint8Array.from(Buffer.from(signature, "base64")),
                }
            case "near": {
                const key = nearKeyBytes(String(publicKey))
                return key ? { key, signature: signature.length <= 128 ? bs58.decode(signature) : new Uint8Array(0) } : null
            }
            case "aptos":
                return { key: hexBytes(String(publicKey)), signature: hexBytes(signature) }
            case "egld":
                return { key: fromBech32(targetAddress).data, signature: hexBytes(signature) }
            default:
                return null
        }
    } catch {
        return null
    }
}

/**
 * The refusal of an xm proof whose chain signs with ed25519 and whose key is
 * of small order, or whose S is zero or not below L: the SDK verifiers
 * (tweetnacl, node-forge) accept such a forgery for any message. Null when
 * the proof may go on to the chain's verify.
 */
export function xmEd25519Refusal(
    chain: string,
    signature: string,
    publicKey: unknown,
    targetAddress: string,
): string | null {
    const parts = ed25519Parts(chain, signature, publicKey, targetAddress)
    if (!parts || !isRefusedEd25519(parts.key, parts.signature)) return null
    return `${chain} payload signature uses a small-order key or an out-of-range signature`
}
