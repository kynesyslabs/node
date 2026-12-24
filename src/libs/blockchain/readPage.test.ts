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

describe("the caller's page byte cap", () => {
    test("is the public cap for any caller pageReads does not mark trusted, on every page read it runs", async () => {
        const { pageReplyBytes } = await import("./readPage")
        const { pageReads, l2psHistoryReads } = await import("src/libs/network/routines/nodecalls/inFlightCap")
        const { PUBLIC_READ_PAGE_MAX_BYTES, READ_PAGE_MAX_BYTES } = await import("src/utilities/constants")
        const seen: Record<string, number> = {}
        const probe = (name: string) => async () => {
            await Promise.resolve()
            seen[name] = pageReplyBytes(READ_PAGE_MAX_BYTES)
            return { result: 200, response: null, require_reply: false, extra: null }
        }
        await pageReads.run("ip:203.0.113.1", probe("ip"))
        await pageReads.run("key:ab", probe("key"))
        await pageReads.run("trusted:key:cd", probe("trusted"))
        await l2psHistoryReads.run("ip:203.0.113.1", probe("l2ps"))
        expect(seen).toEqual({
            ip: PUBLIC_READ_PAGE_MAX_BYTES,
            key: PUBLIC_READ_PAGE_MAX_BYTES,
            trusted: READ_PAGE_MAX_BYTES,
            l2ps: PUBLIC_READ_PAGE_MAX_BYTES,
        })
        // Outside a page read (the node's own sync) the full cap holds.
        expect(pageReplyBytes(READ_PAGE_MAX_BYTES)).toBe(READ_PAGE_MAX_BYTES)
    })
})
