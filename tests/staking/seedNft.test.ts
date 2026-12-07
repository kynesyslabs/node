import { beforeEach, describe, expect, it, jest } from "@jest/globals"

jest.mock("@/features/staking/nftAllowlist", () => ({
    __esModule: true,
    isAllowlistedMint: jest.fn((mint: string) => mint !== "3BadMintxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx"),
}))

const verifyNftProof = jest.fn(async () => ({ status: "valid", slot: 1 }))
const verifyCurrentOwner = jest.fn(async () => ({ status: "valid", slot: 1 }))
jest.mock("@/features/staking/solanaProof", () => ({
    __esModule: true,
    verifyNftProof,
    verifyCurrentOwner,
}))

// Two endpoints on different hosts, so the proofs are read (verifyNftProof above).
const solanaFullHistoryWarning = jest.fn<() => Promise<string | null>>(async () => null)
jest.mock("@/features/staking/solanaRpc", () => ({
    __esModule: true,
    resolveSolanaEndpoints: () => ["https://a.example", "https://b.example"],
    endpointHostKey: (url: string) => new URL(url).hostname,
    solanaFullHistoryWarning,
}))

jest.mock("@/utilities/sharedState", () => ({
    __esModule: true,
    getSharedState: { networkParameters: { minValidatorStake: "1000" } },
}))

jest.mock("@/utilities/logger", () => ({
    __esModule: true,
    default: { info: jest.fn(), debug: jest.fn(), warning: jest.fn(), error: jest.fn() },
}))
/** The endpoints the real solanaFullHistoryWarning asks, with only getFirstAvailableBlock stubbed. */
const identity = { validatorSolanaRpcs: "https://rpc-one.example,https://rpc-two.example" }
jest.mock("src/config", () => ({
    __esModule: true,
    Config: { getInstance: () => ({ identity }) },
}))

import { Connection } from "@solana/web3.js"
import { seededNftReasons, verifySeededNfts } from "@/features/staking/seedNft"

/** getFirstAvailableBlock by endpoint URL; an endpoint not named here answers 0 (full history). */
let firstBlock: Record<string, number> = {}
const firstAvailable = jest.spyOn(Connection.prototype, "getFirstAvailableBlock")
const printed = jest.spyOn(console, "error").mockImplementation(() => {})
/** The real warning, so tests that stub only getFirstAvailableBlock read its text. */
const realHistoryWarning = () =>
    jest.requireActual<typeof import("@/features/staking/solanaRpc")>("@/features/staking/solanaRpc").solanaFullHistoryWarning()
const warnedOnStderr = () => printed.mock.calls.map(call => String(call[0])).join("\n")

beforeEach(() => {
    firstBlock = {}
    firstAvailable.mockClear()
    printed.mockClear()
    solanaFullHistoryWarning.mockReset()
    solanaFullHistoryWarning.mockImplementation(realHistoryWarning)
    firstAvailable.mockImplementation(function (this: Connection) {
        return Promise.resolve(firstBlock[this.rpcEndpoint] ?? 0)
    })
})

const MINT = "7M7TxyCHoX3jmUNh68QxWWnUSbxJwEUTJoN5dHxTctGH"
const MINT2 = "2edqWDWbFkTjkcTb4zzj3PwQBHJeXbFuiAynm4bj46yP"
const OWNER = "35MxXW1w6WodorZqZxoZVpXaukNo2n6q2T8zwgamPL3e"
const SIG = "5VERv8NMvzbJMEkV8xnrLkEaWRtSz9CosKDYjCJjBRnbJLgp8uirBgmQpjKhoR4tjF3ZpRzrFmBV6UjKdiSZkQUW"

const row = (over: Record<string, unknown> = {}) => ({
    address: "0x" + "a".repeat(64),
    status: "2",
    staked_amount: "1000",
    nft_mint: MINT,
    nft_owner: OWNER,
    nft_proof_tx: SIG,
    ...over,
})

