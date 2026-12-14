/**
 * Public log routes serve the tail of each log file, read from an offset, so
 * a large log never has to be loaded whole.
 */

import { afterAll, describe, expect, it } from "bun:test"
import fs from "fs"
import os from "os"
import path from "path"
import { readTail } from "./LegacyLoggerAdapter"

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "log-tail-"))
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }))

describe("readTail", () => {
    it("returns a small file whole", () => {
        const file = path.join(dir, "small.log")
        fs.writeFileSync(file, "one\ntwo\n")
        expect(readTail(file, 1024)).toBe("one\ntwo\n")
    })

    it("returns only the last bytes of a large file and marks the cut", () => {
        const file = path.join(dir, "large.log")
        fs.writeFileSync(file, "a".repeat(4 * 1024 * 1024) + "END")
        const tail = readTail(file, 1024)!
        expect(tail.endsWith("END")).toBe(true)
        expect(tail).toStartWith(`... [${4 * 1024 * 1024 + 3 - 1024} earlier bytes]`)
        expect(tail.length).toBeLessThan(1100)
    })

    it("returns null for a file it cannot read", () => {
        expect(readTail(path.join(dir, "missing.log"), 1024)).toBeNull()
    })
})
