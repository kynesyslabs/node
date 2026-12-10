/**
 * Static secret-logging gate (kynesyslabs/node#842, P0-3).
 *
 * Fails the build if any `log.<level>(...)` call references a known secret
 * identifier as a *value* — a bare variable, a dotted or bracketed property
 * access, or a template substitution — rather than as plain text. String and
 * template *text* is stripped first (template `${...}` expressions are kept),
 * so a descriptive message like `log.debug("Deriving ... privateKey ...")` or
 * `log.info(\`loaded ${count} privateKey entries\`)` is allowed, while
 * `log.debug(keypair.privateKey)`, `log.debug(keypair["privateKey"])`,
 * `log.info("key: " + privateKey)` and the multiline form
 * `log.debug(\n    keypair.privateKey,\n)` all fail.
 *
 * This is the codebase-wide half of #842: PRs #1280 / #1261 removed the bridge
 * key logs; this gate keeps them from coming back anywhere in `src`.
 *
 * NOTE: run under `bun test`. For this to block merges it must be invoked by a
 * pull-request CI job; see CONTRIBUTING.md.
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
const NAMES = SECRET_NAMES.join("|")
// A secret used as a value: `.privateKey`, bare `privateKey`, or `["privateKey"]`.
// A trailing size accessor (`.length` / `.byteLength` / `.size`) is allowed —
// logging how many bytes a key has is a safe diagnostic, not the key itself.
const VALUE_RE = new RegExp(
    `(?:\\.|\\b)(${NAMES})\\b(?!\\s*\\.\\s*(?:length|byteLength|size)\\b)`,
)
const BRACKET_RE = new RegExp(`\\[\\s*["'](${NAMES})["']\\s*\\]`)

const LOG_OPENER = /\blog\.(?:debug|info|warn|warning|error|critical|log|only|custom)\s*\(/g

/** Remove `//` and `/* *\/` comments so their text is never scanned. */
function stripComments(src: string): string {
    return src
        .replace(/\/\*[\s\S]*?\*\//g, " ")
        .replace(/(^|[^:])\/\/[^\n]*/g, "$1")
}

/**
 * Blank the *text* of string and template literals, keeping template `${...}`
 * expressions (which are code). Bracket-access keys like ["privateKey"] are
 * checked separately on the un-stripped span, so losing them here is fine.
 */
function stripLiteralText(code: string): string {
    return code
        .replace(/'(?:[^'\\]|\\.)*'/g, "''")
        .replace(/"(?:[^"\\]|\\.)*"/g, '""')
        .replace(/`(?:[^`\\]|\\.)*`/g, (lit) => {
            const exprs = [...lit.matchAll(/\$\{([^}]*)\}/g)].map((m) => m[1]).join(" ")
            return "`" + exprs + "`"
        })
}

/** Every `log.<level>(...)` call span, paren-balanced so multiline calls are whole. */
function logCallSpans(src: string): string[] {
    const spans: string[] = []
    LOG_OPENER.lastIndex = 0
    let m: RegExpExecArray | null
    while ((m = LOG_OPENER.exec(src))) {
        let depth = 0
        let end = m.index + m[0].length - 1 // position of '('
        for (let j = end; j < src.length; j++) {
            const c = src[j]
            if (c === "(") depth++
            else if (c === ")") {
                depth--
                if (depth === 0) {
                    end = j
                    break
                }
            }
        }
        spans.push(src.slice(m.index, end + 1))
    }
    return spans
}

function tsFiles(dir: string): string[] {
    const out: string[] = []
    for (const entry of readdirSync(dir)) {
        const full = join(dir, entry)
        if (statSync(full).isDirectory()) {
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

/** Returns the matched secret name if `span` logs one by value, else null. */
export function secretLoggedByValue(span: string): string | null {
    const bracket = BRACKET_RE.exec(span)
    if (bracket) return bracket[1]
    const value = VALUE_RE.exec(stripLiteralText(span))
    if (value) return value[1]
    return null
}

describe("no secret logging (#842)", () => {
    test("no log.* call references a secret identifier by value", () => {
        const offenders: string[] = []
        for (const file of tsFiles(SRC)) {
            const src = stripComments(readFileSync(file, "utf8"))
            for (const span of logCallSpans(src)) {
                const hit = secretLoggedByValue(span)
                if (hit) {
                    offenders.push(
                        `${file.replace(SRC, "src")}: logs '${hit}' -> ${span.replace(/\s+/g, " ").slice(0, 120)}`,
                    )
                }
            }
        }
        expect(offenders).toEqual([])
    })

    // Guards for the scanner itself, including the review findings on #1356.
    test("scanner catches value logs and allows descriptive text", () => {
        const bad = [
            'log.debug(keypair.privateKey)',
            'log.debug(keypair["privateKey"])',
            'log.info("key: " + privateKey)',
            "log.debug(\n    keypair.privateKey,\n)",
            "log.info(`key: ${privateKey}`)",
        ]
        for (const s of bad) expect(secretLoggedByValue(s)).not.toBeNull()

        const ok = [
            'log.debug("Deriving a buffer from privateKey...")',
            "log.info(`loaded ${count} privateKey entries`)",
            'log.info("Private Key: [redacted]")',
            "log.warning(`privateKey=${privateKey.length} bytes`)",
            "log.debug(`key byteLength ${keypair.privateKey.byteLength}`)",
        ]
        for (const s of ok) expect(secretLoggedByValue(s)).toBeNull()
    })
})
