import { describe, expect, it } from "bun:test"
import crypto from "crypto"

import bs58 from "bs58"

import { ed25519SignerVerifier } from "@/libs/atomic-work/workEnvelope"

/**
 * Which signer claims a validator can verify on its own. A `did:key` is the
 * key itself, so it verifies everywhere alike; a DID that only names a key
 * would need resolving, which validators could do differently.
 */
function keypair() {
    const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519")
    const raw = publicKey.export({ format: "der", type: "spki" }).subarray(-32)
    return { raw, privateKey }
}

const didKey = (raw: Buffer, codec = [0xed, 0x01]) =>
    "did:key:z" + bs58.encode(Buffer.concat([Buffer.from(codec), raw]))

const sign = (privateKey: crypto.KeyObject, bytes: string) =>
    crypto.sign(null, Buffer.from(bytes, "utf8"), privateKey).toString("hex")

describe("ed25519SignerVerifier", () => {
    const signedBytes = "demos-atomic-authorization:v1:example"

    it("verifies a signer given as an ed25519 did:key", () => {
        const { raw, privateKey } = keypair()
        const signature = sign(privateKey, signedBytes)

        expect(ed25519SignerVerifier(true)({ signer: didKey(raw), signedBytes, signature })).toBe(true)
        expect(ed25519SignerVerifier(true)({ signer: { publicKey: didKey(raw) }, signedBytes, signature })).toBe(true)
    })

    it("still verifies a raw hex key", () => {
        const { raw, privateKey } = keypair()
        const signature = sign(privateKey, signedBytes)
        expect(ed25519SignerVerifier(true)({ signer: "0x" + raw.toString("hex"), signedBytes, signature })).toBe(true)
    })

    it("refuses a did:key that names a different key", () => {
        const signer = keypair()
        const other = keypair()
        const signature = sign(signer.privateKey, signedBytes)
        expect(ed25519SignerVerifier(true)({ signer: didKey(other.raw), signedBytes, signature })).toBe(false)
    })

    it("refuses a did:key for another key type, and DIDs that need resolving", () => {
        const { raw, privateKey } = keypair()
        const signature = sign(privateKey, signedBytes)
        for (const signer of [
            didKey(raw, [0xe7, 0x01]), // secp256k1 multicodec
            "did:dacs:test:buyer",
            "did:web:example.com",
            "did:key:zNotBase58!",
        ]) {
            expect(ed25519SignerVerifier(true)({ signer, signedBytes, signature })).toBe(false)
        }
    })

    it("refuses a small-order key, and an S of zero or not below L, when asked", () => {
        // A small-order key (the identity point), with R = identity and
        // S = 0: refused when asked, the earlier verdict when not.
        const identity = Buffer.from("01" + "00".repeat(31), "hex")
        const zeroS = "01" + "00".repeat(63)
        // Not asked, the verdict is the signature library's on the same vector.
        const library = crypto.verify(
            null,
            Buffer.from(signedBytes, "utf8"),
            crypto.createPublicKey({
                key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), identity]),
                format: "der",
                type: "spki",
            }),
            Buffer.from(zeroS, "hex"),
        )
        for (const signer of ["0x" + identity.toString("hex"), didKey(identity)]) {
            expect(ed25519SignerVerifier(false)({ signer, signedBytes, signature: zeroS })).toBe(library)
            expect(ed25519SignerVerifier(true)({ signer, signedBytes, signature: zeroS })).toBe(false)
        }

        const { raw, privateKey } = keypair()
        const signer = "0x" + raw.toString("hex")
        const signature = sign(privateKey, signedBytes)
        const L = (1n << 252n) + 27742317777372353535851937790883648493n
        for (const s of [0n, L, L + 1n, (1n << 256n) - 1n]) {
            const withS =
                signature.slice(0, 64) +
                Buffer.from(s.toString(16).padStart(64, "0"), "hex").reverse().toString("hex")
            expect(ed25519SignerVerifier(true)({ signer, signedBytes, signature: withS })).toBe(false)
        }
        expect(ed25519SignerVerifier(true)({ signer, signedBytes, signature })).toBe(true)
        expect(ed25519SignerVerifier(false)({ signer, signedBytes, signature })).toBe(true)
    })
})
