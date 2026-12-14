import {
    hexToUint8Array,
    uint8ArrayToHex,
} from "@kynesyslabs/demosdk/encryption"

import TxValidatorPool from "src/libs/blockchain/validation/txValidatorPool"
import { signatureBytesOf } from "src/libs/blockchain/validation/signatureBytes"
import { getSharedState } from "src/utilities/sharedState"

export interface HeightsRecord {
    v: 1
    pubkey: string
    peerId: string
    addrs: string[]
    url: string
    height: number
    headHash: string
    seq: number
    sig: string
}

/**
 * Canonical signing form: keys sorted lexicographically, sig excluded.
 */
export function heightsSigningBytes(
    record: Omit<HeightsRecord, "sig">,
): Uint8Array {
    const sorted = Object.fromEntries(
        Object.entries(record)
            .filter(([k]) => k !== "sig")
            .sort(([a], [b]) => (a < b ? -1 : 1)),
    )
    return new TextEncoder().encode(JSON.stringify(sorted))
}

export async function buildHeightsRecord(
    peerId: string,
    addrs: string[],
): Promise<HeightsRecord> {
    const unsigned: Omit<HeightsRecord, "sig"> = {
        v: 1,
        pubkey: getSharedState.publicKeyHex,
        peerId,
        addrs: addrs.slice(0, 4),
        url: getSharedState.exposedUrl,
        height: getSharedState.lastBlockNumber,
        headHash: getSharedState.lastBlockHash,
        seq: Date.now(),
    }
    const signed = await TxValidatorPool.getInstance().sign(
        getSharedState.signingAlgorithm,
        heightsSigningBytes(unsigned),
    )
    return { ...unsigned, sig: uint8ArrayToHex(signed.signature) }
}

/**
 * Whether the record's signature verifies. False too when the verifier
 * cannot run here; that case also calls `onUnavailable`.
 */
export async function verifyHeightsRecord(
    record: HeightsRecord,
    onUnavailable?: () => void,
): Promise<boolean> {
    let decoded = false
    try {
        const message = heightsSigningBytes(record)
        // Not hex or the wrong length for the algorithm: it cannot verify
        const signature = signatureBytesOf(
            getSharedState.signingAlgorithm,
            record.sig,
        )
        if (signature === null) return false
        const publicKey = hexToUint8Array(record.pubkey)
        decoded = true
        return await TxValidatorPool.getInstance().verify({
            algorithm: getSharedState.signingAlgorithm,
            message,
            signature,
            publicKey,
        })
    } catch {
        if (decoded) onUnavailable?.()
        return false
    }
}

/** How every node writes its own key: 0x and lowercase hex, 32 to 2592 bytes. */
const CANONICAL_PUBKEY = /^0x(?:[0-9a-f]{2}){32,2592}$/

/**
 * Whether `pubkey` is spelled as nodes publish their own key. Records are
 * tracked by key (sequence, origin), so one key must have one spelling.
 */
export function isCanonicalPubkey(pubkey: string): boolean {
    return CANONICAL_PUBKEY.test(pubkey)
}

export function isHeightsRecordShape(x: unknown): x is HeightsRecord {
    const r = x as HeightsRecord
    return (
        r != null &&
        r.v === 1 &&
        typeof r.pubkey === "string" &&
        typeof r.peerId === "string" &&
        Array.isArray(r.addrs) &&
        r.addrs.length <= 4 &&
        r.addrs.every(a => typeof a === "string" && a.length < 256) &&
        typeof r.url === "string" &&
        r.url.length < 256 &&
        typeof r.height === "number" &&
        Number.isInteger(r.height) &&
        r.height >= 0 &&
        typeof r.headHash === "string" &&
        typeof r.seq === "number" &&
        typeof r.sig === "string"
    )
}
