import { afterEach, describe, expect, it } from "bun:test"
import path from "node:path"
import fs from "node:fs"
import os from "node:os"
import { CategorizedLogger, LOG_PENDING_MAX_BYTES, type LogLevel } from "./CategorizedLogger"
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

describe("a terminal that falls behind", () => {
    it("drops lines once its unflushed bytes pass the cap, and says how many after", () => {
        CategorizedLogger.resetInstance()
        const logger = CategorizedLogger.getInstance({ minLevel: "debug", terminalOutput: false }) as any
        const written: string[] = []
        const flushed: Array<() => void> = []
        const realWrite = process.stdout.write
        ;(process.stdout as any).write = (text: string, cb: () => void) => {
            written.push(text)
            flushed.push(cb)
            return false
        }
        try {
            const line = "y".repeat(1024)
            for (let i = 0; i < 12 * 1024; i++) {
                logger.terminalBuffer.push(line)
                logger.flushTerminalBuffer()
            }
            expect(logger.terminalUnflushedBytes).toBeLessThanOrEqual(LOG_PENDING_MAX_BYTES + 1025)
            const kept = written.length
            expect(logger.droppedTerminalLines).toBe(12 * 1024 - kept)

            for (const cb of flushed.splice(0)) cb()
            expect(logger.terminalUnflushedBytes).toBe(0)
            logger.terminalBuffer.push("after")
            logger.flushTerminalBuffer()
            expect(written.at(-1)).toBe(`[logger] dropped ${12 * 1024 - kept} line(s) while the terminal fell behind\nafter\n`)
        } finally {
            ;(process.stdout as any).write = realWrite
        }
    })

    it("stays bounded on a real stdout pipe nobody reads", async () => {
        // A pipe from Bun.spawn is drained by the parent, so the child's
        // stdout goes to a FIFO that is held open and never read instead.
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "stalled-stdout-"))
        const fifo = path.join(dir, "stdout")
        expect(Bun.spawnSync(["mkfifo", fifo]).exitCode).toBe(0)
        const reader = fs.openSync(fifo, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK)
        let report: string
        try {
            const fixture = path.join(import.meta.dir, "__fixtures__/stalledStdoutLogger.ts")
            const child = Bun.spawn(
                ["sh", "-c", 'exec "$0" "$1" > "$2"', process.execPath, fixture, fifo],
                { stdout: "ignore", stderr: "pipe" },
            )
            report = await new Response(child.stderr).text()
            await child.exited
        } finally {
            fs.closeSync(reader)
            fs.rmSync(dir, { recursive: true, force: true })
        }
        const { peak, dropped } = JSON.parse(report.trim().split("\n").at(-1)!)
        expect(peak).toBeLessThanOrEqual(LOG_PENDING_MAX_BYTES + 64 * 1024)
        expect(dropped).toBeGreaterThan(0)
    }, 60_000)
})

describe("batched log output", () => {
    const setup = () => {
        CategorizedLogger.resetInstance()
        const logger = CategorizedLogger.getInstance({ minLevel: "debug", terminalOutput: true }) as any
        const files: Array<[string, string]> = []
        logger.logsInitialized = true
        logger.appendToFile = (name: string, text: string) => files.push([name, text])
        const terminal: string[] = []
        const realWrite = process.stdout.write
        ;(process.stdout as any).write = (text: string) => terminal.push(text)
        return { logger, files, terminal, restore: () => ((process.stdout as any).write = realWrite) }
    }

    it("writes queued lines as one batch per file, in order, after the flush delay", async () => {
        const { logger, files, terminal, restore } = setup()
        try {
            logger.info("CORE", "one")
            logger.debug("CORE", "two")
            logger.info("CORE", "three")
            expect(files).toEqual([])
            await new Promise(r => setTimeout(r, 120))
            const all = files.filter(([name]) => name === "all.log")
            expect(all).toHaveLength(1)
            expect(all[0][1].split("\n").filter(Boolean).map(l => l.split("] ").at(-1))).toEqual(["one", "two", "three"])
            // Debug lines reach the files, not the terminal
            expect(terminal.join("")).toContain("one")
            expect(terminal.join("")).toContain("three")
            expect(terminal.join("")).not.toContain("two")
        } finally {
            restore()
        }
    })

    it("writes an error at once, with the lines queued before it", () => {
        const { logger, files, restore } = setup()
        try {
            logger.info("CORE", "before")
            logger.error("CORE", "boom")
            const all = files.filter(([name]) => name === "all.log")
            expect(all).toHaveLength(1)
            expect(all[0][1]).toContain("before")
            expect(all[0][1]).toContain("boom")
        } finally {
            restore()
        }
    })
})
