import { afterEach, beforeAll, beforeEach, describe, expect, it, jest } from "@jest/globals"

// A stake's NFT proof and the seat proof it would supersede, read through the
// real endpoint layer from stub endpoints keyed by host. The seat verdict built
// on these reads is covered in validatorsManagement.proofAgreement.test.ts.

jest.mock("@/utilities/logger", () => ({
    __esModule: true,
    default: { info: jest.fn(), debug: jest.fn(), warning: jest.fn(), error: jest.fn(), custom: jest.fn() },
}))

const identity = { solanaRpc: "", heliusApiKey: "", validatorSolanaRpcs: "" }
jest.mock("src/config", () => ({
    __esModule: true,
    Config: { getInstance: () => ({ identity }) },
}))

jest.mock("@/features/staking/nftAllowlist", () => ({
    __esModule: true,
    isAllowlistedMint: jest.fn(() => true),
}))

import { Connection, PublicKey } from "@solana/web3.js"
import { verifySeededNfts } from "@/features/staking/seedNft"
import {
    proofSupersedes,
    readRecordedProofSlot,
    resetSolanaProofCacheForTesting,
    verifyCurrentOwner,
    verifyNftProof,
} from "@/features/staking/solanaProof"
import {
    askEverySolana,
    SOLANA_INTAKE_CONCURRENT_READS,
    SOLANA_INTAKE_QUEUED_READS,
    SOLANA_RPC_TIMEOUT_MS,
    solanaReadLoadForTesting,
    resetSolanaConnectionsForTesting,
} from "@/features/staking/solanaRpc"

// The order check of a stake that evicts a seat, as checkEntranceNft runs it.
const verifyProofSupersedes = async (newSlot: number, recordedProofTx: string) =>
    proofSupersedes(newSlot, await readRecordedProofSlot(recordedProofTx))

const MINT = "7M7TxyCHoX3jmUNh68QxWWnUSbxJwEUTJoN5dHxTctGH"
const OWNER = "2edqWDWbFkTjkcTb4zzj3PwQBHJeXbFuiAynm4bj46yP"
const OTHER = "35MxXW1w6WodorZqZxoZVpXaukNo2n6q2T8zwgamPL3e"
const PROOF_TX = "5VERv8NMvzbJMEkV8xnrLkEaWRtSz9CosKDYjCJjBRnbJLgp8uirBgmQpjKhoR4tjF3ZpRzrFmBV6UjKdiSZkQUW"
const SEAT_PROOF_TX = "4uQeVj5tqViQh7yWWGStvkEG1Zmhx6uasJtWCJziofM9hxRbmg6uMLCpjxvBuHFTaN8wPBaDJVHxuN6Lw6dZZMCt"
const VALIDATOR = "0x" + "a".repeat(64)
const MEMO_PROGRAM = "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr"
const NFT = { mint: MINT, owner: OWNER, proofTx: PROOF_TX }
const STAKE_TS = 1_700_000_600_000 // 10 minutes after the proof's block time

type Balances = Array<[string, string, string]>

const key = (s: string) => ({ toBase58: () => s })

function parsedTx(over: {
    slot?: number
    blockTime?: number | null
    err?: unknown
    signers?: string[]
    memos?: string[]
    pre?: Balances
    post?: Balances
} = {}) {
    const balances = (rows: Balances) =>
        rows.map(([mint, owner, amount]) => ({ mint, owner, uiTokenAmount: { amount } }))
    return {
        slot: over.slot ?? 100,
        blockTime: over.blockTime === undefined ? 1_700_000_000 : over.blockTime,
        meta: {
            err: over.err ?? null,
            preTokenBalances: balances(over.pre ?? [[MINT, OWNER, "1"]]),
            postTokenBalances: balances(over.post ?? [[MINT, OWNER, "1"]]),
        },
        transaction: {
            message: {
                accountKeys: (over.signers ?? [OWNER]).map(s => ({ pubkey: key(s), signer: true })),
                instructions: (over.memos ?? [`demos-validator:${VALIDATOR}`]).map(memo => ({
                    programId: key(MEMO_PROGRAM),
                    parsed: memo,
                })),
            },
        },
    }
}

