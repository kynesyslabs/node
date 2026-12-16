/**
 * Admission turns away an ed25519 signature the native verify refuses
 * before the library's pure-JS verify runs; anything it cannot judge alone
 * is left to the full check.
 */
import { describe, expect, it } from "bun:test"
import { generateKeyPairSync, sign } from "node:crypto"

import { txSignaturePreimage } from "../../crypto/txSignaturePreimage"
import { ed25519RefusedNatively } from "./txValidator"

const { publicKey, privateKey } = generateKeyPairSync("ed25519")
const from = "0x" + publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("hex")
const domain = { active: true, chainId: 7 }
const hash = "ab".repeat(32)
const signed = (data: string, overrides: Record<string, unknown> = {}) =>
    ({
        hash,
        content: { from, from_ed25519_address: from, ...overrides },
        signature: { type: "ed25519", data },
    }) as never
const good = sign(null, txSignaturePreimage(hash, domain.chainId, domain.active), privateKey).toString("hex")

describe("ed25519RefusedNatively", () => {
    it("passes a valid signature on to the full check", () => {
        expect(ed25519RefusedNatively(signed(good), domain)).toBe(false)
    })

    it("refuses a wrong signature, one under another domain, and a short one", () => {
        const flipped = (good[0] === "0" ? "1" : "0") + good.slice(1)
        expect(ed25519RefusedNatively(signed(flipped), domain)).toBe(true)
        expect(ed25519RefusedNatively(signed(good), { active: true, chainId: 8 })).toBe(true)
        expect(ed25519RefusedNatively(signed(good.slice(2)), domain)).toBe(true)
    })

    it("leaves to the full check what it cannot judge alone", () => {
        const other = "0x" + "cd".repeat(32)
        expect(ed25519RefusedNatively(signed("00".repeat(64), { from_ed25519_address: other }), domain)).toBe(false)
        expect(ed25519RefusedNatively(signed("zz"), domain)).toBe(false)
        expect(ed25519RefusedNatively(signed("00".repeat(64)), { ...domain, l2psUid: "s" })).toBe(false)
        const pqc = { ...(signed("00".repeat(64)) as object), signature: { type: "ml-dsa", data: "00" } }
        expect(ed25519RefusedNatively(pqc as never, domain)).toBe(false)
    })

    it("refuses a post-quantum transaction whose ed25519 co-signature fails", () => {
        const pqc = (coSignature: string) =>
            ({ ...(signed("00".repeat(64)) as object), signature: { type: "falcon", data: "00" }, ed25519_signature: coSignature }) as never
        expect(ed25519RefusedNatively(pqc(good), domain)).toBe(false)
        expect(ed25519RefusedNatively(pqc("00".repeat(64)), domain)).toBe(true)
        expect(ed25519RefusedNatively(pqc(good), { active: true, chainId: 8 })).toBe(true)
        expect(ed25519RefusedNatively(pqc("zz"), domain)).toBe(false)
    })
})
