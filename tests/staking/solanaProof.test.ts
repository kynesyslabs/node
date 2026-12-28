import { beforeEach, describe, expect, it, jest } from "@jest/globals"
import { PublicKey } from "@solana/web3.js"

jest.mock("@/utilities/logger", () => ({
    __esModule: true,
    default: { info: jest.fn(), debug: jest.fn(), warning: jest.fn(), error: jest.fn() },
}))

const core = { validatorNftRequired: true }
jest.mock("src/config", () => ({
    __esModule: true,
    Config: { getInstance: () => ({ core }) },
}))

// Every read goes through withSolana; the test decides what the chain says.
const reads: Array<(connection: unknown) => Promise<unknown>> = []
const withSolana = jest.fn(async (_what: string, read: (c: unknown) => Promise<unknown>) => {
    reads.push(read)
    return read(connection)
})
class SolanaUnreachableError extends Error {}
class SolanaReadBusyError extends SolanaUnreachableError {}
class SolanaLaggingError extends SolanaUnreachableError {}
class SolanaAbsentError extends Error {}
// verifyCurrentOwner and challenge evidence ask every endpoint; by default the one `connection`.
let ownerEndpoints: () => unknown[] = () => [connection]
// The stake proof and the seat proof count only when two hosts agree, so a
// transaction read asks `connection` and a twin on another host that answers
// as `connection` is set to answer, without counting as a call to it.
const twin = {
    getParsedTransaction: (sig: string) =>
        (connection.getParsedTransaction.getMockImplementation() ?? (async () => null))(sig),
}
const askEverySolana = jest.fn(async (what: string, read: (c: unknown) => Promise<unknown>) => {
    const asked = what.startsWith("getParsedTransaction") ? [connection, twin] : ownerEndpoints()
    const settled = await Promise.allSettled(asked.map(c => read(c)))
    return {
        answers: settled.flatMap(r => (r.status === "fulfilled" ? [r.value] : [])),
        hostKeys: settled.flatMap((r, i) =>
            r.status === "fulfilled" ? [(asked[i] as { host?: string }).host ?? `host${i}.example`] : [],
        ),
        failures: settled.flatMap(r => (r.status === "rejected" ? [String(r.reason)] : [])),
        endpoints: settled.length,
    }
})
// The shared result cache and the limiter are covered in solanaRpc.test.ts.
jest.mock("@/features/staking/solanaRpc", () => ({
    __esModule: true,
    withSolana,
    askEverySolana,
    sharedSolanaRead: (_key: string, read: () => Promise<unknown>) => read(),
    SolanaAbsentError,
    SolanaReadBusyError,
    SolanaUnreachableError,
    SolanaLaggingError,
}))

import {
    associatedTokenAccounts,
    CACHE_CAP,
    keepOutage,
    OWNER_SLOT_MAX_LEAD,
    proofSupersedes,
    readRecordedProofSlot,
    resetSolanaProofCacheForTesting,
    UNREACHABLE_CACHE_MS,
    verifyChallengeEvidence,
    verifyCurrentOwner,
    verifyNftProof,
    type SolanaReadOptions,
} from "@/features/staking/solanaProof"

// The order check of a stake that evicts a seat, as checkEntranceNft runs it.
const verifyProofSupersedes = async (newSlot: number, recordedProofTx: string, options?: SolanaReadOptions) =>
    proofSupersedes(newSlot, await readRecordedProofSlot(recordedProofTx, options))

const MINT = "7M7TxyCHoX3jmUNh68QxWWnUSbxJwEUTJoN5dHxTctGH"
const OWNER = "2edqWDWbFkTjkcTb4zzj3PwQBHJeXbFuiAynm4bj46yP"
const BUYER = "35MxXW1w6WodorZqZxoZVpXaukNo2n6q2T8zwgamPL3e"
const HOLDER_ATA = "HN7cABqLq46Es1jh92dQQisAq662SmxELLLsHHe4YWrH"
const EMPTY_ATA = "11111111111111111111111111111112"
const SIG = "5VERv8NMvzbJMEkV8xnrLkEaWRtSz9CosKDYjCJjBRnbJLgp8uirBgmQpjKhoR4tjF3ZpRzrFmBV6UjKdiSZkQUW"
const SIG2 = "4uQeVj5tqViQh7yWWGStvkEG1Zmhx6uasJtWCJziofM9hxRbmg6uMLCpjxvBuHFTaN8wPBaDJVHxuN6Lw6dZZMCt"
const VALIDATOR = "0x" + "a".repeat(64)
const MEMO = "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr"

const key = (s: string) => ({ toBase58: () => s })

function parsedTx(over: {
    slot?: number
    blockTime?: number | null
    err?: unknown
    signers?: string[]
    memos?: string[]
    pre?: Array<[string, string, string]>
    post?: Array<[string, string, string]>
} = {}) {
    const balances = (rows: Array<[string, string, string]> | undefined) =>
        (rows ?? []).map(([mint, owner, amount]) => ({ mint, owner, uiTokenAmount: { amount } }))
    return {
        slot: over.slot ?? 100,
        blockTime: over.blockTime === undefined ? 1_700_000_000 : over.blockTime,
        meta: {
            err: over.err ?? null,
            preTokenBalances: balances(over.pre),
            postTokenBalances: balances(over.post ?? [[MINT, OWNER, "1"]]),
        },
        transaction: {
            message: {
                accountKeys: (over.signers ?? [OWNER]).map(s => ({ pubkey: key(s), signer: true })),
                instructions: (over.memos ?? [`demos-validator:${VALIDATOR}`]).map(memo => ({
                    programId: key(MEMO),
                    parsed: memo,
                })),
            },
        },
    }
}

