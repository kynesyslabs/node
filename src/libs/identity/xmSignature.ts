import { createHash } from "crypto"
import { Secp256k1, Secp256k1Signature } from "@cosmjs/crypto"
import { fromBase64 } from "@cosmjs/encoding"
import bs58 from "bs58"
import { verifyMessage as verifyEvmMessage } from "ethers"
import forge from "node-forge"
import { verify as verifyXrplMessage } from "ripple-keypairs"
import nacl from "tweetnacl"
import naclUtil from "tweetnacl-util"
// The chain's own module, not the xm-localsdk barrel, so a worker can load it:
// see WORKER_XM_CHAINS.
import { BTC } from "../../../node_modules/@kynesyslabs/demosdk/build/multichain/localsdk/btc.js"

/** What the signature check of an xm identity proof reads. */
export interface XmSignatureCheck {
    chainId: string
    signedData: string
    signature: string
    publicKey?: string
    targetAddress: string
}

/** A worker's answer: the verdict, or the text of what the verifier threw. */
export type XmSignatureVerdict = { verified: boolean } | { error: string }

/** A chain class of the SDK's xm-localsdk. */
export interface XmChainSdk {
    create(rpcUrl: null): Promise<{
        verifyMessage(message: string, signature: string, keyOrAddress: string): unknown
    }>
}

/** Chains whose verifyMessage takes the proof's public key; the others take its address. */
const PUBLIC_KEY_CHAINS = ["xrpl", "ton", "ibc", "atom", "near", "aptos"]

type XmVerify = (message: string, signature: string, keyOrAddress: string) => unknown

const ed25519 = nacl.sign.detached.verify

export function normalizeComparableAddress(address: string | undefined | null): string {
    return (address || "").trim().toLowerCase()
}

/** The SDK's hexToUint8Array (encryption/unifiedCrypto.js:31-57), empty where it throws. */
function sdkHex(value: string): Uint8Array {
    const hex = value.startsWith("0x") ? value.slice(2) : value
    return /^(?:[0-9a-fA-F]{2})*$/.test(hex) ? Buffer.from(hex, "hex") : new Uint8Array(0)
}

/** ibc.js:170-178, step by step in its order. */
async function verifyCosmos(message: string, signature: string, publicKey: string) {
    const rAndS = fromBase64(signature).slice(0, 64)
    const key = fromBase64(publicKey)
    const sig = Secp256k1Signature.fromFixedLength(rAndS)
    return Secp256k1.verifySignature(sig, createHash("sha256").update(message).digest(), key)
}

/**
 * Chains whose proofs a validator worker verifies (matching each chain's SDK
 * verifyMessage without loading the SDK core index in a worker). Chains not
 * listed here (egld) verify on the main thread under xmMainThreadBudget.
 */
export const WORKER_XM_CHAINS: Record<string, XmVerify> = {
    evm: (m, s, address) =>
        normalizeComparableAddress(verifyEvmMessage(m, s)) === normalizeComparableAddress(address),
    btc: async (m, s, address) =>
        (await (BTC as unknown as XmChainSdk).create(null)).verifyMessage(m, s, address),
    // solana.js:88-95
    solana: (m, s, address) => {
        const message = naclUtil.decodeUTF8(m)
        const key = bs58.decode(address)
        return ed25519(message, naclUtil.decodeBase64(s), key)
    },
    // ton.js:73-79; @ton/crypto's signVerify is tweetnacl's detached verify
    ton: (m, s, key) =>
        ed25519(Buffer.from(m, "utf-8"), Buffer.from(s, "base64"), Buffer.from(key, "hex")),
    // xrp.js:115-119; xrpl's convertStringToHex is the UTF-8 bytes in upper-case hex
    xrpl: (m, s, key) =>
        verifyXrplMessage(Buffer.from(new TextEncoder().encode(m)).toString("hex").toUpperCase(), s, key),
    ibc: verifyCosmos,
    atom: verifyCosmos,
    // near.js:176-184; the key passed nearKeyBytes on the main thread, so it
    // is base58 with or without "ed25519:", as PublicKey.from reads it
    near: (m, s, key) => {
        const signature = bs58.decode(s)
        const publicKey = bs58.decode(key.replace(/^ed25519:/, ""))
        return ed25519(naclUtil.decodeUTF8(m), signature, publicKey)
    },
    // aptos.js:299-323, whose catch makes every failure false
    aptos: (m, s, key) => {
        try {
            const signature = sdkHex(s)
            const publicKey = sdkHex(key)
            if (signature.length !== 64 || publicKey.length !== 32) return false
            return forge.pki.ed25519.verify({ message: m, encoding: "utf8", signature, publicKey })
        } catch {
            return false
        }
    },
}

/**
 * Whether an xm proof's signature verifies: by the chain's entry in
 * WORKER_XM_CHAINS, or else by the SDK chain class `sdk`. Throws what the
 * verifier throws.
 */
export async function verifyXmSignature(check: XmSignatureCheck, sdk?: XmChainSdk): Promise<boolean> {
    const { chainId, signedData, signature, publicKey, targetAddress } = check
    const keyOrAddress = PUBLIC_KEY_CHAINS.includes(chainId) ? publicKey : targetAddress
    const strings = typeof signedData === "string" && typeof signature === "string" && typeof keyOrAddress === "string"
    if (Object.hasOwn(WORKER_XM_CHAINS, chainId)) {
        return strings && Boolean(await WORKER_XM_CHAINS[chainId](signedData, signature, keyOrAddress))
    }
    if (!sdk) throw new Error(`no ${chainId} verifier`)
    return strings && Boolean(await (await sdk.create(null)).verifyMessage(signedData, signature, keyOrAddress))
}
