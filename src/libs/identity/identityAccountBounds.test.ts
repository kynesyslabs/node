/**
 * One account's stored identities are bounded in count and bytes, measured
 * on the state an edit leaves: growth past a bound is refused, an in-place
 * replacement or a shrink is not.
 */
import { describe, expect, it } from "bun:test"

import {
    IDENTITY_ACCOUNT_MAX_BYTES,
    IDENTITY_ACCOUNT_MAX_ENTRIES,
    countIdentityEntries,
    identityAccountGrowthRefusal,
    identityAccountSize,
} from "./identityAccountBounds"

const size = (entries: number, bytes = 100) => ({ entries, bytes })

describe("identity account bounds", () => {
    it("counts the entries of every list in the tree", () => {
        expect(countIdentityEntries({ xm: { eth: { mainnet: [1, 2] } }, web2: { twitter: [1] }, ud: [1, 2, 3] })).toBe(6)
        expect(countIdentityEntries({})).toBe(0)
        expect(countIdentityEntries(null)).toBe(0)
    })

    it("measures bytes as the stored JSON, separators included", () => {
        const ud = { ud: [{ domain: "a" }, { domain: "b" }] }
        expect(identityAccountSize(ud)).toEqual({ entries: 2, bytes: JSON.stringify(ud).length })
    })

    it("refuses growth past the entry bound, a multi-entry link included", () => {
        const max = IDENTITY_ACCOUNT_MAX_ENTRIES
        expect(identityAccountGrowthRefusal(size(max - 1), size(max))).toBeNull()
        expect(identityAccountGrowthRefusal(size(max - 1), size(max + 1))).toContain("entries")
        expect(identityAccountGrowthRefusal(size(max), size(max))).toBeNull()
        expect(identityAccountGrowthRefusal(size(max + 5), size(max + 4))).toBeNull()
    })

    it("refuses growth past the byte bound, not a replacement or a shrink", () => {
        const max = IDENTITY_ACCOUNT_MAX_BYTES
        expect(identityAccountGrowthRefusal(size(1, max - 10), size(2, max))).toBeNull()
        expect(identityAccountGrowthRefusal(size(1, max - 10), size(2, max + 1))).toContain("bytes")
        expect(identityAccountGrowthRefusal(size(1, max + 50), size(1, max + 50))).toBeNull()
        expect(identityAccountGrowthRefusal(size(1, max + 50), size(1, max + 40))).toBeNull()
    })
})
