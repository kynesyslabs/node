/**
 * The native ed25519 check agrees with node-forge on valid and invalid
 * signatures and refuses small-order keys and non-canonical S.
 */

import { describe, expect, it } from "bun:test"
import forge from "node-forge"
import { generateKeyPairSync, sign } from "node:crypto"
import { verifyEd25519Native } from "./ed25519Native"

const L = 2n ** 252n + 27742317777372353535851937790883648493n

function keyPair() {
    const { publicKey, privateKey } = generateKeyPairSync("ed25519")
    const raw = publicKey.export({ format: "der", type: "spki" }).subarray(12)
    return { raw: new Uint8Array(raw), privateKey }
}

function forgeVerify(message: Uint8Array, signature: Uint8Array, publicKey: Uint8Array) {
    try {
        return forge.pki.ed25519.verify({
            message: Buffer.from(message),
            signature: Buffer.from(signature) as forge.pki.ed25519.NativeBuffer,
            publicKey: Buffer.from(publicKey) as forge.pki.ed25519.NativeBuffer,
        })
    } catch {
        return false
    }
}

function withS(signature: Uint8Array, s: bigint): Uint8Array {
    const out = new Uint8Array(signature)
    let v = s
    for (let i = 32; i < 64; i++) {
        out[i] = Number(v & 0xffn)
        v >>= 8n
    }
    return out
}

describe("verifyEd25519Native", () => {
    it("matches forge on valid and tampered signatures", () => {
        for (let i = 0; i < 20; i++) {
            const { raw, privateKey } = keyPair()
            const message = new TextEncoder().encode(`frame ${i}`)
            const signature = new Uint8Array(sign(null, message, privateKey))
            expect(verifyEd25519Native(message, signature, raw)).toBe(true)
            expect(forgeVerify(message, signature, raw)).toBe(true)

            const bad = new Uint8Array(signature)
            bad[i % 64] ^= 1
            expect(verifyEd25519Native(message, bad, raw)).toBe(forgeVerify(message, bad, raw))
            const other = new TextEncoder().encode(`frame ${i}!`)
            expect(verifyEd25519Native(other, signature, raw)).toBe(false)
        }
    })

    it("refuses S not below L, S of zero, a small-order key and bad lengths", () => {
        const { raw, privateKey } = keyPair()
        const message = new TextEncoder().encode("m")
        const signature = new Uint8Array(sign(null, message, privateKey))
        let s = 0n
        for (let i = 63; i >= 32; i--) s = (s << 8n) | BigInt(signature[i])

        expect(verifyEd25519Native(message, withS(signature, s + L), raw)).toBe(false)
        expect(verifyEd25519Native(message, withS(signature, 0n), raw)).toBe(false)
        const identityPoint = new Uint8Array(32)
        identityPoint[0] = 1
        expect(verifyEd25519Native(message, signature, identityPoint)).toBe(false)
        expect(verifyEd25519Native(message, signature.subarray(0, 63), raw)).toBe(false)
        expect(verifyEd25519Native(message, signature, raw.subarray(0, 31))).toBe(false)
    })
})