const largestHeld = (slot = 7, emptyCount = 0) => ({
    context: { slot },
    value: [
        { address: HOLDER_ATA, amount: "1", decimals: 0, uiAmount: 1 },
        ...Array.from({ length: emptyCount }, () => ({ address: EMPTY_ATA, amount: "0", decimals: 0, uiAmount: 0 })),
    ],
})
const largestEmpty = (slot = 7) => ({ context: { slot }, value: [] })
const tokenAccountInfo = (slot = 7, owner = OWNER, amount = "1", mint = MINT) => ({
    context: { slot },
    value: {
        data: {
            program: "spl-token",
            parsed: { type: "account", info: { mint, owner, tokenAmount: { amount } } },
        },
    },
})

const connection = {
    getParsedTransaction: jest.fn<(sig: string) => Promise<unknown>>(),
    getMultipleParsedAccounts: jest.fn<(keys: PublicKey[]) => Promise<unknown>>(),
    getParsedTokenAccountsByOwner: jest.fn<() => Promise<unknown>>(),
    getTokenLargestAccounts: jest.fn<() => Promise<unknown>>(),
    getParsedAccountInfo: jest.fn<() => Promise<unknown>>(),
}

const STAKE_TS = 1_700_000_600_000 // 10 minutes after the proof's block time

beforeEach(() => {
    jest.clearAllMocks()
    reads.length = 0
    resetSolanaProofCacheForTesting()
    connection.getParsedTransaction.mockResolvedValue(parsedTx())
    // No associated account and no owner index unless a case sets them
    connection.getMultipleParsedAccounts.mockResolvedValue({ context: { slot: 7 }, value: [null, null] })
    connection.getParsedTokenAccountsByOwner.mockRejectedValue(new Error("not served"))
    ownerEndpoints = () => [connection]
})

describe("verifyNftProof", () => {
    it("accepts a finalized self-transfer with the memo naming the validator", async () => {
        const r = await verifyNftProof({ mint: MINT, owner: OWNER, proofTx: SIG }, VALIDATOR, STAKE_TS)
        expect(r).toEqual({ status: "valid", slot: 100 })
    })

    it.each([
        ["failed on chain", parsedTx({ err: { InstructionError: [0, "Custom"] } }), "failed"],
        ["not signed by the owner", parsedTx({ signers: [BUYER] }), "not signed"],
        ["NFT not left with the owner", parsedTx({ post: [[MINT, BUYER, "1"]] }), "does not leave"],
        ["no memo", parsedTx({ memos: [] }), "exactly one"],
        ["two memos", parsedTx({ memos: [`demos-validator:${VALIDATOR}`, `demos-validator:${VALIDATOR}`] }), "exactly one"],
        ["memo not an address", parsedTx({ memos: ["demos-validator:hello"] }), "does not name"],
    ])("rejects a proof that is %s", async (_label, tx, reason) => {
        connection.getParsedTransaction.mockResolvedValue(tx)
        const r = await verifyNftProof({ mint: MINT, owner: OWNER, proofTx: SIG }, VALIDATOR, STAKE_TS)
        expect(r.status).toBe("invalid")
        expect((r as { reason: string }).reason).toContain(reason)
    })

    it.each([
        ["without a block time", parsedTx({ blockTime: null })],
        ["without metadata", { ...parsedTx(), meta: null }],
        ["without token balances", { ...parsedTx(), meta: { err: null, preTokenBalances: undefined, postTokenBalances: undefined } }],
    ])("reads a proof answered %s as unreachable, not refused, and caches nothing", async (_label, tx) => {
        connection.getParsedTransaction.mockResolvedValue(tx)
        const proof = { mint: MINT, owner: OWNER, proofTx: SIG }
        expect((await verifyNftProof(proof, VALIDATOR, STAKE_TS)).status).toBe("unreachable")
        connection.getParsedTransaction.mockResolvedValue(parsedTx())
        expect((await verifyNftProof(proof, VALIDATOR, STAKE_TS, undefined, { fresh: true })).status).toBe("valid")
    })

    it("rejects a proof whose memo names another validator", async () => {
        const r = await verifyNftProof({ mint: MINT, owner: OWNER, proofTx: SIG }, "0x" + "b".repeat(64), STAKE_TS)
        expect(r.status).toBe("invalid")
        expect((r as { reason: string }).reason).toContain("names")
    })

    it("rejects a proof older than the max age or later than the stake", async () => {
        const old = await verifyNftProof(
            { mint: MINT, owner: OWNER, proofTx: SIG },
            VALIDATOR,
            (1_700_000_000 + 86_400 + 1) * 1000,
        )
        expect((old as { reason: string }).reason).toContain("older than")
        const future = await verifyNftProof(
            { mint: MINT, owner: OWNER, proofTx: SIG },
            VALIDATOR,
            (1_700_000_000 - 61) * 1000,
        )
        expect((future as { reason: string }).reason).toContain("later than")
        // A seeded proof is as old as the launch: the age bound can be lifted.
        const ageless = await verifyNftProof(
            { mint: MINT, owner: OWNER, proofTx: SIG },
            VALIDATOR,
            (1_700_000_000 + 86_400 + 1) * 1000,
            Infinity,
        )
        expect(ageless.status).toBe("valid")
    })

    it("reports unreachable, not invalid, when no endpoint answers or the tx is unknown", async () => {
        connection.getParsedTransaction.mockRejectedValue(new SolanaUnreachableError("down"))
        const down = await verifyNftProof({ mint: MINT, owner: OWNER, proofTx: SIG }, VALIDATOR, STAKE_TS)
        expect(down.status).toBe("unreachable")

        connection.getParsedTransaction.mockResolvedValue(null)
        const missing = await verifyNftProof({ mint: MINT, owner: OWNER, proofTx: SIG }, VALIDATOR, STAKE_TS)
        expect(missing.status).toBe("unreachable")
    })

    it("caches a verdict by signature for good, and an unreachable one for a minute", async () => {
        const now = jest.spyOn(Date, "now").mockReturnValue(1_700_000_000_000)
        connection.getParsedTransaction.mockRejectedValueOnce(new Error("timeout"))
        const proof = { mint: MINT, owner: OWNER, proofTx: SIG }
        expect((await verifyNftProof(proof, VALIDATOR, STAKE_TS)).status).toBe("unreachable")
        expect((await verifyNftProof(proof, VALIDATOR, STAKE_TS)).status).toBe("unreachable")
        expect(connection.getParsedTransaction).toHaveBeenCalledTimes(1)
        now.mockReturnValue(1_700_000_000_000 + UNREACHABLE_CACHE_MS)
        expect((await verifyNftProof(proof, VALIDATOR, STAKE_TS)).status).toBe("valid")
        await verifyNftProof(proof, VALIDATOR, STAKE_TS)
        expect(connection.getParsedTransaction).toHaveBeenCalledTimes(2)
        now.mockRestore()
    })

    it("does not serve a cached verdict for the same signature under another mint or owner", async () => {
        expect((await verifyNftProof({ mint: MINT, owner: OWNER, proofTx: SIG }, VALIDATOR, STAKE_TS)).status).toBe("valid")
        const otherMint = await verifyNftProof({ mint: BUYER, owner: OWNER, proofTx: SIG }, VALIDATOR, STAKE_TS)
        expect((otherMint as { reason: string }).reason).toContain("does not leave")
        const otherOwner = await verifyNftProof({ mint: MINT, owner: BUYER, proofTx: SIG }, VALIDATOR, STAKE_TS)
        expect((otherOwner as { reason: string }).reason).toContain("not signed")
        // A wrong claim cached as invalid must not block the true one.
        expect((await verifyNftProof({ mint: MINT, owner: OWNER, proofTx: SIG }, VALIDATOR, STAKE_TS)).status).toBe("valid")
        expect(connection.getParsedTransaction).toHaveBeenCalledTimes(3)
    })

    it("rejects malformed fields before touching the chain", async () => {
        const r = await verifyNftProof({ mint: "0OIl", owner: OWNER, proofTx: SIG }, VALIDATOR, STAKE_TS)
        expect(r.status).toBe("invalid")
        expect(connection.getParsedTransaction).not.toHaveBeenCalled()
    })
})