describe("a seeded validator set under NFT gating", () => {
    it("passes when every seat carries an allowlisted, unique NFT and a stake of 0", () => {
        expect(seededNftReasons([row({ staked_amount: "0" }), row({ address: "0x" + "b".repeat(64), nft_mint: MINT2 })], "g")).toEqual([])
    })

    it("seats an nft_exempt row without NFT fields", () => {
        const exempt = { address: "0x" + "c".repeat(64), status: "2", staked_amount: "1000", nft_exempt: true }
        expect(seededNftReasons([row(), exempt], "g")).toEqual([])
        expect(seededNftReasons([{ ...exempt, nft_mint: null, nft_owner: null, nft_proof_tx: null }], "g")).toEqual([])
    })

    it("refuses an nft_exempt row that also carries NFT fields, and a non-boolean flag", () => {
        expect(seededNftReasons([row({ nft_exempt: true })], "g")[0]).toContain("nft_exempt rows carry no nft_mint")
        expect(seededNftReasons([row({ nft_exempt: "yes" })], "g")[0]).toContain("nft_exempt must be a boolean")
        expect(seededNftReasons([row({ nft_mint: null, nft_exempt: false })], "g")[0]).toContain("nft_mint")
    })

    it("an exempt row does not reserve a mint, so another row may hold it", () => {
        const exempt = { address: "0x" + "c".repeat(64), status: "2", staked_amount: "1000", nft_exempt: true }
        expect(seededNftReasons([exempt, row()], "g")).toEqual([])
    })

    it("names the row missing a proof field", () => {
        expect(seededNftReasons([row({ nft_proof_tx: null })], "g")[0]).toContain("nft_proof_tx")
    })

    it("refuses a mint off the allowlist", () => {
        expect(seededNftReasons([row({ nft_mint: "3BadMintxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx" })], "g")[0]).toContain("allowlist")
    })

    it("refuses one mint backing two seats", () => {
        const reasons = seededNftReasons([row(), row({ address: "0x" + "b".repeat(64) })], "g")
        expect(reasons[0]).toContain("already backs")
    })

    it("ignores exited rows, which hold no seat", () => {
        expect(seededNftReasons([row({ status: "0", nft_mint: null, nft_owner: null, nft_proof_tx: null })], "g")).toEqual([])
    })
})

