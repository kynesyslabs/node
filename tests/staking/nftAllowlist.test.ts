import { describe, expect, it, jest } from "@jest/globals"

jest.mock("@/utilities/logger", () => ({
    __esModule: true,
    default: { info: jest.fn(), debug: jest.fn(), warning: jest.fn(), error: jest.fn() },
}))

jest.mock("src/config", () => ({
    __esModule: true,
    Config: { getInstance: () => ({ core: { validatorNftRequired: true } }) },
}))

import { readFileSync } from "node:fs"
import { NFT_ALLOWLIST_PATH, NFT_ALLOWLIST_SHA256, allowlistDigest, parseAllowlist } from "@/features/staking/nftAllowlist"

const A = "7M7TxyCHoX3jmUNh68QxWWnUSbxJwEUTJoN5dHxTctGH"
const B = "2edqWDWbFkTjkcTb4zzj3PwQBHJeXbFuiAynm4bj46yP"
const C = "35MxXW1w6WodorZqZxoZVpXaukNo2n6q2T8zwgamPL3e"

describe("the NFT allowlist file", () => {
    it("hashes the sorted mints, whatever order the file lists them in", () => {
        expect(allowlistDigest([C, A, B])).toBe(allowlistDigest([A, B, C]))
        expect(allowlistDigest([A, B])).not.toBe(allowlistDigest([A, B, C]))
    })

    it("loads when the digest matches the configured one", () => {
        const digest = allowlistDigest([A, B])
        const mints = parseAllowlist(JSON.stringify({ sha256: digest, mints: [B, A] }), digest)
        expect([...mints].sort()).toEqual([A, B].sort())
    })

    it("refuses a file whose mints do not hash to the configured digest", () => {
        const pinned = allowlistDigest([A, B])
        expect(() => parseAllowlist(JSON.stringify({ mints: [A, B, C] }), pinned)).toThrow(
            "does not match the configured",
        )
    })

    it("refuses a file that contradicts its own digest", () => {
        expect(() =>
            parseAllowlist(JSON.stringify({ sha256: allowlistDigest([A]), mints: [A, B] }), ""),
        ).toThrow("file's own")
    })

    it("refuses duplicates and empty lists", () => {
        expect(() => parseAllowlist(JSON.stringify({ mints: [A, A] }), "")).toThrow("duplicate")
        expect(() => parseAllowlist(JSON.stringify({ mints: [] }), "")).toThrow("no mints")
    })

    it("matches the committed allowlist against its pinned digest", () => {
        const raw = readFileSync(NFT_ALLOWLIST_PATH, "utf8")
        const mints = parseAllowlist(
            raw,
            "acab79f01552cec235c9532ef64de1d9da65cce7a4274c3a4f3474dc6119ef9f",
        )
        expect(mints.size).toBe(500)
    })

    it("pins the digest the module ships, so the two cannot drift", () => {
        const mints = parseAllowlist(readFileSync(NFT_ALLOWLIST_PATH, "utf8"), NFT_ALLOWLIST_SHA256)
        expect(mints.size).toBe(500)
    })

    it("holds no voided duplicate", () => {
        // The 450-mint list this replaced carried 73 of them. Three spot checks:
        // one second-write void, one third-copy void, one under the retired
        // FMpJtypc parent. None may ever back a validator seat.
        const mints = parseAllowlist(readFileSync(NFT_ALLOWLIST_PATH, "utf8"), NFT_ALLOWLIST_SHA256)
        expect(mints.has("Dza37KQFDpJ1xWL2hnZAbVV1ffdA3XjFFt68Tqugjrdm")).toBe(false)
        expect(mints.has("HmDbzq3XnpEHsthgmMXpoWzy8bT1Pjbmiq6P3qt466YJ")).toBe(false)
        expect(mints.has("2DT3649KnVGraPCimX3Y1tCWM6SWZHxHJ1K2EmhfLVDs")).toBe(false)
    })

    it("holds the genesis seat mints the previous list dropped", () => {
        // 4jCLdgAG backs a seat in PR #1298 and was absent from the 450-mint
        // list because its collection pointer is missing, not because it is
        // not a licence. 8cM6xiGp is the other pointerless licence.
        const mints = parseAllowlist(readFileSync(NFT_ALLOWLIST_PATH, "utf8"), NFT_ALLOWLIST_SHA256)
        expect(mints.has("4jCLdgAGA5ra1wGcrNrqqCby5fVEpW8PvvdXCNJWErjP")).toBe(true)
        expect(mints.has("8cM6xiGp9WQa7bHtATz2NJmUdyhpCAR9PerMoKfjwQQ4")).toBe(true)
    })
})