describe("verifyCurrentOwner on the wallet's own accounts", () => {
    const account = (owner = OWNER, amount = "1", mint = MINT) => tokenAccountInfo(7, owner, amount, mint).value
    const associated = (slot: number, ...value: unknown[]) => ({ context: { slot }, value })
    const owned = (slot: number, ...accounts: unknown[]) => ({
        context: { slot },
        value: accounts.map(a => ({ pubkey: HOLDER_ATA, account: a })),
    })

    it("derives the wallet's associated account of a real mainnet NFT", () => {
        const derived = associatedTokenAccounts(
            new PublicKey("EdoCpYZcaXakjFzxWjxFn17r9Knh2EWWvHF516ADEBbj"),
            new PublicKey("4jCLdgAGA5ra1wGcrNrqqCby5fVEpW8PvvdXCNJWErjP"),
        ).map(k => k.toBase58())
        expect(derived).toEqual([
            "AdpBXXYsGBHo6V3GaZkyxTKoX1SNb6Xw1NEziGoznYcR",
            "6HoYJXMfFyAqjDNU6bxUjvTNtPboqK9HZjtjy6mk2bZY",
        ])
    })

    it.each([
        ["SPL Token", [account(), null]],
        ["Token-2022", [null, account()]],
    ])("is valid from the %s associated account alone, without an indexed read", async (_label, value) => {
        connection.getMultipleParsedAccounts.mockResolvedValue(associated(8, ...value))
        expect(await verifyCurrentOwner(MINT, OWNER)).toEqual({ status: "valid", slot: 8 })
        expect(connection.getParsedTokenAccountsByOwner).not.toHaveBeenCalled()
        expect(connection.getTokenLargestAccounts).not.toHaveBeenCalled()
    })

    it.each([
        ["was handed to another wallet", account(BUYER)],
        ["is empty", account(OWNER, "0")],
        ["holds another mint", account(OWNER, "1", BUYER)],
    ])("does not count an associated account that %s", async (_label, value) => {
        connection.getMultipleParsedAccounts.mockResolvedValue(associated(8, value, null))
        connection.getParsedTokenAccountsByOwner.mockResolvedValue(owned(9))
        expect((await verifyCurrentOwner(MINT, OWNER)).status).toBe("invalid")
    })

    it("finds the NFT in another account of the wallet", async () => {
        connection.getParsedTokenAccountsByOwner.mockResolvedValue(owned(9, account(OWNER, "0"), account()))
        expect(await verifyCurrentOwner(MINT, OWNER)).toEqual({ status: "valid", slot: 9 })
        expect(connection.getTokenLargestAccounts).not.toHaveBeenCalled()
    })

    it("does not call the NFT gone when no indexed read answers", async () => {
        connection.getTokenLargestAccounts.mockRejectedValue(new Error("429"))
        expect((await verifyCurrentOwner(MINT, OWNER)).status).toBe("unreachable")
    })

    it("asks an endpoint nothing more when its account read fails", async () => {
        connection.getMultipleParsedAccounts.mockRejectedValue(new Error("down"))
        expect((await verifyCurrentOwner(MINT, OWNER)).status).toBe("unreachable")
        expect(connection.getParsedTokenAccountsByOwner).not.toHaveBeenCalled()
        expect(connection.getTokenLargestAccounts).not.toHaveBeenCalled()
    })
})