const HOLDER_ATA = new PublicKey("HN7cABqLq46Es1jh92dQQisAq662SmxELLLsHHe4YWrH")
const LARGEST_HOLDS = {
    context: { slot: 7 },
    value: [{ address: HOLDER_ATA, amount: "1", decimals: 0, uiAmount: 1 }],
}
const HOLDS_ACCOUNT = {
    context: { slot: 7 },
    value: {
        data: {
            program: "spl-token",
            parsed: { type: "account", info: { mint: MINT, owner: OWNER, tokenAmount: { amount: "1" } } },
        },
    },
}
const HANG = Symbol("hang")

/** What one stub endpoint answers to getParsedTransaction, by signature; null when absent. */
let stubs: Record<string, Record<string, unknown>> = {}

/** Configure the endpoints, by `host[:port]`, in order, and what each answers. */
function endpoints(byHost: Record<string, Record<string, unknown>>): void {
    stubs = Object.fromEntries(Object.entries(byHost).map(([host, known]) => [new URL(`https://${host}`).host, known]))
    identity.validatorSolanaRpcs = Object.keys(byHost).map(host => `https://${host}`).join(",")
}

async function answer(value: unknown): Promise<unknown> {
    if (value === HANG) return new Promise(() => {})
    if (value instanceof Error) throw value
    return value
}

beforeAll(() => {
    jest.spyOn(Connection.prototype, "getParsedTransaction").mockImplementation(function (
        this: Connection,
        signature: string,
    ) {
        const known = stubs[new URL(this.rpcEndpoint).host] ?? {}
        return answer(signature in known ? known[signature] : null) as never
    } as never)
    // No associated account and no owner index here: these cases drive the
    // largest-accounts read, the last one an endpoint is asked
    jest.spyOn(Connection.prototype, "getMultipleParsedAccounts").mockImplementation(
        (async () => ({ context: { slot: 7 }, value: [null, null] })) as never,
    )
    jest.spyOn(Connection.prototype, "getParsedTokenAccountsByOwner").mockImplementation(
        (async () => { throw new Error("not served") }) as never,
    )
    jest.spyOn(Connection.prototype, "getTokenLargestAccounts").mockImplementation(
        (async () => LARGEST_HOLDS) as never,
    )
    jest.spyOn(Connection.prototype, "getParsedAccountInfo").mockImplementation(
        (async () => HOLDS_ACCOUNT) as never,
    )
    // Every stub endpoint keeps full history (solanaFullHistoryWarning, read by verifySeededNfts).
    jest.spyOn(Connection.prototype, "getFirstAvailableBlock").mockImplementation((async () => 0) as never)
})

beforeEach(() => {
    resetSolanaConnectionsForTesting()
    resetSolanaProofCacheForTesting()
})

afterEach(() => {
    jest.useRealTimers()
})

const proofAt = (over: Parameters<typeof parsedTx>[0] = {}) => ({ [PROOF_TX]: parsedTx(over) })
// An answer at slot 100 that leaves out what the stake's proof check reads.
const BARE: Array<[string, unknown]> = [
    ["without its token balance lists", { ...parsedTx(), meta: { err: null } }],
    ["without its metadata", { ...parsedTx(), meta: null }],
]
const check =(options: { fresh?: boolean } = {}) => verifyNftProof(NFT, VALIDATOR, STAKE_TS, undefined, options)
const reasonOf = (r: { status: string }) => (r as { reason?: string }).reason ?? ""

