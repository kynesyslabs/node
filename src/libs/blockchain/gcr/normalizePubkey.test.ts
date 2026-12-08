import { describe, expect, it } from "bun:test"
import { foldAddress } from "./normalizePubkey"

describe("foldAddress", () => {
    const lower = "0x" + "ab".repeat(32)

    it("lowercases a hex address, with or without 0x", () => {
        expect(foldAddress("0x" + "AB".repeat(32))).toBe(lower)
        expect(foldAddress("Ab".repeat(32))).toBe(lower.slice(2))
        expect(foldAddress(lower)).toBe(lower)
    })

    it("leaves anything that is not hex as it is", () => {
        expect(foldAddress("stor-ABCDEF")).toBe("stor-ABCDEF")
        expect(foldAddress("")).toBe("")
        expect(foldAddress(undefined)).toBeUndefined()
        expect(foldAddress(7 as unknown)).toBe(7)
    })
})
