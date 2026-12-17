/**
 * One account's stored identities are bounded in count and bytes: a new
 * link past either bound is refused at apply, while a removal and the
 * rollback of a removal (which restores what a block held) still apply.
 */
import { describe, expect, it } from "bun:test"

import {
    IDENTITY_ACCOUNT_MAX_BYTES,
    IDENTITY_ACCOUNT_MAX_ENTRIES,
    countIdentityEntries,
    identityAccountRefusal,
} from "./identityAccountBounds"

const filled = (n: number) => ({
    xm: { eth: { mainnet: Array.from({ length: n }, (_, i) => ({ address: `0x${i}` })) } },
    web2: {},
    pqc: {},
    ud: [],
})

describe("identity account bounds", () => {
    it("counts the entries of every list in the tree", () => {
        expect(countIdentityEntries({ xm: { eth: { mainnet: [1, 2] } }, web2: { twitter: [1] }, ud: [1, 2, 3] })).toBe(6)
        expect(countIdentityEntries({})).toBe(0)
        expect(countIdentityEntries(null)).toBe(0)
    })

    it("refuses a link past the entry bound or the byte bound", () => {
        expect(identityAccountRefusal(filled(IDENTITY_ACCOUNT_MAX_ENTRIES - 1), { a: 1 })).toBeNull()
        expect(identityAccountRefusal(filled(IDENTITY_ACCOUNT_MAX_ENTRIES), { a: 1 })).toContain("already holds")
        expect(identityAccountRefusal(filled(1), { blob: "x".repeat(IDENTITY_ACCOUNT_MAX_BYTES) })).toContain("exceed")
    })
})
