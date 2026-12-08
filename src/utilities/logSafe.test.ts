import { describe, expect, it } from "bun:test"
import { LOG_MESSAGE_MAX_CHARS, capLogMessage, jsonForLog, sanitizeForLog } from "./logSafe"

describe("sanitizeForLog", () => {
    it("drops line breaks and other control characters", () => {
        expect(sanitizeForLog("ab\r\ncd\u0000e\u001b[31mf g h\u0085i")).toBe("abcde[31mfghi")
    })

    it("caps the length and marks the cut", () => {
        expect(sanitizeForLog("x".repeat(500), 10)).toBe("xxxxxxxxxx...")
        expect(sanitizeForLog("short", 10)).toBe("short")
    })

    it("renders a non-string without throwing", () => {
        expect(sanitizeForLog(undefined)).toBe("undefined")
        expect(sanitizeForLog({ toString: () => "a\nb" })).toBe("ab")
    })
})

describe("capLogMessage", () => {
    it("keeps a message within the cap as it is", () => {
        expect(capLogMessage("short")).toBe("short")
        const exact = "x".repeat(LOG_MESSAGE_MAX_CHARS)
        expect(capLogMessage(exact)).toBe(exact)
    })

    it("cuts a 10 MiB message to the cap and says how much was cut", () => {
        const huge = "y".repeat(10 * 1024 * 1024)
        const capped = capLogMessage(huge)
        expect(capped.length).toBeLessThan(LOG_MESSAGE_MAX_CHARS + 64)
        expect(capped.endsWith(`[${huge.length - LOG_MESSAGE_MAX_CHARS} more characters]`)).toBe(true)
    })
})

describe("jsonForLog", () => {
    it("prints one capped line for deep or large client data", () => {
        const edits = Array.from({ length: 10_000 }, (_, i) => ({ i, note: "a\nb" }))
        const line = jsonForLog(edits, 100)
        expect(line.length).toBe(103)
        expect(line).not.toContain("\n")
    })

    it("prints bigints and survives a cycle", () => {
        expect(jsonForLog({ amount: 10n })).toBe('{"amount":"10"}')
        const cyclic: Record<string, unknown> = {}
        cyclic.self = cyclic
        expect(jsonForLog(cyclic)).toStartWith("unprintable (")
    })
})
