import { describe, expect, it } from "bun:test"
import { canonicalJson } from "./canonicalJson"
import { jcsCanonicalize } from "./jcs"

describe("canonicalJson", () => {
    it("spells primitives as JSON.stringify does", () => {
        expect(canonicalJson(null)).toBe("null")
        expect(canonicalJson(true)).toBe("true")
        expect(canonicalJson(false)).toBe("false")
        expect(canonicalJson(0)).toBe("0")
        expect(canonicalJson("a\"b\\c\n")).toBe("\"a\\\"b\\\\c\\n\"")
    })

    it("accepts every finite number, floats included", () => {
        const cases: [number, string][] = [
            [1.5, "1.5"],
            [0.1 + 0.2, "0.30000000000000004"],
            [-3.25, "-3.25"],
            [1e21, "1e+21"],
            [1e-7, "1e-7"],
            [Number.MAX_SAFE_INTEGER + 2, "9007199254740992"],
            [Number.MAX_VALUE, "1.7976931348623157e+308"],
            [Number.MIN_VALUE, "5e-324"],
        ]
        for (const [n, spelled] of cases) {
            expect(canonicalJson(n)).toBe(spelled)
            expect(canonicalJson({ n })).toBe(`{"n":${spelled}}`)
        }
    })

    it("spells negative zero as 0", () => {
        expect(canonicalJson(-0)).toBe("0")
        expect(canonicalJson([-0, 0])).toBe("[0,0]")
    })

    it("sorts keys at every depth and keeps array order", () => {
        const value = { b: 1, a: { d: [3, { z: 1, y: 2 }, 1], c: null }, A: true, "": 0 }
        expect(canonicalJson(value)).toBe(
            "{\"\":0,\"A\":true,\"a\":{\"c\":null,\"d\":[3,{\"y\":2,\"z\":1},1]},\"b\":1}",
        )
    })

    it("does not depend on insertion order", () => {
        const a = { x: 1, y: { p: 1, q: 2 }, z: [1, 2] }
        const b = { z: [1, 2], y: { q: 2, p: 1 }, x: 1 }
        expect(canonicalJson(a)).toBe(canonicalJson(b))
    })

    it("sorts keys by UTF-16 code units, not code points", () => {
        // U+FF61 sorts before U+1F600 by code point, but after it by UTF-16
        // code unit: the pair starts with 0xD83D, below 0xFF61.
        const value = { "｡": 1, "\u{1f600}": 2, "é": 3, z: 4 }
        expect(canonicalJson(value)).toBe("{\"z\":4,\"é\":3,\"\u{1f600}\":2,\"｡\":1}")
    })

    it("does not normalize strings or keys", () => {
        const composed = "é"
        const decomposed = "é"
        expect(canonicalJson(composed)).not.toBe(canonicalJson(decomposed))
        expect(canonicalJson({ [decomposed]: decomposed })).toBe(`{"${decomposed}":"${decomposed}"}`)
        // Where JCS would collapse them.
        expect(jcsCanonicalize(decomposed)).toBe(jcsCanonicalize(composed))
    })

    it("keeps non-ASCII text as is and escapes lone surrogates", () => {
        expect(canonicalJson("日本語 \u{1f600}")).toBe("\"日本語 \u{1f600}\"")
        expect(canonicalJson("\ud800")).toBe("\"\\ud800\"")
    })

    it("follows JSON for undefined, functions and symbols below the top level", () => {
        expect(canonicalJson({ a: undefined, b: () => 1, c: Symbol("s"), d: 1 })).toBe("{\"d\":1}")
        expect(canonicalJson([undefined, () => 1, Symbol("s")])).toBe("[null,null,null]")
    })

    it("spells array holes as null, like JSON.stringify", () => {
        // eslint-disable-next-line no-sparse-arrays
        const sparse = [1, , 3]
        expect(canonicalJson(sparse)).toBe("[1,null,3]")
        expect(canonicalJson(new Array(2))).toBe("[null,null]")
        expect(canonicalJson({ a: new Array(1) })).toBe(JSON.stringify({ a: new Array(1) }))
    })

    it("honours toJSON and unwraps boxed primitives, like JSON.stringify", () => {
        const date = new Date(Date.UTC(2026, 10, 4, 12, 0, 0))
        expect(canonicalJson({ at: date })).toBe("{\"at\":\"2026-11-04T12:00:00.000Z\"}")
        expect(canonicalJson([new Number(2), new String("s"), new Boolean(false)])).toBe("[2,\"s\",false]")
    })

    it("equals the canonical form of its JSON round trip", () => {
        const value = {
            n: [1.5, -0, 1e21],
            s: "é",
            nested: { b: [true, null, undefined], a: new Date(0) },
            gone: undefined,
        }
        expect(canonicalJson(JSON.parse(JSON.stringify(value)))).toBe(canonicalJson(value))
    })

    it("accepts shared references that are not cycles", () => {
        const shared = { k: 1 }
        expect(canonicalJson({ a: shared, b: [shared, shared] })).toBe("{\"a\":{\"k\":1},\"b\":[{\"k\":1},{\"k\":1}]}")
    })

    it("refuses values JSON cannot carry faithfully", () => {
        expect(() => canonicalJson(undefined)).toThrow()
        expect(() => canonicalJson(() => 1)).toThrow()
        expect(() => canonicalJson(Symbol("s"))).toThrow()
        expect(() => canonicalJson(Number.NaN)).toThrow()
        expect(() => canonicalJson({ a: Number.POSITIVE_INFINITY })).toThrow()
        expect(() => canonicalJson([Number.NEGATIVE_INFINITY])).toThrow()
        expect(() => canonicalJson(10n)).toThrow()
        expect(() => canonicalJson({ a: 10n })).toThrow()
        expect(() => canonicalJson(new Map([["a", 1]]))).toThrow()
        expect(() => canonicalJson({ s: new Set([1]) })).toThrow()
        expect(() => canonicalJson(new Uint8Array([1]))).toThrow()
    })

    it("refuses cycles", () => {
        const obj: Record<string, unknown> = { a: 1 }
        obj.self = obj
        expect(() => canonicalJson(obj)).toThrow(/circular/)
        const arr: unknown[] = [1]
        arr.push({ back: arr })
        expect(() => canonicalJson(arr)).toThrow(/circular/)
    })

    it("spells a value of any depth without reaching the call stack", () => {
        let deep: unknown = 1
        for (let i = 0; i < 20_000; i++) deep = i % 2 ? { b: deep, a: i } : [deep, null]
        const out = canonicalJson(deep)
        expect(out.length).toBeGreaterThan(100_000)
        expect(out.startsWith('{"a":19999,"b":[')).toBe(true)
    })

    it("spells as the recursive walk did, member for member", () => {
        let seed = 7
        const rand = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648
        const gen = (depth: number): unknown => {
            const r = rand()
            if (depth > 5 || r < 0.3) {
                return [null, true, false, 0, -0, 1.5, 1e21, "s\u00e9", "\ud800", undefined][Math.floor(rand() * 10)]
            }
            if (r < 0.55) return Array.from({ length: Math.floor(rand() * 4) }, () => gen(depth + 1))
            if (r < 0.6) return new Date(Math.floor(rand() * 1e12))
            const obj: Record<string, unknown> = {}
            for (let i = 0; i < Math.floor(rand() * 5); i++) obj[["z", "a", "B", "\u00e9", "10", "2"][i]] = gen(depth + 1)
            return obj
        }
        for (let i = 0; i < 500; i++) {
            const value = { v: gen(0), holes: [1, , 3] }
            expect(canonicalJson(value)).toBe(recursiveReference(value))
        }
    })

    it("keeps refusing cycles and allowing shared members", () => {
        const shared = { x: 1 }
        expect(canonicalJson({ a: shared, b: [shared] })).toBe('{"a":{"x":1},"b":[{"x":1}]}')
        const cyclic: any = { a: [] }
        cyclic.a.push(cyclic)
        expect(() => canonicalJson(cyclic)).toThrow("circular reference")
    })
})

/** The recursive walk canonicalJson replaced: its output is the reference. */
function recursiveReference(raw: unknown, key = ""): string | undefined {
    let value = raw
    if (value !== null && typeof value === "object" && typeof (value as any).toJSON === "function") {
        value = (value as any).toJSON(key)
    }
    if (value === null) return "null"
    if (typeof value !== "object") {
        return value === undefined || typeof value === "function" ? undefined : JSON.stringify(value)
    }
    if (Array.isArray(value)) {
        return `[${Array.from(value, (item, i) => recursiveReference(item, String(i)) ?? "null").join(",")}]`
    }
    const members: string[] = []
    for (const k of Object.keys(value).sort()) {
        const v = recursiveReference((value as Record<string, unknown>)[k], k)
        if (v !== undefined) members.push(`${JSON.stringify(k)}:${v}`)
    }
    return `{${members.join(",")}}`
}
