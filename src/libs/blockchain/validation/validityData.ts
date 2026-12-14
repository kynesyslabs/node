import { SigningAlgorithm, ValidityData } from "@kynesyslabs/demosdk/types"
import { hexToUint8Array, uint8ArrayToHex } from "@kynesyslabs/demosdk/encryption"
import Hashing from "src/libs/crypto/hashing"
import { getSharedState } from "src/utilities/sharedState"
import TxValidatorPool from "./txValidatorPool"
import { signatureBytesOf } from "./signatureBytes"

/**
 * The one canonical form of a ValidityData signature: the RPC node signs
 * sha256(JSON.stringify(data)) with its node key. Every signer and
 * verifier goes through here so the digest can never drift between the
 * intake path, the execute path, and gossip ingestion.
 */
export function validityDataDigest(validityData: ValidityData): Uint8Array {
    return new TextEncoder().encode(
        Hashing.sha256(JSON.stringify(validityData.data)),
    )
}

/** Sign `data` with this node's key and attach the signature in place. */
export async function signValidityData(
    validityData: ValidityData,
): Promise<ValidityData> {
    const { signature } = await TxValidatorPool.getInstance().sign(
        getSharedState.signingAlgorithm,
        validityDataDigest(validityData),
    )
    validityData.signature = {
        type: getSharedState.signingAlgorithm,
        data: uint8ArrayToHex(signature),
    }
    validityData.rpc_public_key = {
        type: getSharedState.signingAlgorithm,
        data: getSharedState.publicKeyHex,
    }
    return validityData
}

/**
 * True when `signature` was produced by `rpc_public_key` over `data`. False
 * too when the verifier cannot run here, or with `unlessBusy` when its lane is
 * full; those cases also call `onUnavailable`.
 */
export async function verifyValidityDataSignature(
    validityData: ValidityData,
    onUnavailable?: () => void,
    options: { unlessBusy?: boolean } = {},
): Promise<boolean> {
    const signature = validityData.signature
    const signer = validityData.rpc_public_key
    if (!signature?.data || !signer?.data) return false
    let decoded = false
    try {
        const message = validityDataDigest(validityData)
        const publicKey = hexToUint8Array(signer.data)
        // Not hex or the wrong length for its algorithm: it cannot verify
        const signed = signatureBytesOf(signature.type, signature.data)
        if (signed === null) return false
        decoded = true
        const request = {
            algorithm: signature.type as SigningAlgorithm,
            message,
            publicKey,
            signature: signed,
        }
        const pool = TxValidatorPool.getInstance()
        // An outside request is refused, not queued, once the lane is full
        return await (options.unlessBusy ? pool.verifyUnlessBusy(request) : pool.verify(request))
    } catch {
        if (decoded) onUnavailable?.()
        return false
    }
}
