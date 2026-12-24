import { describe, expect, it } from "bun:test"

import { parseSeatUrl, parseSelection, seedRow, seedsRefusal } from "./genesis-seeds"

const REPO = new URL("..", import.meta.url).pathname

describe("parseSelection", () => {
    it("keeps the order given and accepts commas", () => {
        expect(parseSelection("3, 1 2", 3)).toEqual([3, 1, 2])
    })
    it("refuses a number out of range, a repeat, and nothing", () => {
        expect(() => parseSelection("4", 3)).toThrow("between 1 and 3")
        expect(() => parseSelection("1 1", 3)).toThrow("once")
        expect(() => parseSelection(" ", 3)).toThrow("at least one")
    })
})

describe("seedRow", () => {
    it("is a genesis validator row with no DEM, at the seat's URL", () => {
        expect(seedRow("0xab", "M", "O", "S", "https://v1.example:53550")).toEqual({
            address: "0xab",
            status: "2",
            connection_url: "https://v1.example:53550",
            staked_amount: "0",
            first_seen: 0,
            valid_at: 0,
            nft_mint: "M",
            nft_owner: "O",
            nft_proof_tx: "S",
        })
    })
})

describe("parseSeatUrl", () => {
    it("keeps an http(s) URL with a host and drops a trailing slash", () => {
        expect(parseSeatUrl(" https://v1.example:53550/ ", new Set())).toBe("https://v1.example:53550")
        expect(parseSeatUrl("http://10.0.0.5:53550", new Set())).toBe("http://10.0.0.5:53550")
    })
    it("writes the canonical spelling, so equal endpoints compare equal", () => {
        expect(parseSeatUrl("HTTPS://V1.Example:53550", new Set())).toBe("https://v1.example:53550")
        expect(parseSeatUrl("https://v1.example:443/", new Set())).toBe("https://v1.example")
        expect(() => parseSeatUrl("https://V1.example:443", new Set(["https://v1.example"]))).toThrow("another seat")
        expect(() => parseSeatUrl("https://v1.example/?a=1", new Set())).toThrow("query or fragment")
    })
    it("refuses an empty URL, a non-http URL, a bad port and a URL another seat has", () => {
        expect(() => parseSeatUrl("  ", new Set())).toThrow("EXPOSED_URL")
        expect(() => parseSeatUrl("ws://v1.example", new Set())).toThrow("http or https")
        expect(() => parseSeatUrl("https://v1.example:70000", new Set())).toThrow("1-65535")
        expect(() => parseSeatUrl("https://v1.example", new Set(["https://v1.example"]))).toThrow("another seat")
    })
})

describe("seedsRefusal", () => {
    // Reasons in the form verifySeededNfts builds: `${where}: NFT proof ${status}: ${reason}`.
    const unread = "seeds[0] (0xa): NFT proof unreachable: no two endpoints returned the proof alike"
    const invalid = "seeds[1] (0xb): NFT proof invalid: memo does not name 0xb"
    const unchecked = "seeds[2] (0xc): NFT proof not checked: the Solana endpoints have fewer than two different host names"

    it("is null when every seat verifies", () => {
        expect(seedsRefusal([])).toBeNull()
    })

    it("keeps 'do not verify on Solana' for seats that fail or were not checked", () => {
        expect(seedsRefusal([invalid, unchecked])).toBe(`the seats above do not verify on Solana: ${invalid}; ${unchecked}`)
    })

    it("reports a seat whose proof could not be read alike from two hosts apart, not as failing", () => {
        const refusal = seedsRefusal([unread])
        expect(refusal).toBe(
            "the seats above could not be read alike from two hosts (an endpoint may be down, lagging or answering otherwise); " +
                `re-run launch-go-no-go before sealing: ${unread}`,
        )
        expect(refusal).not.toContain("do not verify on Solana")
    })

    it("names each group once when both are present, and still refuses", () => {
        const refusal = seedsRefusal([unread, invalid])
        expect(refusal).toContain(`do not verify on Solana: ${invalid}`)
        expect(refusal).toContain(`re-run launch-go-no-go before sealing: ${unread}`)
        expect(refusal).not.toContain(`do not verify on Solana: ${unread}`)
    })
})

describe("reserveStdout", () => {
    it("keeps the node logger and console output off stdout", async () => {
        const code = `
            import { reserveStdout } from "./scripts/genesis-seeds"
            import { loadNftAllowlist } from "./src/features/staking/nftAllowlist"
            const emit = reserveStdout()
            loadNftAllowlist()
            console.log("console noise")
            emit(JSON.stringify({ validators: [], mnemonics: {} }) + "\\n")
            await new Promise(r => setTimeout(r, 200))
        `
        const proc = Bun.spawn([process.execPath, "-e", code], { cwd: REPO, stdout: "pipe", stderr: "pipe" })
        const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()])
        expect(await proc.exited).toBe(0)
        expect(JSON.parse(out)).toEqual({ validators: [], mnemonics: {} })
        expect(err).toContain("[NFT ALLOWLIST] loaded")
        expect(err).toContain("console noise")
    })
})