describe("a seeded validator set checked against Solana", () => {
    beforeEach(() => {
        verifyNftProof.mockClear()
        verifyCurrentOwner.mockClear()
        verifyNftProof.mockResolvedValue({ status: "valid", slot: 1 })
        verifyCurrentOwner.mockResolvedValue({ status: "valid", slot: 1 })
    })

    it("passes when every proof checks out, with the age bound lifted and no ask about today's owner", async () => {
        await expect(verifySeededNfts([row()], "g")).resolves.toEqual([])
        expect(verifyNftProof).toHaveBeenCalledWith(
            { mint: MINT, owner: OWNER, proofTx: SIG },
            "0x" + "a".repeat(64),
            expect.any(Number),
            Infinity,
        )
        expect(verifyCurrentOwner).not.toHaveBeenCalled()
    })

    it("refuses a proof an endpoint rejects", async () => {
        verifyNftProof.mockResolvedValue({ status: "invalid", reason: "proof memo names 0xbb, not 0xaa" })
        const bad = await verifySeededNfts([row()], "g")
        expect(bad[0]).toContain("NFT proof invalid")
    })

    it("refuses when Solana cannot be reached, and never asks for an exempt or exited row", async () => {
        verifyNftProof.mockResolvedValue({ status: "unreachable", reason: "all endpoints timed out" })
        const down = await verifySeededNfts([row()], "g")
        // genesis-seeds (seedsRefusal) tells these seats apart by this text.
        expect(down[0]).toContain("NFT proof unreachable: all endpoints timed out")
        verifyNftProof.mockClear()
        const exempt = { address: "0x" + "c".repeat(64), status: "2", staked_amount: "1000", nft_exempt: true }
        const exited = row({ status: "0", nft_mint: null, nft_owner: null, nft_proof_tx: null })
        await expect(verifySeededNfts([exempt, exited], "g")).resolves.toEqual([])
        expect(verifyNftProof).not.toHaveBeenCalled()
    })

    it("stops at the shape rules before touching Solana", async () => {
        solanaFullHistoryWarning.mockClear()
        const reasons = await verifySeededNfts([row({ nft_mint: "3BadMintxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx" })], "g")
        expect(reasons[0]).toContain("allowlist")
        expect(verifyNftProof).not.toHaveBeenCalled()
        expect(firstAvailable).not.toHaveBeenCalled()
        expect(solanaFullHistoryWarning).not.toHaveBeenCalled()
    })

    const NAMED = "not known to keep full history (first available block above 0, or no answer): "

    it("warns on stderr, never as a reason, when an endpoint is not known to keep full transaction history", async () => {
        firstBlock["https://rpc-two.example"] = 380_000_000
        await expect(verifySeededNfts([row()], "g")).resolves.toEqual([])
        expect(warnedOnStderr()).toContain(
            "warning: stakes that rebind an older seat's NFT and challenges against older seats may not be admitted",
        )
        expect(warnedOnStderr()).toContain("Set VALIDATOR_SOLANA_RPCS to such endpoints only")
        expect(warnedOnStderr()).toContain(NAMED + "rpc-two.example")
        expect(warnedOnStderr()).not.toContain("rpc-one.example")
    })

    it("warns on stderr when one pruned endpoint sits beside two full-history hosts", async () => {
        const configured = identity.validatorSolanaRpcs
        identity.validatorSolanaRpcs = `${configured},https://rpc-three.example`
        try {
            firstBlock["https://rpc-three.example"] = 380_000_000
            await expect(verifySeededNfts([row()], "g")).resolves.toEqual([])
            expect(firstAvailable).toHaveBeenCalledTimes(3)
            expect(warnedOnStderr()).toContain(NAMED + "rpc-three.example")
            expect(warnedOnStderr()).not.toContain("rpc-one.example")
        } finally {
            identity.validatorSolanaRpcs = configured
        }
    })

    it("does not warn when every endpoint keeps full transaction history, on two hosts", async () => {
        await expect(verifySeededNfts([row()], "g")).resolves.toEqual([])
        expect(firstAvailable).toHaveBeenCalledTimes(2)
        expect(printed).not.toHaveBeenCalled()
    })

    it("warns on stderr, never as a reason, when an endpoint is not known to keep full history", async () => {
        const stderr = jest.spyOn(console, "error").mockImplementation(() => {})
        try {
            solanaFullHistoryWarning.mockResolvedValueOnce("a stake that rebinds an older seat's NFT may not be admitted: c.example")
            await expect(verifySeededNfts([row()], "g")).resolves.toEqual([])
            expect(stderr).toHaveBeenCalledWith("warning: a stake that rebinds an older seat's NFT may not be admitted: c.example")

            stderr.mockClear()
            await expect(verifySeededNfts([row()], "g")).resolves.toEqual([])
            expect(stderr).not.toHaveBeenCalled()
        } finally {
            stderr.mockRestore()
        }
    })
})

describe("a seeded set on a mainnet chain id", () => {
    const bare = { address: "0x" + "c".repeat(64), status: "2", staked_amount: "0" }

    it("refuses nft_exempt, which only a test network may seat", () => {
        expect(seededNftReasons([{ ...bare, nft_exempt: true }], "g", { mainnet: true })).toEqual([
            `g[0] (${bare.address}): nft_exempt is refused on a mainnet chain id`,
        ])
        expect(seededNftReasons([{ ...bare, nft_exempt: true }], "g")).toEqual([])
    })

    it("holds a snapshot row without NFT fields to them, instead of reading it as judged", () => {
        expect(seededNftReasons([bare], "s", { fromChain: true })).toEqual([])
        expect(seededNftReasons([bare], "s", { fromChain: true, mainnet: true })[0]).toContain("nft_mint must be a base58 string")
        expect(seededNftReasons([row()], "s", { fromChain: true, mainnet: true })).toEqual([])
    })
})