describe("verifyCurrentOwner", () => {
    it("is valid when the wallet holds one unit of the mint", async () => {
        connection.getTokenLargestAccounts.mockResolvedValue(largestHeld(7))
        connection.getParsedAccountInfo.mockResolvedValue(tokenAccountInfo(7, OWNER, "1"))
        expect(await verifyCurrentOwner(MINT, OWNER)).toEqual({ status: "valid", slot: 7 })
    })

    it("is valid when empty accounts appear alongside the single holding account", async () => {
        connection.getTokenLargestAccounts.mockResolvedValue(largestHeld(7, 19))
        connection.getParsedAccountInfo.mockResolvedValue(tokenAccountInfo(7, OWNER, "1"))
        expect(await verifyCurrentOwner(MINT, OWNER)).toEqual({ status: "valid", slot: 7 })
    })

    it("is invalid when the holding account belongs to another wallet", async () => {
        connection.getTokenLargestAccounts.mockResolvedValue(largestHeld(7))
        connection.getParsedAccountInfo.mockResolvedValue(tokenAccountInfo(7, BUYER, "1"))
        expect((await verifyCurrentOwner(MINT, OWNER)).status).toBe("invalid")
    })

    it("is invalid when the wallet no longer holds it", async () => {
        connection.getTokenLargestAccounts.mockResolvedValue(largestEmpty(7))
        expect((await verifyCurrentOwner(MINT, OWNER)).status).toBe("invalid")
        expect(connection.getParsedAccountInfo).not.toHaveBeenCalled()
    })

    it("is unreachable when the holding account no longer holds 1 unit on the follow-up read", async () => {
        connection.getTokenLargestAccounts.mockResolvedValue(largestHeld(7))
        connection.getParsedAccountInfo.mockResolvedValue(tokenAccountInfo(7, OWNER, "0"))
        expect((await verifyCurrentOwner(MINT, OWNER)).status).toBe("unreachable")
    })

    it("is unreachable when getTokenLargestAccounts reports more than one account holding 1 unit", async () => {
        connection.getTokenLargestAccounts.mockResolvedValue({
            context: { slot: 7 },
            value: [
                { address: HOLDER_ATA, amount: "1", decimals: 0, uiAmount: 1 },
                { address: EMPTY_ATA, amount: "1", decimals: 0, uiAmount: 1 },
            ],
        })
        expect((await verifyCurrentOwner(MINT, OWNER)).status).toBe("unreachable")
        expect(connection.getParsedAccountInfo).not.toHaveBeenCalled()
    })

    it("keeps an unreachable answer for a minute instead of asking again at every merge", async () => {
        const now = jest.spyOn(Date, "now").mockReturnValue(1_700_000_000_000)
        connection.getTokenLargestAccounts.mockRejectedValueOnce(new Error("timeout"))
        expect((await verifyCurrentOwner(MINT, OWNER)).status).toBe("unreachable")
        expect((await verifyCurrentOwner(MINT, OWNER)).status).toBe("unreachable")
        expect(connection.getTokenLargestAccounts).toHaveBeenCalledTimes(1)
        now.mockReturnValue(1_700_000_000_000 + UNREACHABLE_CACHE_MS)
        connection.getTokenLargestAccounts.mockResolvedValue(largestEmpty(7))
        expect((await verifyCurrentOwner(MINT, OWNER)).status).toBe("invalid")
        now.mockRestore()
    })

    it("is unreachable on a transport failure", async () => {
        connection.getTokenLargestAccounts.mockRejectedValue(new Error("429"))
        expect((await verifyCurrentOwner(MINT, OWNER)).status).toBe("unreachable")
    })
})

