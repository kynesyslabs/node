/**
 * signatureBytesOf with the SDK's own hex decoder, which throws on what is
 * not hex. The lengths are those the SDK's signer produces: ed25519 64 bytes,
 * ML-DSA-65 3309, Falcon a length that varies from one signature to the next.
 */
import { describe, expect, it } from "bun:test"
import { signatureBytesOf } from "./signatureBytes"

describe("signatureBytesOf", () => {
    it("returns the bytes of a hex string of the algorithm's signature length", () => {
        expect(signatureBytesOf("ed25519", "ab".repeat(64))).toEqual(new Uint8Array(64).fill(0xab))
        expect(signatureBytesOf("ed25519", "0x" + "ab".repeat(64))?.length).toBe(64)
        expect(signatureBytesOf("ml-dsa", "ab".repeat(3309))?.length).toBe(3309)
    })

    it("returns null for a value that is not a hex string", () => {
        for (const value of ["zz", "0e0", "0xzz", 7, null, undefined, {}, ["ab"]]) {
            expect(signatureBytesOf("ed25519", value)).toBeNull()
        }
    })

    it("returns null for hex of another length than the algorithm's signatures have", () => {
        for (const value of ["", "0e0e0e", "ab".repeat(63), "ab".repeat(65)]) {
            expect(signatureBytesOf("ed25519", value)).toBeNull()
        }
        expect(signatureBytesOf("ml-dsa", "ab".repeat(64))).toBeNull()
    })

    it("has no length rule for an algorithm whose signatures vary in length", () => {
        expect(signatureBytesOf("falcon", "0e0e0e")?.length).toBe(3)
        expect(signatureBytesOf("falcon", "ab".repeat(655))?.length).toBe(655)
        expect(signatureBytesOf("falcon", "zz")).toBeNull()
    })

    it("has no length rule for a name that is no algorithm, inherited keys included", () => {
        expect(signatureBytesOf("constructor", "0e0e0e")?.length).toBe(3)
    })
})