describe("a stake's NFT proof counts only when two endpoints on different hosts return the same transaction", () => {
    it("is unreachable when one endpoint returns a proof the other does not have, though the wallet holds the NFT", async () => {
        endpoints({ "a.example": proofAt(), "b.example": {} })
        expect((await verifyCurrentOwner(MINT, OWNER)).status).toBe("valid")
        const r = await check()
        expect(r.status).toBe("unreachable")
        expect(reasonOf(r)).toContain("two must agree")
    })

    it("is valid when both endpoints return the proof alike", async () => {
        endpoints({ "a.example": proofAt(), "b.example": proofAt() })
        expect(await check()).toEqual({ status: "valid", slot: 100 })
    })

    it("does not count two endpoints on one host, whatever their ports", async () => {
        endpoints({ "a.example": proofAt(), "a.example:8899": proofAt(), "A.EXAMPLE.": proofAt() })
        const r = await check()
        expect(r.status).toBe("unreachable")
        expect(reasonOf(r)).toContain("1 host name")
    })

    it.each([
        ["slot", { slot: 101 }],
        ["outcome", { err: { InstructionError: [0, "Custom"] } }],
        ["signer", { signers: [OTHER] }],
        ["memo", { memos: [`demos-validator:0x${"b".repeat(64)}`] }],
        ["balance after", { post: [[MINT, OTHER, "1"]] as Balances }],
        ["balance before", { pre: [[MINT, OTHER, "1"]] as Balances }],
        ["block time", { blockTime: 1_700_000_100 }],
    ])("is unreachable, not refused, when the endpoints disagree on the %s, in either order", async (_field, over) => {
        endpoints({ "a.example": proofAt(), "b.example": proofAt(over) })
        expect((await check()).status).toBe("unreachable")
        resetSolanaConnectionsForTesting()
        endpoints({ "b.example": proofAt(over), "a.example": proofAt() })
        expect((await check({ fresh: true })).status).toBe("unreachable")
    })

    it("compares only what the check reads: another wallet's balance may differ", async () => {
        endpoints({
            "a.example": proofAt({ post: [[MINT, OWNER, "1"], [OTHER, OTHER, "5"]] }),
            "b.example": proofAt(),
        })
        expect((await check()).status).toBe("valid")
    })

    it("judges a proof one endpoint answers without a block time on what the others agree on", async () => {
        endpoints({ "a.example": proofAt({ blockTime: null }), "b.example": proofAt(), "c.example": proofAt() })
        expect(await check()).toEqual({ status: "valid", slot: 100 })
    })

    it("needs the block time the age check reads from two hosts", async () => {
        endpoints({ "a.example": proofAt({ blockTime: null }), "b.example": proofAt() })
        const r = await check()
        expect(r.status).toBe("unreachable")
        expect(reasonOf(r)).toContain("block time")
    })

    it("lets an answer without a block time abstain when two other hosts agree", async () => {
        endpoints({ "a.example": proofAt({ blockTime: null, slot: 99 }), "b.example": proofAt(), "c.example": proofAt() })
        expect(await check()).toEqual({ status: "valid", slot: 100 })
    })

    it.each(BARE)("lets an answer %s abstain when two other hosts agree", async (_label, bare) => {
        endpoints({ "a.example": { [PROOF_TX]: bare }, "b.example": proofAt(), "c.example": proofAt() })
        expect(await check()).toEqual({ status: "valid", slot: 100 })
    })

    it("is invalid when two hosts agree on a proof that fails a rule", async () => {
        endpoints({ "a.example": proofAt({ signers: [OTHER] }), "b.example": proofAt({ signers: [OTHER] }) })
        const r = await check()
        expect(r.status).toBe("invalid")
        expect(reasonOf(r)).toContain("not signed")
    })
})

