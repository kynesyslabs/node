import { describe, expect, it } from "bun:test"
import { checkUdDomain, UD_DOMAIN_MAX_LENGTH } from "./udDomain"

describe("checkUdDomain", () => {
    it("accepts ordinary domains", () => {
        for (const d of ["brad.crypto", "partner-engineering.demos", "a.x", "Brad.Crypto", "0xabc.nft"]) {
            expect(checkUdDomain(d)).toBe(d)
        }
    })

    it("refuses oversized and malformed input before it is hashed", () => {
        const long = `${"a".repeat(60)}.`.repeat(5) + "crypto"
        expect(long.length).toBeGreaterThan(UD_DOMAIN_MAX_LENGTH)
        for (const d of [long, "x".repeat(4 << 20), "", "crypto", "a..b", "-a.crypto", "a-.crypto", "a b.crypto", `${"a".repeat(64)}.crypto`, 42, null, {}]) {
            expect(() => checkUdDomain(d)).toThrow("Invalid domain")
        }
    })

    it("answers a 4 MiB domain in well under a millisecond per call", () => {
        const huge = "a".repeat(4 << 20)
        const started = performance.now()
        for (let i = 0; i < 100; i++) expect(() => checkUdDomain(huge)).toThrow()
        expect(performance.now() - started).toBeLessThan(100)
    })
})