describe("verifyChallengeEvidence", () => {
    const recorded = { mint: MINT, owner: OWNER, proofTx: SIG }

    // Two endpoints on two host names that answer alike: evidence counts only
    // when endpoints with two host names agree on its slot, outcome and balances.
    beforeEach(() => {
        ownerEndpoints = () => [connection, connection]
    })

    function chain(proof: unknown, evidence: unknown) {
        connection.getParsedTransaction.mockImplementation(async (sig: string) =>
            sig === SIG ? proof : sig === SIG2 ? evidence : null,
        )
    }

    it("accepts a later finalized transfer that moves the NFT out of the recorded wallet", async () => {
        chain(parsedTx({ slot: 100 }), parsedTx({ slot: 200, pre: [[MINT, OWNER, "1"]], post: [[MINT, BUYER, "1"]], signers: [OWNER], memos: [] }))
        expect(await verifyChallengeEvidence(SIG2, recorded)).toEqual({ status: "valid", slot: 200 })
    })

    it("rejects evidence from before the proof", async () => {
        chain(parsedTx({ slot: 300 }), parsedTx({ slot: 200, pre: [[MINT, OWNER, "1"]], post: [[MINT, BUYER, "1"]], memos: [] }))
        expect((await verifyChallengeEvidence(SIG2, recorded)).status).toBe("invalid")
    })

    it("rejects a transfer that does not move this NFT out of this wallet", async () => {
        chain(parsedTx({ slot: 100 }), parsedTx({ slot: 200, pre: [[MINT, OWNER, "1"]], post: [[MINT, OWNER, "1"]], memos: [] }))
        expect((await verifyChallengeEvidence(SIG2, recorded)).status).toBe("invalid")
    })

    it("rejects a move between two token accounts of the recorded wallet", async () => {
        chain(parsedTx({ slot: 100 }), parsedTx({ slot: 200, pre: [[MINT, OWNER, "1"], [MINT, OWNER, "0"]], post: [[MINT, OWNER, "0"], [MINT, OWNER, "1"]], memos: [] }))
        expect((await verifyChallengeEvidence(SIG2, recorded)).status).toBe("invalid")
    })

    it("is unreachable when either transaction cannot be fetched", async () => {
        chain(null, parsedTx({ slot: 200 }))
        expect((await verifyChallengeEvidence(SIG2, recorded)).status).toBe("unreachable")
    })
})

describe("verifyProofSupersedes", () => {
    it("is valid only when the new proof's slot is later than the recorded proof's", async () => {
        connection.getParsedTransaction.mockResolvedValue(parsedTx({ slot: 100 }))
        expect(await verifyProofSupersedes(101, SIG)).toEqual({ status: "valid", slot: 101 })
        expect((await verifyProofSupersedes(100, SIG)).status).toBe("invalid")
    })

    it("is unreachable when the recorded proof cannot be fetched, invalid when it is not base58", async () => {
        connection.getParsedTransaction.mockResolvedValue(null)
        expect((await verifyProofSupersedes(5, SIG)).status).toBe("unreachable")
        expect((await verifyProofSupersedes(5, "not-a-signature")).status).toBe("invalid")
    })
})

describe("a fresh read (merge and block building)", () => {
    const proof = { mint: MINT, owner: OWNER, proofTx: SIG }
    const recorded = { mint: MINT, owner: OWNER, proofTx: SIG }
    const fresh = { fresh: true }
    const mockHolds = () => {
        connection.getTokenLargestAccounts.mockResolvedValue(largestHeld(7))
        connection.getParsedAccountInfo.mockResolvedValue(tokenAccountInfo(7, OWNER, "1"))
    }

    it("reads Solana again inside the minute an admission read was unreachable", async () => {
        connection.getParsedTransaction.mockRejectedValueOnce(new Error("timeout"))
        connection.getTokenLargestAccounts.mockRejectedValueOnce(new Error("timeout"))
        expect((await verifyNftProof(proof, VALIDATOR, STAKE_TS)).status).toBe("unreachable")
        expect((await verifyCurrentOwner(MINT, OWNER)).status).toBe("unreachable")

        mockHolds()
        expect((await verifyNftProof(proof, VALIDATOR, STAKE_TS, undefined, fresh)).status).toBe("valid")
        expect((await verifyCurrentOwner(MINT, OWNER, fresh)).status).toBe("valid")
        expect(connection.getParsedTransaction).toHaveBeenCalledTimes(2)
        expect(connection.getTokenLargestAccounts).toHaveBeenCalledTimes(2)
    })

    it("reads the challenge evidence and the superseded proof again too", async () => {
        // Each reads at every endpoint (connection and its twin): the challenge
        // the proof and the evidence, the supersede check the recorded proof.
        connection.getParsedTransaction.mockRejectedValue(new Error("timeout"))
        expect((await verifyChallengeEvidence(SIG2, recorded)).status).toBe("unreachable")
        expect((await verifyProofSupersedes(101, SIG)).status).toBe("unreachable")
        expect(connection.getParsedTransaction).toHaveBeenCalledTimes(3)

        connection.getParsedTransaction.mockImplementation(async (sig: string) =>
            sig === SIG
                ? parsedTx({ slot: 100 })
                : parsedTx({ slot: 200, pre: [[MINT, OWNER, "1"]], post: [[MINT, BUYER, "1"]], memos: [] }),
        )
        expect(await verifyChallengeEvidence(SIG2, recorded, fresh)).toEqual({ status: "valid", slot: 200 })
        expect(await verifyProofSupersedes(101, SIG, fresh)).toEqual({ status: "valid", slot: 101 })
        expect(connection.getParsedTransaction).toHaveBeenCalledTimes(6)
    })

    it("still records an outage it meets, so admission does not read again", async () => {
        connection.getTokenLargestAccounts.mockRejectedValueOnce(new Error("timeout"))
        expect((await verifyCurrentOwner(MINT, OWNER, fresh)).status).toBe("unreachable")
        expect((await verifyCurrentOwner(MINT, OWNER)).status).toBe("unreachable")
        expect(connection.getTokenLargestAccounts).toHaveBeenCalledTimes(1)
    })

    it("clears the outage for admission once a fresh read is answered", async () => {
        connection.getTokenLargestAccounts.mockRejectedValueOnce(new Error("timeout"))
        expect((await verifyCurrentOwner(MINT, OWNER)).status).toBe("unreachable")
        mockHolds()
        expect((await verifyCurrentOwner(MINT, OWNER, fresh)).status).toBe("valid")
        expect((await verifyCurrentOwner(MINT, OWNER)).status).toBe("valid")
        expect(connection.getTokenLargestAccounts).toHaveBeenCalledTimes(3)
    })
})