describe("the proof cache", () => {
    it("never keeps a proof the endpoints did not agree on", async () => {
        endpoints({ "a.example": proofAt(), "b.example": {} })
        expect((await check()).status).toBe("unreachable")
        resetSolanaConnectionsForTesting()
        endpoints({ "a.example": {}, "b.example": {} })
        expect((await check({ fresh: true })).status).toBe("unreachable")
    })

    it("never keeps a refusal the endpoints did not agree on", async () => {
        endpoints({ "a.example": proofAt({ signers: [OTHER] }), "b.example": proofAt() })
        expect((await check()).status).toBe("unreachable")
        resetSolanaConnectionsForTesting()
        endpoints({ "a.example": proofAt(), "b.example": proofAt() })
        expect((await check({ fresh: true })).status).toBe("valid")
    })

    it("keeps an agreed verdict", async () => {
        endpoints({ "a.example": proofAt(), "b.example": proofAt() })
        expect((await check()).status).toBe("valid")
        resetSolanaConnectionsForTesting()
        endpoints({ "a.example": {}, "b.example": {} })
        expect((await check()).status).toBe("valid")
    })
})

describe("the proof a seat was taken with, read to order a later proof against it", () => {
    const seatProof = (over: Parameters<typeof parsedTx>[0] = {}) => ({ [SEAT_PROOF_TX]: parsedTx(over) })

    it("is later when both endpoints return the seat's proof at an earlier slot", async () => {
        endpoints({ "a.example": seatProof(), "b.example": seatProof() })
        expect(await verifyProofSupersedes(200, SEAT_PROOF_TX)).toEqual({ status: "valid", slot: 200 })
        expect((await verifyProofSupersedes(100, SEAT_PROOF_TX)).status).toBe("invalid")
    })

    it.each([
        ["returns it at another slot", seatProof({ slot: 300 })],
        ["does not have it", {}],
        ["returns it without a slot", { [SEAT_PROOF_TX]: { ...parsedTx(), slot: undefined } }],
    ])("is unreachable when one endpoint %s", async (_label, other) => {
        endpoints({ "a.example": seatProof(), "b.example": other })
        const r = await readRecordedProofSlot(SEAT_PROOF_TX)
        expect(r.status).toBe("unreachable")
        expect((await verifyProofSupersedes(200, SEAT_PROOF_TX)).status).toBe("unreachable")
    })

    it.each(BARE)("reads the slot from two hosts when one returns the seat's proof %s", async (_label, bare) => {
        endpoints({ "a.example": seatProof(), "b.example": { [SEAT_PROOF_TX]: bare } })
        expect(await readRecordedProofSlot(SEAT_PROOF_TX)).toEqual({ status: "valid", slot: 100 })
        expect(await verifyProofSupersedes(200, SEAT_PROOF_TX)).toEqual({ status: "valid", slot: 200 })
    })

    it("is unreachable when neither endpoint returns the seat's proof with a slot", async () => {
        const slotless = { [SEAT_PROOF_TX]: { ...parsedTx(), slot: undefined } }
        endpoints({ "a.example": slotless, "b.example": slotless })
        expect((await readRecordedProofSlot(SEAT_PROOF_TX)).status).toBe("unreachable")
    })

    it("is unreachable from one host", async () => {
        endpoints({ "a.example": seatProof() })
        expect((await verifyProofSupersedes(200, SEAT_PROOF_TX)).status).toBe("unreachable")
    })

    it("does not need the block time, which the order check does not read", async () => {
        endpoints({ "a.example": seatProof({ blockTime: null }), "b.example": seatProof() })
        expect(await verifyProofSupersedes(200, SEAT_PROOF_TX)).toEqual({ status: "valid", slot: 200 })
    })
})

