/**
 * The native ed25519 check agrees with node-forge on valid and invalid
 * signatures and refuses small-order keys and non-canonical S.
 */

import { describe, expect, it } from "bun:test"
import forge from "node-forge"
import { generateKeyPairSync, sign } from "node:crypto"
import { Cryptography as SdkCryptography } from "@kynesyslabs/demosdk/encryption"
import { signEd25519AsSdk, signEd25519Native, verifyEd25519Native } from "./ed25519Native"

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

describe("signEd25519Native", () => {
    it("produces node-forge's signature for the 64-byte and 32-byte key forms, across keys", () => {
        for (let i = 0; i < 4; i++) {
            const pair = forge.pki.ed25519.generateKeyPair()
            const message = Buffer.from(`request ${i} ` + "p".repeat(i * 300))
            const expected = Buffer.from(forge.pki.ed25519.sign({ message, privateKey: pair.privateKey }))
            const full = signEd25519Native(message, pair.privateKey)
            expect(Buffer.from(full).equals(expected)).toBe(true)
            expect(Buffer.from(signEd25519Native(message, pair.privateKey.subarray(0, 32))).equals(expected)).toBe(true)
            expect(verifyEd25519Native(message, full, pair.publicKey)).toBe(true)
        }
    })

    it("throws on a key of another length", () => {
        expect(() => signEd25519Native(Buffer.from("m"), new Uint8Array(31))).toThrow()
    })
})

describe("signEd25519AsSdk", () => {
    it("matches the SDK signer on text and on bytes that are not valid UTF-8", () => {
        const pair = forge.pki.ed25519.generateKeyPair()
        const inputs = [
            new TextEncoder().encode("0x" + "ab".repeat(32)),
            new TextEncoder().encode("héllo ✓"),
            new Uint8Array([0xff, 0xfe, 0x00, 0x80, 0x41, 0xc3]),
            new Uint8Array(0),
        ]
        for (const data of inputs) {
            const expected = Buffer.from(SdkCryptography.sign(new TextDecoder().decode(data), pair.privateKey))
            expect(Buffer.from(signEd25519AsSdk(data, pair.privateKey)).equals(expected)).toBe(true)
        }
    })
})