describe("an unmarked read (one run alongside the stake's proof)", () => {
    const unmarked = { unmarked: true }
    const mockHolds = () => {
        connection.getTokenLargestAccounts.mockResolvedValue(largestHeld(7))
        connection.getParsedAccountInfo.mockResolvedValue(tokenAccountInfo(7, OWNER, "1"))
    }

    it("leaves no outage mark, so the next admission reads again", async () => {
        connection.getTokenLargestAccounts.mockRejectedValueOnce(new Error("timeout"))
        expect((await verifyCurrentOwner(MINT, OWNER, unmarked)).status).toBe("unreachable")
        connection.getParsedTransaction.mockRejectedValueOnce(new Error("timeout"))
        expect((await readRecordedProofSlot(SIG, unmarked)).status).toBe("unreachable")

        mockHolds()
        connection.getParsedTransaction.mockResolvedValue(parsedTx({ slot: 100 }))
        expect((await verifyCurrentOwner(MINT, OWNER)).status).toBe("valid")
        expect(await readRecordedProofSlot(SIG)).toEqual({ status: "valid", slot: 100 })
        expect(connection.getTokenLargestAccounts).toHaveBeenCalledTimes(2)
    })

    it("marks the outage once keepOutage says its answer was needed", async () => {
        connection.getTokenLargestAccounts.mockRejectedValueOnce(new Error("timeout"))
        const owner = await verifyCurrentOwner(MINT, OWNER, unmarked)
        connection.getParsedTransaction.mockRejectedValueOnce(new Error("timeout"))
        const recorded = await readRecordedProofSlot(SIG, unmarked)
        keepOutage(owner)
        keepOutage(recorded)

        mockHolds()
        connection.getParsedTransaction.mockResolvedValue(parsedTx({ slot: 100 }))
        expect((await verifyCurrentOwner(MINT, OWNER)).status).toBe("unreachable")
        expect((await readRecordedProofSlot(SIG)).status).toBe("unreachable")
        expect(connection.getTokenLargestAccounts).toHaveBeenCalledTimes(1)
        expect(connection.getParsedTransaction).toHaveBeenCalledTimes(1)
    })

    it("still answers from a mark a needed read left", async () => {
        connection.getTokenLargestAccounts.mockRejectedValueOnce(new Error("timeout"))
        expect((await verifyCurrentOwner(MINT, OWNER)).status).toBe("unreachable")
        mockHolds()
        expect((await verifyCurrentOwner(MINT, OWNER, unmarked)).status).toBe("unreachable")
        expect(connection.getTokenLargestAccounts).toHaveBeenCalledTimes(1)
    })

    it("keeps a mark once: a read answered from it does not extend it", async () => {
        const now = jest.spyOn(Date, "now").mockReturnValue(1_700_000_000_000)
        connection.getTokenLargestAccounts.mockRejectedValueOnce(new Error("timeout"))
        keepOutage(await verifyCurrentOwner(MINT, OWNER, unmarked))
        now.mockReturnValue(1_700_000_000_000 + UNREACHABLE_CACHE_MS - 1)
        keepOutage(await verifyCurrentOwner(MINT, OWNER, unmarked))
        mockHolds()
        now.mockReturnValue(1_700_000_000_000 + UNREACHABLE_CACHE_MS)
        expect((await verifyCurrentOwner(MINT, OWNER, unmarked)).status).toBe("valid")
        expect(connection.getTokenLargestAccounts).toHaveBeenCalledTimes(2)
        now.mockRestore()
    })
})

describe("the outage marks past the cache cap", () => {
    it("lose only the oldest mark, not every mark at once", async () => {
        // A made-up owner fails inside the read, as an outage does.
        for (let i = 0; i <= CACHE_CAP; i++) await verifyCurrentOwner(MINT, `o${i}`)
        expect(askEverySolana).toHaveBeenCalledTimes(CACHE_CAP + 1)
        await verifyCurrentOwner(MINT, `o${CACHE_CAP - 1}`)
        expect(askEverySolana).toHaveBeenCalledTimes(CACHE_CAP + 1)
        await verifyCurrentOwner(MINT, "o0")
        expect(askEverySolana).toHaveBeenCalledTimes(CACHE_CAP + 2)
    })
})

