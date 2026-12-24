/**
 * An xm proof on an ed25519 chain with a small-order key, or an S of zero,
 * is refused before the SDK verify, which (tweetnacl) accepts that forgery
 * for any message. An honest proof goes through.
 */

import { describe, expect, it } from "bun:test"
import bs58 from "bs58"
import nacl from "tweetnacl"
import { toBech32 } from "@cosmjs/encoding"
import { xmEd25519Refusal } from "./xmEd25519"

const IDENTITY_KEY = new Uint8Array(32)
IDENTITY_KEY[0] = 1
// R = the identity point, S = 0.
const FORGED_SIG = new Uint8Array(64)
FORGED_SIG[0] = 1

const message = "demos-xm:v1 link 0xabc"
const honest = nacl.sign.keyPair()
const honestSig = nacl.sign.detached(new TextEncoder().encode(message), honest.secretKey)
const hex = (b: Uint8Array) => Buffer.from(b).toString("hex")
const b64 = (b: Uint8Array) => Buffer.from(b).toString("base64")

describe("xmEd25519Refusal", () => {
    it("the forgery really passes tweetnacl, so the refusal is needed", () => {
        expect(
            nacl.sign.detached.verify(new TextEncoder().encode(message), FORGED_SIG, IDENTITY_KEY),
        ).toBe(true)
    })

    it("refuses the forged solana link and keeps the honest one", () => {
        expect(xmEd25519Refusal("solana", b64(FORGED_SIG), undefined, bs58.encode(IDENTITY_KEY))).not.toBeNull()
        expect(xmEd25519Refusal("solana", b64(honestSig), undefined, bs58.encode(honest.publicKey))).toBeNull()
    })

    it("refuses the same forgery on ton, near, aptos and multiversx", () => {
        expect(xmEd25519Refusal("ton", b64(FORGED_SIG), hex(IDENTITY_KEY), "EQ...")).not.toBeNull()
        expect(
            xmEd25519Refusal("near", bs58.encode(FORGED_SIG), `ed25519:${bs58.encode(IDENTITY_KEY)}`, "x.near"),
        ).not.toBeNull()
        expect(xmEd25519Refusal("aptos", hex(FORGED_SIG), "0x" + hex(IDENTITY_KEY), "0x1")).not.toBeNull()
        expect(xmEd25519Refusal("egld", hex(FORGED_SIG), undefined, toBech32("erd", IDENTITY_KEY))).not.toBeNull()

        expect(xmEd25519Refusal("ton", b64(honestSig), hex(honest.publicKey), "EQ...")).toBeNull()
        expect(
            xmEd25519Refusal("near", bs58.encode(honestSig), `ed25519:${bs58.encode(honest.publicKey)}`, "x.near"),
        ).toBeNull()
        expect(xmEd25519Refusal("aptos", hex(honestSig), hex(honest.publicKey), "0x1")).toBeNull()
        expect(xmEd25519Refusal("egld", hex(honestSig), undefined, toBech32("erd", honest.publicKey))).toBeNull()
    })

    it("refuses an honest key with S = 0 and leaves other chains and undecodable input to the verify", () => {
        const zeroS = new Uint8Array(honestSig)
        zeroS.fill(0, 32)
        expect(xmEd25519Refusal("solana", b64(zeroS), undefined, bs58.encode(honest.publicKey))).not.toBeNull()
        expect(xmEd25519Refusal("evm", "0x00", undefined, "0xabc")).toBeNull()
        expect(xmEd25519Refusal("solana", "%%%", undefined, "not-base58-0OIl")).toBeNull()
    })

    it("ignores non-string fields and over-long base58 inputs without decoding them", () => {
        const arrayLike = { length: 1e8 } as unknown as string
        const start = performance.now()
        expect(xmEd25519Refusal("solana", arrayLike, undefined, bs58.encode(honest.publicKey))).toBeNull()
        expect(xmEd25519Refusal("ton", arrayLike, hex(honest.publicKey), "EQ...")).toBeNull()
        expect(xmEd25519Refusal("solana", b64(honestSig), undefined, arrayLike)).toBeNull()
        expect(xmEd25519Refusal("ton", b64(honestSig), arrayLike, "EQ...")).toBeNull()
        expect(xmEd25519Refusal("near", "z".repeat(1024), `ed25519:${bs58.encode(honest.publicKey)}`, "x.near")).toBeNull()
        expect(xmEd25519Refusal("solana", b64(honestSig), undefined, "z".repeat(256))).toBeNull()
        // A small-order NEAR key is still refused even when the signature exceeds base58 length.
        expect(
            xmEd25519Refusal("near", "z".repeat(1024), `ed25519:${bs58.encode(IDENTITY_KEY)}`, "x.near"),
        ).not.toBeNull()
        expect(performance.now() - start).toBeLessThan(100)
    })
})
