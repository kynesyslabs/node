import { afterEach, describe, expect, it } from "bun:test"
import { CategorizedLogger, type LogLevel } from "./CategorizedLogger"
import { LOG_MESSAGE_MAX_CHARS } from "src/utilities/logSafe"

const LEVELS: LogLevel[] = ["debug", "info", "warning", "error", "critical"]

function kept(minLevel: LogLevel): LogLevel[] {
    CategorizedLogger.resetInstance()
    const logger = CategorizedLogger.getInstance({ minLevel, terminalOutput: false })
    return LEVELS.filter(level => logger[level]("CORE", `${level} line`) !== null)
}

afterEach(() => CategorizedLogger.resetInstance())

describe("the minimum log level", () => {
    it("keeps every level under debug, the most verbose one", () => {
        expect(kept("debug")).toEqual(LEVELS)
    })

    it("keeps the chosen level and everything more severe", () => {
        expect(kept("info")).toEqual(["info", "warning", "error", "critical"])
        expect(kept("error")).toEqual(["error", "critical"])
        expect(kept("critical")).toEqual(["critical"])
    })
})

describe("the message cap", () => {
    it("stores a capped copy of an oversized message", () => {
        CategorizedLogger.resetInstance()
        const logger = CategorizedLogger.getInstance({ minLevel: "debug", terminalOutput: false })
        const entry = logger.error("CORE", "z".repeat(10 * 1024 * 1024))
        expect(entry).not.toBeNull()
        expect(entry!.message.length).toBeLessThan(LOG_MESSAGE_MAX_CHARS + 64)
    })
})

describe("a log file that falls behind", () => {
    it("drops lines instead of queueing them, and says how many once it drains", () => {
        CategorizedLogger.resetInstance()
        const logger = CategorizedLogger.getInstance({ minLevel: "debug", terminalOutput: false }) as any
        const written: string[] = []
        const stream = { writableLength: 9 * 1024 * 1024, write: (text: string) => written.push(text) }
        logger.getOrCreateStream = () => stream

        for (let i = 0; i < 1000; i++) logger.appendToFile("all.log", `line ${i}\n`)
        expect(written).toEqual([])

        stream.writableLength = 0
        logger.appendToFile("all.log", "after\n")
        expect(written).toEqual(["[logger] dropped 1000 line(s) while writing fell behind\nafter\n"])
    })
})
