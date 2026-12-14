import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test"
import type { LogLevel } from "./CategorizedLogger"
import LegacyLoggerAdapter from "./LegacyLoggerAdapter"

it("keeps legacy tag categories and message text", () => {
    const cases: Array<[string, string, string]> = [
        ["[PEER]  connected", "PEER", "connected"],
        ["[missing]  connected", "CORE", "[missing]  connected"],
        ["plain message", "CORE", "plain message"],
        ["[PEER] \nconnected", "PEER", "connected"],
        ["[PEER] connected\nagain", "CORE", "[PEER] connected\nagain"],
        ["[PEER] connected\n", "CORE", "[PEER] connected\n"],
    ]
    const logger = LegacyLoggerAdapter.getCategorizedLogger()
    const error = spyOn(logger, "error").mockImplementation(() => null)
    try {
        for (const [message, category, text] of cases) {
            LegacyLoggerAdapter.error(message)
            expect(error).toHaveBeenLastCalledWith(category, text)
        }
    } finally {
        error.mockRestore()
    }
})

describe("logged errors", () => {
    const logger = LegacyLoggerAdapter.getCategorizedLogger()
    let minLevel: LogLevel
    let terminal: ReturnType<typeof spyOn>

    beforeEach(() => {
        minLevel = logger.getConfig().minLevel
        logger.setMinLevel("error")
        terminal = spyOn(logger as any, "writeToTerminal").mockImplementation(() => {})
    })

    afterEach(() => {
        terminal.mockRestore()
        logger.setMinLevel(minLevel)
    })

    for (const prefix of ["", "[PEER] "]) {
        it(`counts omitted characters once for ${prefix.trim() || "untagged"} errors`, () => {
            const entry = LegacyLoggerAdapter.error(prefix + "x".repeat(65536))
            expect(entry?.message).toBe("x".repeat(16384) + "... [49152 more characters]")
        })
    }

    it("parses long whitespace followed by a multiline body within 500 ms", () => {
        const message = "[PEER] " + " ".repeat(65536) + "x\ny"
        const start = performance.now()
        const entry = LegacyLoggerAdapter.error(message)
        expect(performance.now() - start).toBeLessThan(500)
        expect(entry?.category).toBe("CORE")
    })
})

it("routes the full parsed body to every legacy level", () => {
    const text = "x".repeat(65536)
    const message = "[PEER] " + text
    const logger = LegacyLoggerAdapter.getCategorizedLogger()
    for (const level of ["info", "debug", "warning", "critical", "error"] as const) {
        const method = spyOn(logger, level).mockImplementation(() => null)
        try {
            LegacyLoggerAdapter[level](message)
            expect(method).toHaveBeenLastCalledWith("PEER", text)
        } finally {
            method.mockRestore()
        }
    }
})
