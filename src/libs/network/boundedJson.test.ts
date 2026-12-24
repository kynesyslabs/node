import { describe, expect, it } from "bun:test"

import {
    JSON_BYTES_PER_CONTAINER,
    JsonShapeError,
    MAX_JSON_DEPTH,
    MIN_JSON_CONTAINERS,
    jsonShapeProblem,
    parseBoundedJson,
    topLevelMemberIs,
} from "./boundedJson"

const FOUR_MIB = 4 * 1024 * 1024

describe("parseBoundedJson", () => {
    it("parses ordinary protocol messages unchanged", () => {
        const tx = {
            method: "execute",
            params: [{ content: { data: ["native", { args: ["0xab", "1"] }], gcr_edits: [{ amount: "1" }] }, hash: "0x1" }],
        }
        const text = JSON.stringify(tx)
        expect(parseBoundedJson(text)).toEqual(tx)
    })

    it("parses a block reply carrying a transaction nested as deep as admission allows", async () => {
        const { TX_MAX_NESTING } = await import("src/libs/blockchain/validation/postgresStorable")
        // The transaction object itself is one level; its data fills the rest
        let data: unknown = 1
        for (let i = 0; i < TX_MAX_NESTING - 3; i++) data = [data]
        const tx = { hash: "0x1", content: { data } }
        const reply = { result: 200, response: { block: { number: 1 }, transactions: [tx] }, extra: null }
        expect(parseBoundedJson(JSON.stringify(reply))).toEqual(reply)
    })

    it("accepts nesting up to the depth bound and refuses one level more", () => {
        const at = "[".repeat(MAX_JSON_DEPTH) + "]".repeat(MAX_JSON_DEPTH)
        expect(jsonShapeProblem(at)).toBeNull()
        const over = "[" + at + "]"
        expect(() => parseBoundedJson(over)).toThrow(JsonShapeError)
    })

    it("refuses 4 MiB of nested arrays before parsing, in a few milliseconds", () => {
        const nested = "[".repeat(FOUR_MIB / 2) + "]".repeat(FOUR_MIB / 2)
        const started = performance.now()
        expect(() => parseBoundedJson(nested)).toThrow(JsonShapeError)
        expect(performance.now() - started).toBeLessThan(20)
    })

    it("refuses a flood of shallow containers past the per-byte bound", () => {
        const n = FOUR_MIB / 3
        const flood = "[" + "[],".repeat(n - 1) + "[]]"
        expect(jsonShapeProblem(flood)).toContain("arrays and objects")
        const dense = "[" + "[1,22],".repeat(Math.floor(FOUR_MIB / 7) - 1) + "[1,22]]"
        expect(jsonShapeProblem(dense)).toBeNull()
    })

    it("gives short documents the minimum container allowance", () => {
        const n = MIN_JSON_CONTAINERS - 1
        const small = "[" + "{},".repeat(n - 1) + "{}]"
        expect(small.length / JSON_BYTES_PER_CONTAINER).toBeLessThan(n)
        expect(jsonShapeProblem(small)).toBeNull()
    })

    it("does not count brackets inside strings, escaped quotes included", () => {
        const text = JSON.stringify({ s: "[".repeat(10_000) + '\\"' + "{".repeat(10_000), t: '\\' })
        expect(jsonShapeProblem(text)).toBeNull()
        expect(parseBoundedJson<{ s: string }>(text).s.length).toBe(20_002)
    })

    it("still leaves malformed JSON to JSON.parse", () => {
        expect(() => parseBoundedJson('{"a":"unterminated')).toThrow(SyntaxError)
        expect(() => parseBoundedJson("{]")).toThrow(SyntaxError)
    })
})

describe("topLevelMemberIs", () => {
    const M = "web2ProxyRequest"
    // Each document with whether JSON.parse(doc).method === M.
    const docs: Array<[string, boolean]> = [
        [`{"method":"${M}"}`, true],
        [` {\n "method" :\t"${M}" , "params":[] }`, true],
        [`{"params":[{"method":"${M}"}],"method":"ping"}`, false],
        [`{"params":{"method":"${M}"},"method":"${M}"}`, true],
        [`{"method":"${M}","params":[],"method":"ping"}`, false],
        [`{"method":"ping","params":[],"method":"${M}"}`, true],
        [`{"\\u006dethod":"web2\\u0050roxyRequest"}`, true],
        [`{"me\\thod":"${M}"}`, false],
        [`{"method":"${M}\\u0000"}`, false],
        [`{"method":["${M}"]}`, false],
        [`{"method":{"method":"${M}"}}`, false],
        [`{"method":5,"x":"${M}"}`, false],
        [`{"method":"${M}","method":null}`, false],
        [`{"x":"method","y":"${M}"}`, false],
        [`{"a":{"b":"}"},"c":"\\"","method":"${M}"}`, true],
        [`{"a":"\\\\","method":"${M}"}`, true],
        [`["method","${M}"]`, false],
    ]

    it("agrees with JSON.parse on the method member", () => {
        for (const [doc, expected] of docs) {
            expect((JSON.parse(doc) as { method?: unknown }).method === M).toBe(expected)
            expect([doc, topLevelMemberIs(doc, "method", M)]).toEqual([doc, expected])
        }
    })

    it("finds the member after a large value without parsing it", () => {
        const doc = JSON.stringify({ params: [{ h: "x".repeat(FOUR_MIB) }], method: M })
        expect(topLevelMemberIs(doc, "method", M)).toBe(true)
        expect(topLevelMemberIs(doc.replace(`"${M}"`, '"ping"'), "method", M)).toBe(false)
    })
})

describe("distinct member name bound", () => {
    const keyed = (keys: string[]) => JSON.stringify(keys.map(k => ({ [k]: 0 })))

    it("does not count array index names", () => {
        const keys = Array.from({ length: 50 }, (_, i) => String(4_294_967_294 - i))
        expect(jsonShapeProblem(keyed(keys), { maxKeyNames: 10 })).toBeNull()
    })

    it("counts ten-digit names past the last array index", () => {
        const keys = Array.from({ length: 50 }, (_, i) => String(4_294_967_295 + i))
        expect(jsonShapeProblem(keyed(keys), { maxKeyNames: 10 })).toBe("more than 10 distinct member names")
    })
})