describe("verifyCurrentOwner across endpoints", () => {
    const fresh = { fresh: true }
    type StubAnswer = { context: { slot: number }; holds: boolean } | Error
    const holds: StubAnswer = { context: { slot: 7 }, holds: true }
    const empty: StubAnswer = { context: { slot: 6 }, holds: false }
    const endpoint = (answer: StubAnswer) => ({
        getMultipleParsedAccounts: jest.fn(async () => {
            if (answer instanceof Error) throw answer
            return { context: answer.context, value: [null, null] }
        }),
        getParsedTokenAccountsByOwner: jest.fn(async () => {
            throw new Error("not served")
        }),
        getTokenLargestAccounts: jest.fn(async () => {
            if (answer instanceof Error) throw answer
            return answer.holds ? largestHeld(answer.context.slot) : largestEmpty(answer.context.slot)
        }),
        getParsedAccountInfo: jest.fn(async () => {
            if (answer instanceof Error) throw answer
            return tokenAccountInfo(answer.context.slot, answer.holds ? OWNER : BUYER, "1")
        }),
    })
    const use = (...answers: StubAnswer[]) => {
        const list = answers.map(endpoint)
        ownerEndpoints = () => list
    }

    it("is valid when every endpoint that answered sees the NFT held", async () => {
        use(holds, { ...holds, context: { slot: 9 } }, new Error("429"))
        expect(await verifyCurrentOwner(MINT, OWNER)).toEqual({ status: "valid", slot: 9 })
    })

    it("is unreachable when only one of several endpoints answered that the NFT is held", async () => {
        use(holds, new Error("429"))
        const r = await verifyCurrentOwner(MINT, OWNER)
        expect(r.status).toBe("unreachable")
        expect((r as { reason: string }).reason).toContain("only 1 of 2")
    })

    it("refuses only when at least two endpoints answered and all say it is gone", async () => {
        use(empty, empty, new Error("429"))
        expect((await verifyCurrentOwner(MINT, OWNER)).status).toBe("invalid")
    })

    it("is unreachable when a lagging endpoint answers empty while another sees the NFT held", async () => {
        use(empty, holds)
        const r = await verifyCurrentOwner(MINT, OWNER)
        expect(r.status).toBe("unreachable")
        expect((r as { reason: string }).reason).toContain("disagree")
    })

    it("is unreachable when only one of several endpoints answered that the NFT is gone", async () => {
        use(empty, new Error("429"), new Error("timeout"))
        const r = await verifyCurrentOwner(MINT, OWNER)
        expect(r.status).toBe("unreachable")
        expect((r as { reason: string }).reason).toContain("only 1 of 3")
    })

    it("outvotes one host that says gone when two other hosts say held at a later slot", async () => {
        use(holds, holds, empty)
        expect(await verifyCurrentOwner(MINT, OWNER)).toEqual({ status: "valid", slot: 7 })
    })

    it("does not let one host that read gone at a later slot hold back two that agree", async () => {
        const stale = { ...holds, context: { slot: 40 } }
        use(stale, stale, { context: { slot: 150 }, holds: false })
        expect(await verifyCurrentOwner(MINT, OWNER, fresh)).toEqual({ status: "valid", slot: 40 })
        // Again and again: it never holds the seat, however often it disagrees
        for (let i = 0; i < 3; i++) {
            use({ ...holds, context: { slot: 200 + i } }, { ...holds, context: { slot: 200 + i } }, { context: { slot: 260 + i }, holds: false })
            expect((await verifyCurrentOwner(MINT, OWNER, fresh)).status).toBe("valid")
        }
        // Caught up, they see the transfer too
        use({ ...empty, context: { slot: 950 } }, { ...empty, context: { slot: 950 } }, { context: { slot: 950 }, holds: false })
        expect((await verifyCurrentOwner(MINT, OWNER, fresh)).status).toBe("invalid")
    })

    it("outvotes a host that keeps naming a slot ahead", async () => {
        use({ ...holds, context: { slot: 1000 } }, { ...holds, context: { slot: 1000 } }, { context: { slot: 1100 }, holds: false })
        expect(await verifyCurrentOwner(MINT, OWNER, fresh)).toEqual({ status: "valid", slot: 1000 })
        use({ ...holds, context: { slot: 1200 } }, { ...holds, context: { slot: 1200 } }, { context: { slot: 1300 }, holds: false })
        expect(await verifyCurrentOwner(MINT, OWNER, fresh)).toEqual({ status: "valid", slot: 1200 })
        // Asked again on the same answers, it still outvotes the host
        expect(await verifyCurrentOwner(MINT, OWNER, fresh)).toEqual({ status: "valid", slot: 1200 })
        use({ ...holds, context: { slot: 1400 } }, { ...holds, context: { slot: 1400 } }, { context: { slot: 1500 }, holds: false })
        expect(await verifyCurrentOwner(MINT, OWNER, fresh)).toEqual({ status: "valid", slot: 1400 })
    })

    it("does not believe a slot far past every other host", async () => {
        use(holds, holds, { context: { slot: Number.MAX_SAFE_INTEGER }, holds: false })
        expect(await verifyCurrentOwner(MINT, OWNER)).toEqual({ status: "valid", slot: 7 })
    })

    it("does not hold a verdict back for a host that leads the others by more than a minute of slots", async () => {
        const lead = (slot: number) => ({ ...holds, context: { slot } })
        use(lead(1000), lead(1000), { context: { slot: 1000 + OWNER_SLOT_MAX_LEAD + 1 }, holds: false })
        expect(await verifyCurrentOwner(MINT, OWNER, fresh)).toEqual({ status: "valid", slot: 1000 })
        use(lead(2000), lead(2000), { context: { slot: 2000 + OWNER_SLOT_MAX_LEAD }, holds: false })
        expect(await verifyCurrentOwner(MINT, OWNER, fresh)).toEqual({ status: "valid", slot: 2000 })
    })

    it("refuses on two hosts that say gone against one that says held", async () => {
        use(empty, empty, holds)
        // The held answer is at a later slot than both: one host does not hold the verdict back
        expect((await verifyCurrentOwner(MINT, OWNER, fresh)).status).toBe("invalid")
        use(empty, empty, { ...holds, context: { slot: 5 } })
        expect((await verifyCurrentOwner(MINT, OWNER, fresh)).status).toBe("invalid")
    })

    it("counts a verdict by hosts, not answers: two endpoints on one host are one", async () => {
        const list = [holds, holds].map(endpoint)
        ;(list[0] as { host?: string }).host = "same.example"
        ;(list[1] as { host?: string }).host = "same.example"
        const other = endpoint(new Error("timeout"))
        ownerEndpoints = () => [...list, other]
        const r = await verifyCurrentOwner(MINT, OWNER)
        expect(r.status).toBe("unreachable")
        expect((r as { reason: string }).reason).toContain("only 1 of 3")
    })

    it("does not outvote two hosts that say gone", async () => {
        use(holds, holds, empty, empty)
        const r = await verifyCurrentOwner(MINT, OWNER)
        expect(r.status).toBe("unreachable")
        expect((r as { reason: string }).reason).toContain("disagree")
    })

    it("counts held answers by host name, not by endpoint", async () => {
        const list = [holds, holds, empty].map(endpoint)
        ;(list[0] as { host?: string }).host = "same.example"
        ;(list[1] as { host?: string }).host = "same.example"
        ownerEndpoints = () => list
        expect((await verifyCurrentOwner(MINT, OWNER)).status).toBe("unreachable")
    })

    it("does not let a host that also said gone vouch for the holding", async () => {
        const list = [holds, empty, holds].map(endpoint)
        ;(list[0] as { host?: string }).host = "split.example"
        ;(list[1] as { host?: string }).host = "split.example"
        ownerEndpoints = () => list
        expect((await verifyCurrentOwner(MINT, OWNER)).status).toBe("unreachable")
    })

    it("takes the one answer as the verdict when one endpoint is configured", async () => {
        use(empty)
        expect((await verifyCurrentOwner(MINT, OWNER)).status).toBe("invalid")
    })

    it("is unreachable when no endpoint answered", async () => {
        use(new Error("429"), new Error("timeout"))
        expect((await verifyCurrentOwner(MINT, OWNER)).status).toBe("unreachable")
    })
})