describe("endpoints that do not answer", () => {
    it("leave the proof unreachable when none answers", async () => {
        endpoints({ "a.example": { [PROOF_TX]: new Error("429") }, "b.example": { [PROOF_TX]: new Error("503") } })
        expect((await check()).status).toBe("unreachable")
    })

    it("leave the proof unreachable when only one host answered", async () => {
        endpoints({ "a.example": proofAt(), "b.example": { [PROOF_TX]: new Error("503") } })
        const r = await check()
        expect(r.status).toBe("unreachable")
        expect(reasonOf(r)).toContain("two must agree")
    })

    it("leave the proof unreachable when one times out and one answers", async () => {
        jest.useFakeTimers()
        endpoints({ "a.example": proofAt(), "b.example": { [PROOF_TX]: HANG } })
        const pending = check()
        await jest.advanceTimersByTimeAsync(SOLANA_RPC_TIMEOUT_MS)
        expect((await pending).status).toBe("unreachable")
    })

    it("do not stop two hosts that agree", async () => {
        endpoints({ "a.example": proofAt(), "b.example": proofAt(), "c.example": { [PROOF_TX]: new Error("429") } })
        expect((await check()).status).toBe("valid")
    })
})

describe("a node with one Solana endpoint", () => {
    it("judges no stake's proof valid", async () => {
        endpoints({ "a.example": proofAt() })
        const r = await check()
        expect(r.status).toBe("unreachable")
        expect(reasonOf(r)).toContain("of 1 endpoints")
    })
})

describe("launch proofs (go/no-go and genesis-seeds)", () => {
    const row = { address: VALIDATOR, status: "2", staked_amount: "0", nft_mint: MINT, nft_owner: OWNER, nft_proof_tx: PROOF_TX }

    it("pass when two hosts return the proof alike", async () => {
        endpoints({ "a.example": proofAt(), "b.example": proofAt() })
        expect(await verifySeededNfts([row], "seeds")).toEqual([])
    })

    it("do not pass on one endpoint's answer", async () => {
        endpoints({ "a.example": proofAt(), "b.example": {} })
        const reasons = await verifySeededNfts([row], "seeds")
        expect(reasons).toHaveLength(1)
        expect(reasons[0]).toContain("unreachable")
    })

    it("read twelve seats at once, more than the intake lane holds or queues, and pass every one", async () => {
        // A distinct mint, proof and address per seat; both hosts return each proof alike.
        const seats = "123456789ABC".split("").map((c, i) => ({
            address: "0x" + (i + 1).toString(16).padStart(64, "0"),
            mint: MINT.slice(0, -1) + c,
            proofTx: PROOF_TX.slice(0, -1) + c,
        }))
        const known = Object.fromEntries(seats.map(s => [s.proofTx, parsedTx({
            memos: [`demos-validator:${s.address}`],
            pre: [[s.mint, OWNER, "1"]],
            post: [[s.mint, OWNER, "1"]],
        })]))
        endpoints({ "a.example": known, "b.example": known })
        const rows = seats.map(s => ({ ...row, address: s.address, nft_mint: s.mint, nft_proof_tx: s.proofTx }))
        expect(await verifySeededNfts(rows, "seeds")).toEqual([])
    })

    it("tell an operator with endpoints on one host why they cannot pass", async () => {
        endpoints({ "a.example": proofAt(), "a.example:8899": proofAt() })
        const reasons = await verifySeededNfts([row], "seeds")
        expect(reasons).toHaveLength(1)
        expect(reasons[0]).toContain("fewer than two different host names")
        expect(reasons[0]).toContain("VALIDATOR_SOLANA_RPCS")
    })
})

