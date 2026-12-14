import { SigningAlgorithm, ValidityData } from "@kynesyslabs/demosdk/types"
import { hexToUint8Array, uint8ArrayToHex } from "@kynesyslabs/demosdk/encryption"
import Hashing from "src/libs/crypto/hashing"
import { getSharedState } from "src/utilities/sharedState"
import TxValidatorPool from "./txValidatorPool"
import { signatureBytesOf } from "./signatureBytes"

/**
 * A node's word that the envelope it publishes on the tx topic passed its
 * broadcast checks. The confirm step signs the same envelope before those
 * checks run and hands it to the client, so the envelope's own signature
 * cannot tell gossip that they passed. Signed by the envelope's signer, over
 * its digest, under a domain no other signature uses.
 */
export const TX_RELAY_DOMAIN = "demos/tx-relay/v1:"

export type RelayedValidityData = ValidityData & {
    relay_signature?: { type: string; data: string }
}

function relayDigest(validityData: ValidityData): Uint8Array {
    return new TextEncoder().encode(
        Hashing.sha256(TX_RELAY_DOMAIN + Hashing.sha256(JSON.stringify(validityData.data))),
    )
}

/**
 * A copy of `validityData` carrying this node's relay signature. Throws for
 * an envelope another node signed: peers check the relay signature against
 * the envelope's signer and would hold the mismatch against this node.
 */
export async function signTxRelay(validityData: ValidityData): Promise<RelayedValidityData> {
    if (validityData.rpc_public_key?.data !== getSharedState.publicKeyHex) {
        throw new Error("the envelope is not signed by this node")
    }
    const { signature } = await TxValidatorPool.getInstance().sign(
        getSharedState.signingAlgorithm,
        relayDigest(validityData),
    )
    return {
        ...validityData,
        relay_signature: {
            type: getSharedState.signingAlgorithm,
            data: uint8ArrayToHex(signature),
        },
    }
}

/**
 * True when the envelope's signer also signed it for relay. False too when
 * the verifier cannot run here; that case also calls `onUnavailable`.
 */
export async function verifyTxRelay(
    validityData: RelayedValidityData,
    onUnavailable?: () => void,
): Promise<boolean> {
    const relay = validityData.relay_signature
    const signer = validityData.rpc_public_key
    if (typeof relay?.data !== "string" || typeof signer?.data !== "string") return false
    if (relay.type !== signer.type) return false
    let decoded = false
    try {
        const signed = signatureBytesOf(relay.type, relay.data)
        if (signed === null) return false
        const publicKey = hexToUint8Array(signer.data)
        decoded = true
        return await TxValidatorPool.getInstance().verify({
            algorithm: relay.type as SigningAlgorithm,
            message: relayDigest(validityData),
            publicKey,
            signature: signed,
        })
    } catch {
        if (decoded) onUnavailable?.()
        return false
    }
}