describe("evidence and superseding proofs from a partial answer", () => {
    const recorded = { mint: MINT, owner: OWNER, proofTx: SIG }

    it("reads evidence answered without its balances as unreachable, not refused", async () => {
        ownerEndpoints = () => [connection, connection]
        connection.getParsedTransaction.mockImplementation(async (sig: string) =>
            sig === SIG ? parsedTx({ slot: 100 }) : { ...parsedTx({ slot: 200 }), meta: { err: null } },
        )
        expect((await verifyChallengeEvidence(SIG2, recorded)).status).toBe("unreachable")
    })

    it("reads a recorded proof answered without metadata at its slot, all the order check reads", async () => {
        connection.getParsedTransaction.mockResolvedValue({ ...parsedTx({ slot: 100 }), meta: null })
        expect(await verifyProofSupersedes(101, SIG)).toEqual({ status: "valid", slot: 101 })
        expect((await verifyProofSupersedes(100, SIG)).status).toBe("invalid")
    })

    it("reads a recorded proof answered without a slot as unreachable, not refused", async () => {
        connection.getParsedTransaction.mockResolvedValue({ ...parsedTx({ slot: 100 }), slot: undefined })
        expect((await verifyProofSupersedes(101, SIG)).status).toBe("unreachable")
    })

    it("does not cache SolanaReadBusyError as an outage on any check or through keepOutage", async () => {
        const busy = new SolanaReadBusyError("Solana read limit reached (2 running, 4 queued)")
        const proof = { mint: MINT, owner: OWNER, proofTx: SIG }

        connection.getParsedTransaction.mockImplementation(async (sig: string) =>
            sig === SIG
                ? parsedTx({ slot: 100 })
                : parsedTx({ slot: 200, pre: [[MINT, OWNER, "1"]], post: [[MINT, OWNER, "0"]] }),
        )
        connection.getTokenLargestAccounts.mockResolvedValue(largestHeld(9))
        connection.getParsedAccountInfo.mockResolvedValue(tokenAccountInfo(9, OWNER, "1"))

        askEverySolana.mockRejectedValueOnce(busy)
        expect(await verifyNftProof(proof, VALIDATOR, STAKE_TS)).toMatchObject({ status: "unreachable", busy: true })
        expect(await verifyNftProof(proof, VALIDATOR, STAKE_TS)).toEqual({ status: "valid", slot: 100 })

        askEverySolana.mockRejectedValueOnce(busy)
        const ownerRes = await verifyCurrentOwner(MINT, OWNER, { unmarked: true })
        expect(ownerRes).toMatchObject({ status: "unreachable", busy: true })
        keepOutage(ownerRes)
        expect(await verifyCurrentOwner(MINT, OWNER)).toEqual({ status: "valid", slot: 9 })

        askEverySolana.mockRejectedValueOnce(busy)
        const recRes = await readRecordedProofSlot(SIG, { unmarked: true })
        expect(recRes).toMatchObject({ status: "unreachable", busy: true })
        keepOutage(recRes)
        expect(await readRecordedProofSlot(SIG)).toEqual({ status: "valid", slot: 100 })

        askEverySolana.mockRejectedValueOnce(busy)
        expect(await verifyChallengeEvidence(SIG2, proof)).toMatchObject({ status: "unreachable", busy: true })
        expect(await verifyChallengeEvidence(SIG2, proof)).toEqual({ status: "valid", slot: 200 })
    })
})