describe("counting positive answers across endpoints", () => {
    it("three hosts, one not found", async () => {
        endpoints({ "a.example": proofAt(), "b.example": proofAt(), "c.example": {} })
        expect(await check()).toEqual({ status: "valid", slot: 100 })
    })

    it("three hosts, one failing", async () => {
        endpoints({
            "a.example": proofAt(),
            "b.example": proofAt(),
            "c.example": { [PROOF_TX]: new Error("429 Too Many Requests") },
        })
        expect(await check()).toEqual({ status: "valid", slot: 100 })
    })

    it("a third host's different answer", async () => {
        endpoints({
            "a.example": proofAt(),
            "b.example": proofAt(),
            "c.example": proofAt({ slot: 999 }),
        })
        expect(await check()).toEqual({ status: "valid", slot: 100 })
    })

    it("one host returning a transaction the others do not", async () => {
        endpoints({ "a.example": proofAt(), "b.example": {}, "c.example": {} })
        expect((await check()).status).toBe("unreachable")
    })

    it("two ports of one host", async () => {
        endpoints({ "a.example:443": proofAt(), "a.example:8899": proofAt(), "b.example": {} })
        expect((await check()).status).toBe("unreachable")
    })

    it("every endpoint not found", async () => {
        endpoints({ "a.example": {}, "b.example": {}, "c.example": {} })
        expect((await check()).status).toBe("unreachable")
    })

    it("an answer without a block time is not counted", async () => {
        endpoints({ "a.example": proofAt({ blockTime: null }), "b.example": proofAt() })
        expect((await check()).status).toBe("unreachable")

        resetSolanaConnectionsForTesting()
        endpoints({
            "a.example": proofAt({ blockTime: null, slot: 99 }),
            "b.example": proofAt(),
            "c.example": proofAt(),
        })
        expect(await check({ fresh: true })).toEqual({ status: "valid", slot: 100 })
    })

    it("two hosts with different block times", async () => {
        endpoints({ "a.example": proofAt({ blockTime: 1_700_000_000 }), "b.example": proofAt({ blockTime: 1_700_000_050 }) })
        expect((await check()).status).toBe("unreachable")
    })

    it("two hosts both return the transaction", async () => {
        endpoints({ "a.example": proofAt(), "b.example": proofAt() })
        expect(await check()).toEqual({ status: "valid", slot: 100 })

        resetSolanaConnectionsForTesting()
        resetSolanaProofCacheForTesting()
        endpoints({ "a.example": proofAt(), "b.example": {} })
        expect((await check({ fresh: true })).status).toBe("unreachable")

        resetSolanaConnectionsForTesting()
        endpoints({ "a.example": proofAt(), "b.example": { [PROOF_TX]: new Error("503") } })
        expect((await check({ fresh: true })).status).toBe("unreachable")
    })

    it("is unreachable when two different views each come from two hosts", async () => {
        endpoints({
            "a.example": proofAt({ slot: 100 }),
            "b.example": proofAt({ slot: 100 }),
            "c.example": proofAt({ slot: 200 }),
            "d.example": proofAt({ slot: 200 }),
        })
        expect((await check()).status).toBe("unreachable")
    })

    it("does not share a poll with a failed endpoint unless it decided", async () => {
        const spy = jest.mocked(Connection.prototype.getParsedTransaction)
        spy.mockClear()

        // Undecided with a failed endpoint: not shared past the read, so the
        // next fresh read polls Solana again and succeeds once b recovers.
        endpoints({ "a.example": proofAt(), "b.example": { [PROOF_TX]: new Error("429") } })
        expect((await check()).status).toBe("unreachable")
        expect(spy).toHaveBeenCalledTimes(2)

        endpoints({ "a.example": proofAt(), "b.example": proofAt() })
        expect(await check({ fresh: true })).toEqual({ status: "valid", slot: 100 })
        expect(spy).toHaveBeenCalledTimes(4)

        // Decided with a failed endpoint: shared for the shared-result window within the same check kind.
        resetSolanaConnectionsForTesting()
        resetSolanaProofCacheForTesting()
        spy.mockClear()
        endpoints({
            "a.example": proofAt(),
            "b.example": proofAt(),
            "c.example": { [PROOF_TX]: new Error("429") },
        })
        expect(await readRecordedProofSlot(PROOF_TX, { fresh: true })).toEqual({ status: "valid", slot: 100 })
        expect(spy).toHaveBeenCalledTimes(3)
        expect(await readRecordedProofSlot(PROOF_TX, { fresh: true })).toEqual({ status: "valid", slot: 100 })
        expect(spy).toHaveBeenCalledTimes(3)
    })

    it("gives checks of different kinds on one signature their own poll", async () => {
        const spy = jest.mocked(Connection.prototype.getParsedTransaction)
        spy.mockClear()

        // readRecordedProofSlot (hasSlot, untimed) decides on a bare answer + a full answer while c fails.
        endpoints({
            "a.example": { [PROOF_TX]: { slot: 100 } },
            "b.example": proofAt(),
            "c.example": { [PROOF_TX]: new Error("429") },
        })
        expect(await readRecordedProofSlot(PROOF_TX)).toEqual({ status: "valid", slot: 100 })
        expect(spy).toHaveBeenCalledTimes(3)

        // c recovers: verifyNftProof (hasBalances, proofView, timed) must not reuse
        // the slot check's partial poll (which had only one full answer).
        endpoints({
            "a.example": { [PROOF_TX]: { slot: 100 } },
            "b.example": proofAt(),
            "c.example": proofAt(),
        })
        expect(await check()).toEqual({ status: "valid", slot: 100 })
        expect(spy).toHaveBeenCalledTimes(6)
    })

    it("does not reuse an incomplete proofView poll across different (mint, owner) tuples", async () => {
        const OTHER_MINT = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin"
        const spy = jest.mocked(Connection.prototype.getParsedTransaction)
        spy.mockClear()

        // a.example 429s, b.example returns the real proof for (MINT, OWNER),
        // and c.example returns empty balances/signers. For (OTHER_MINT, OTHER),
        // b and c agree on the same negative view so that incomplete poll is decided.
        endpoints({
            "a.example": { [PROOF_TX]: new Error("429") },
            "b.example": proofAt(),
            "c.example": proofAt({ pre: [], post: [], signers: [] }),
        })
        const first = await verifyNftProof(
            { mint: OTHER_MINT, owner: OTHER, proofTx: PROOF_TX },
            VALIDATOR,
            STAKE_TS,
        )
        expect(first).toEqual({ status: "invalid", reason: "proof is not signed by nft.owner" })
        expect(spy).toHaveBeenCalledTimes(3)

        // a.example recovers within the shared-result window: a fresh list check
        // for (MINT, OWNER) on the same signature must re-poll Solana and succeed.
        endpoints({
            "a.example": proofAt(),
            "b.example": proofAt(),
            "c.example": proofAt({ pre: [], post: [], signers: [] }),
        })
        const second = await verifyNftProof(
            NFT,
            VALIDATOR,
            STAKE_TS,
            undefined,
            { fresh: true, lane: "list" },
        )
        expect(second).toEqual({ status: "valid", slot: 100 })
        expect(spy).toHaveBeenCalledTimes(6)
    })

    it("abstains when one host returns a partial transaction without transaction.message", async () => {
        const partial = {
            slot: 100,
            blockTime: 1_700_000_000,
            meta: { err: null, preTokenBalances: [], postTokenBalances: [] },
        }
        endpoints({
            "a.example": proofAt(),
            "b.example": proofAt(),
            "c.example": { [PROOF_TX]: partial },
        })
        expect(await check()).toEqual({ status: "valid", slot: 100 })

        // Returns the two agreeing hosts' invalid verdict as well.
        resetSolanaConnectionsForTesting()
        resetSolanaProofCacheForTesting()
        endpoints({
            "a.example": proofAt({ signers: [OTHER] }),
            "b.example": proofAt({ signers: [OTHER] }),
            "c.example": { [PROOF_TX]: partial },
        })
        expect(await check()).toEqual({ status: "invalid", reason: "proof is not signed by nft.owner" })
    })

    it("abstains when one host returns a non-numeric uiTokenAmount.amount", async () => {
        endpoints({
            "a.example": proofAt(),
            "b.example": proofAt(),
            "c.example": proofAt({ post: [[MINT, OWNER, "not-a-number"]] }),
        })
        expect(await check()).toEqual({ status: "valid", slot: 100 })
    })

    it("abstains when one host returns an invalid accountKeys pubkey", async () => {
        const badKeyTx = {
            ...parsedTx(),
            transaction: {
                message: {
                    accountKeys: [{ pubkey: "not-a-pubkey", signer: true }],
                    instructions: parsedTx().transaction.message.instructions,
                },
            },
        }
        endpoints({
            "a.example": proofAt(),
            "b.example": proofAt(),
            "c.example": { [PROOF_TX]: badKeyTx },
        })
        expect(await check()).toEqual({ status: "valid", slot: 100 })
    })

    it("stays unreachable when two of three hosts return malformed answers", async () => {
        const partial = {
            slot: 100,
            blockTime: 1_700_000_000,
            meta: { err: null, preTokenBalances: [], postTokenBalances: [] },
        }
        endpoints({
            "a.example": proofAt(),
            "b.example": { [PROOF_TX]: partial },
            "c.example": proofAt({ post: [[MINT, OWNER, "not-a-number"]] }),
        })
        const res = await check()
        expect(res.status).toBe("unreachable")
        expect((res as { reason: string }).reason).toContain("from 1 host name(s) of 3 endpoints; two must agree")
    })

    it("does not cache an intake-lane busy refusal as an outage, so a retry 2s later reads Solana and succeeds", async () => {
        endpoints({ "a.example": proofAt(), "b.example": proofAt() })
        let releaseAll!: () => void
        const gate = new Promise<string>(resolve => {
            releaseAll = () => resolve("ok")
        })
        const fillers = Array.from(
            { length: SOLANA_INTAKE_CONCURRENT_READS + SOLANA_INTAKE_QUEUED_READS },
            (_, i) => askEverySolana(`fill-${i}`, () => gate, "intake"),
        )
        const spy = jest.mocked(Connection.prototype.getParsedTransaction)
        spy.mockClear()

        const first = await check()
        expect(first.status).toBe("unreachable")
        expect((first as { busy?: boolean }).busy).toBe(true)
        expect((first as { reason: string }).reason).toContain("Solana read limit reached")
        expect(spy).not.toHaveBeenCalled()

        // Drain the intake lane; wait until idle.
        releaseAll()
        await Promise.all(fillers)
        expect(solanaReadLoadForTesting("intake")).toEqual({ running: 0, queued: 0 })

        // Non-fresh retry 2s later (well inside UNREACHABLE_CACHE_MS) reads Solana and succeeds.
        const nowSpy = jest.spyOn(Date, "now").mockReturnValue(Date.now() + 2_000)
        try {
            const retry = await check()
            expect(retry).toEqual({ status: "valid", slot: 100 })
            expect(spy).toHaveBeenCalledTimes(2)
        } finally {
            nowSpy.mockRestore()
        }
    })

    it("does not cache a slot-wait timeout as an outage, so a retry once idle reads Solana and succeeds", async () => {
        jest.useFakeTimers()
        try {
            endpoints({ "a.example": proofAt(), "b.example": proofAt() })
            const never = () => new Promise<never>(() => {})
            const fillers = Array.from(
                { length: 2 * SOLANA_INTAKE_CONCURRENT_READS },
                (_, i) => askEverySolana(`hang-${i}`, never, "intake").catch(() => {}),
            )
            const firstPromise = check()
            jest.advanceTimersByTime(SOLANA_RPC_TIMEOUT_MS)
            const first = await firstPromise
            await Promise.all(fillers)

            expect(first.status).toBe("unreachable")
            expect((first as { busy?: boolean }).busy).toBe(true)
            expect((first as { reason: string }).reason).toContain("no Solana read slot")
            expect(solanaReadLoadForTesting("intake")).toEqual({ running: 0, queued: 0 })

            jest.advanceTimersByTime(2_000)
            const retry = await check()
            expect(retry).toEqual({ status: "valid", slot: 100 })
        } finally {
            jest.useRealTimers()
        }
    })
})
