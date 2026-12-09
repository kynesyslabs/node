// Run by CategorizedLogger.level.test.ts with stdout on a pipe nobody reads:
// logs ~24 MB to the terminal and reports what the logger kept unflushed.
import fs from "node:fs"
import { CategorizedLogger } from "../CategorizedLogger"

const logger = CategorizedLogger.getInstance({ minLevel: "debug", terminalOutput: true }) as any
logger.appendToFile = () => {}
const message = "x".repeat(1000)
let peak = 0
for (let i = 0; i < 24 * 1024; i++) {
    logger.info("CORE", message)
    peak = Math.max(peak, logger.terminalUnflushedBytes)
}
fs.writeSync(2, JSON.stringify({ peak, dropped: logger.droppedTerminalLines }) + "\n")
process.exit(0)
