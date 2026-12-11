import { describe, expect, test } from "bun:test"
import { leadingWithinBytes } from "./readPage"

describe("leadingWithinBytes", () => {
    const rows = (sizes: number[]) => sizes.map((bytes, i) => ({ key: 100 - i, bytes: String(bytes) }))

    test("keeps the leading rows within the cap, in order", () => {
        expect(leadingWithinBytes(rows([4, 4, 4, 4]), 10)).toEqual([100, 99])
    })

    test("stops at the first row past the cap, even if a later one fits", () => {
        expect(leadingWithinBytes(rows([4, 9, 1]), 10)).toEqual([100])
    })

    test("always keeps the first row, so a page past the cap still advances", () => {
        expect(leadingWithinBytes(rows([50, 1]), 10)).toEqual([100])
    })

    test("an empty page stays empty", () => {
        expect(leadingWithinBytes([], 10)).toEqual([])
    })
})
