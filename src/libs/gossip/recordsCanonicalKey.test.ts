/**
 * A heights record names its key in one spelling only, the one a node
 * writes for its own key, so one key cannot be tracked as several.
 */
import { describe, expect, it } from "bun:test"
import { uint8ArrayToHex } from "@kynesyslabs/demosdk/encryption"
import { isCanonicalPubkey } from "./records"

const key = uint8ArrayToHex(new Uint8Array(32).fill(0xab))

describe("isCanonicalPubkey", () => {
    it("accepts the spelling a node writes for its own key", () => {
        expect(isCanonicalPubkey(key)).toBe(true)
        expect(isCanonicalPubkey(uint8ArrayToHex(new Uint8Array(1952).fill(1)))).toBe(true)
    })

    it("refuses every other spelling of the same key", () => {
        for (const variant of [key.toUpperCase(), "0X" + key.slice(2), key.slice(2), key.slice(0, 4) + key.slice(4).toUpperCase(), " " + key, key + "\n", key + "0"]) {
            expect(isCanonicalPubkey(variant)).toBe(false)
        }
    })

    it("refuses keys outside the sizes the signing algorithms use", () => {
        expect(isCanonicalPubkey("0x" + "ab".repeat(31))).toBe(false)
        expect(isCanonicalPubkey("0x" + "ab".repeat(2593))).toBe(false)
    })
})
