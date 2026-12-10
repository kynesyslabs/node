/**
 * Static secret-logging gate (kynesyslabs/node#842, P0-3).
 *
 * Fails the build if any `log.<level>(...)` call references a known secret
 * identifier as a *value* (a variable, property access or template
 * substitution) rather than as plain text. String literals are stripped
 * before the check, so a descriptive message like
 * `log.debug("Deriving a buffer from privateKey...")` is allowed while
 * `log.debug(keypair.privateKey)` or `log.info("key: " + privateKey)` fails.
 *
 * This is the codebase-wide half of #842: PRs #1280 / #1261 removed the bridge
 * key logs; this gate keeps them from coming back anywhere in `src`.
 */
import { describe, expect, test } from "bun:test"
import { readdirSync, readFileSync, statSync } from "fs"
import { join } from "path"

const SRC = join(import.meta.dir, "..")

// Secret identifiers that must never be logged by value.
const SECRET_NAMES = [
    "bridgePrivateKey",
    "privateKey",
    "privKey",
    "shardKey",
    "signingKey",
    "secretKey",
    "mnemonic",
    "seedPhrase",
    "seed_phrase",
]
const SECRET_RE = new RegExp(`\\b(${SECRET_NAMES.join("|")})\\b`)

// A `log.<level>(` call opener. Levels mirror the project logger.
const LOG_CALL_RE =
    /\blog\.(debug|info|warn|warning|error|critical|log|only|custom)\s*\(/

/** Remove the contents of string / template literals so only code remains. */
function stripStringLiterals(line: string): string {
    return line
        .replace(/'(?:[^'\\]|\\.)*'/g, "''")
        .replace(/"(?:[^"\\]|\\.)*"/g, '""')
        // Keep `${...}` substitutions (they are code), blank the rest of the template.
        .replace(/`(?:[^`\\$]|\\.|\$(?!\{))*`/g, "``")
        .replace(/`(?:[^`\\]|\\.)*?\$\{/g, "`${")
}

function tsFiles(dir: string): string[] {
    const out: string[] = []
    for (const entry of readdirSync(dir)) {
        const full = join(dir, entry)
        const st = statSync(full)
        if (st.isDirectory()) {
            if (entry === "node_modules" || entry === "tests" || entry === "__tests__")
                continue
            out.push(...tsFiles(full))
        } else if (
            entry.endsWith(".ts") &&
            !entry.endsWith(".test.ts") &&
            !entry.endsWith(".spec.ts")
        ) {
            out.push(full)
        }
    }
    return out
}

describe("no secret logging (#842)", () => {
    test("no log.* call references a secret identifier by value", () => {
        const offenders: string[] = []
        for (const file of tsFiles(SRC)) {
            const lines = readFileSync(file, "utf8").split("\n")
            lines.forEach((line, i) => {
                if (!LOG_CALL_RE.test(line)) return
                const code = stripStringLiterals(line)
                // Only inspect the argument list after `log.<level>(`.
                const open = code.search(LOG_CALL_RE)
                const args = code.slice(open)
                if (SECRET_RE.test(args)) {
                    offenders.push(`${file.replace(SRC, "src")}:${i + 1}: ${line.trim()}`)
                }
            })
        }
        expect(offenders).toEqual([])
    })
})
