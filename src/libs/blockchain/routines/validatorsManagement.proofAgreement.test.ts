import { afterAll, beforeAll, beforeEach, describe, expect, it, mock, spyOn } from "bun:test"
import { Connection, PublicKey } from "@solana/web3.js"

import { Config } from "src/config"
import { setNftAllowlistForTesting } from "@/features/staking/nftAllowlist"
import {
    SEAT_JUDGE_TIMEOUT_MS,
    SEAT_TXS_JUDGED_PER_BATCH,
    refusedVerdict,
    resetSeatAdmissionForTesting,
    stakeVerdictKey,
} from "@/features/staking/seatAdmission"
import { resetSolanaProofCacheForTesting } from "@/features/staking/solanaProof"
import {
    SOLANA_RPC_TIMEOUT_MS,
    resetSolanaConnectionsForTesting,
    solanaReadLoadForTesting,
} from "@/features/staking/solanaRpc"
import GCR from "../gcr/gcr"
import Mempool from "../mempool"
import ValidatorsManagement from "./validatorsManagement"

/**
 * The seat verdict on a stake under `nftValidatorGating`, with the real
 * Solana reads behind it and stub endpoints keyed by host: a stake's NFT
 * proof, and the proof of the seat it would evict, count only when two
 * endpoints on different hosts return the same transaction. Anything short
 * of that leaves the stake to be judged again, never refused and held.
 */

const MINT = "7M7TxyCHoX3jmUNh68QxWWnUSbxJwEUTJoN5dHxTctGH"
const OWNER = "2edqWDWbFkTjkcTb4zzj3PwQBHJeXbFuiAynm4bj46yP"
const OTHER = "35MxXW1w6WodorZqZxoZVpXaukNo2n6q2T8zwgamPL3e"
const PROOF_TX = "5VERv8NMvzbJMEkV8xnrLkEaWRtSz9CosKDYjCJjBRnbJLgp8uirBgmQpjKhoR4tjF3ZpRzrFmBV6UjKdiSZkQUW"
// Another proof for the same mint and wallet.
const PROOF_TX2 = "3Yp6ZcVdAnwYtPNkGjYQvVYQqmfrRqZd8hDdvQAj8cCkXUfp8V7aWHcvSBUd1mDgCe4R5mwVxNnkKoaVd3fGsT1u"
const SEAT_PROOF_TX = "4uQeVj5tqViQh7yWWGStvkEG1Zmhx6uasJtWCJziofM9hxRbmg6uMLCpjxvBuHFTaN8wPBaDJVHxuN6Lw6dZZMCt"
const VALIDATOR = "0x" + "a".repeat(64)
const SEATED = "0x" + "c".repeat(64)
const NFT = { mint: MINT, owner: OWNER, proofTx: PROOF_TX }
const STAKE_TS = 1_700_000_600_000 // 10 minutes after the proof's block time

const key = (s: string) => ({ toBase58: () => s })

function parsedTx(over: { slot?: number; signers?: string[]; mint?: string } = {}) {
    const holding = [{ mint: over.mint ?? MINT, owner: OWNER, uiTokenAmount: { amount: "1" } }]
    return {
        slot: over.slot ?? 100,
        blockTime: 1_700_000_000,
        meta: { err: null, preTokenBalances: holding, postTokenBalances: holding },
        transaction: {
            message: {
                accountKeys: (over.signers ?? [OWNER]).map(s => ({ pubkey: key(s), signer: true })),
                instructions: [{ programId: key("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr"), parsed: `demos-validator:${VALIDATOR}` }],
            },
        },
    }
}

/** What each stub endpoint answers to getParsedTransaction, by host and signature; null when absent. A function is awaited. */
let stubs: Record<string, Record<string, unknown>> = {}
/** Awaited at every owner holding check, with the endpoint's host; a throw is that endpoint's failure. */
let onOwnerRead: (host: string) => unknown = () => {}
/** Never answers: the endpoint is silent until the read timeout. */
const silent = () => new Promise<never>(() => {})

const ENV_KEYS = ["VALIDATOR_SOLANA_RPCS", "SOLANA_RPC", "HELIUS_API_KEY"] as const
const savedEnv = Object.fromEntries(ENV_KEYS.map(name => [name, process.env[name]]))

function endpoints(byHost: Record<string, Record<string, unknown>>): void {
    stubs = byHost
    process.env.VALIDATOR_SOLANA_RPCS = Object.keys(byHost).map(host => `https://${host}`).join(",")
    Config.resetInstance()
}

beforeAll(() => {
    process.env.SOLANA_RPC = ""
    process.env.HELIUS_API_KEY = ""
    spyOn(Connection.prototype, "getParsedTransaction").mockImplementation(async function (
        this: Connection,
        signature: string,
    ) {
        const known = stubs[new URL(this.rpcEndpoint).host] ?? {}
        const value = signature in known ? known[signature] : null
        return (typeof value === "function" ? await value() : value) as never
    } as never)
    // No associated account and no owner index here: these cases drive the
    // largest-accounts read, the last one an endpoint is asked
    spyOn(Connection.prototype, "getMultipleParsedAccounts").mockImplementation(
        (async () => ({ context: { slot: 7 }, value: [null, null] })) as never,
    )
    spyOn(Connection.prototype, "getParsedTokenAccountsByOwner").mockImplementation(
        (async () => { throw new Error("not served") }) as never,
    )
    spyOn(Connection.prototype, "getTokenLargestAccounts").mockImplementation(async function (
        this: Connection,
        mint: PublicKey,
    ) {
        await onOwnerRead(new URL(this.rpcEndpoint).host)
        return {
            context: { slot: 7 },
            value: [{ address: mint, amount: "1", decimals: 0, uiAmount: 1 }],
        } as never
    } as never)
    spyOn(Connection.prototype, "getParsedAccountInfo").mockImplementation(async function (
        this: Connection,
        address: PublicKey,
    ) {
        return {
            context: { slot: 7 },
            value: {
                data: {
                    program: "spl-token",
                    parsed: {
                        type: "account",
                        info: { mint: address.toBase58(), owner: OWNER, tokenAmount: { amount: "1" } },
                    },
                },
            },
        } as never
    } as never)
    setNftAllowlistForTesting([MINT])
})

afterAll(() => {
    for (const name of ENV_KEYS) {
        if (savedEnv[name] === undefined) delete process.env[name]
        else process.env[name] = savedEnv[name]
    }
    Config.resetInstance()
    setNftAllowlistForTesting(null)
})

beforeEach(() => {
    resetSolanaConnectionsForTesting()
    resetSolanaProofCacheForTesting()
    resetSeatAdmissionForTesting()
    spyOn(GCR, "getGCRValidatorByMint").mockResolvedValue(null)
    onOwnerRead = () => {}
    stakingVerdicts = []
})

const entrance = (options: { fresh?: boolean; lane?: "intake" | "pool" | "list" } = {}, nft = NFT) =>
    ValidatorsManagement.checkEntranceNft(nft, VALIDATOR, STAKE_TS, options)
const held = () => refusedVerdict(stakeVerdictKey(PROOF_TX, VALIDATOR))

describe("a stake that takes a seat", () => {
    it("is not admitted, and not held as refused, when one endpoint returns a proof another does not have", async () => {
        endpoints({ "a.example": { [PROOF_TX]: parsedTx() }, "b.example": {} })
        const verdict = await entrance()
        expect(verdict.valid).toBe(false)
        expect(verdict.unreachable).toBe(true)
        expect(held()).toBeNull()
    })

    it("is admitted when two endpoints on different hosts return the proof alike", async () => {
        endpoints({ "a.example": { [PROOF_TX]: parsedTx() }, "b.example": { [PROOF_TX]: parsedTx() } })
        expect(await entrance()).toEqual({ valid: true, message: "NFT proof valid" })
    })

    it("is not refused on one endpoint's refusal while another returns a good proof", async () => {
        endpoints({ "a.example": { [PROOF_TX]: parsedTx({ signers: [OTHER] }) }, "b.example": { [PROOF_TX]: parsedTx() } })
        const verdict = await entrance()
        expect(verdict.unreachable).toBe(true)
        expect(held()).toBeNull()
    })

    it("is refused and held when two hosts agree the proof fails a rule", async () => {
        endpoints({
            "a.example": { [PROOF_TX]: parsedTx({ signers: [OTHER] }) },
            "b.example": { [PROOF_TX]: parsedTx({ signers: [OTHER] }) },
        })
        const verdict = await entrance()
        expect(verdict.valid).toBe(false)
        expect(verdict.unreachable).toBeUndefined()
        expect(held()).toContain("not signed")
    })

    it("reads the proof and the wallet's holding at once on fresh reads, within one read timeout", async () => {
        // a.example answers the proof only once it was asked for the holding too.
        const ownerAsked = new Promise<void>(resolve => {
            onOwnerRead = () => resolve()
        })
        endpoints({
            "a.example": { [PROOF_TX]: async () => (await ownerAsked, parsedTx()) },
            "b.example": { [PROOF_TX]: parsedTx() },
        })
        expect(await entrance({ fresh: true })).toEqual({ valid: true, message: "NFT proof valid" })
    })

    it("is not admitted on a node with one Solana endpoint", async () => {
        endpoints({ "a.example": { [PROOF_TX]: parsedTx() } })
        const verdict = await entrance()
        expect(verdict.valid).toBe(false)
        expect(verdict.unreachable).toBe(true)
    })

    it("intake reads a stake's proof before its owner", async () => {
        const order: string[] = []
        let ownerReads = 0
        onOwnerRead = () => {
            ownerReads++
            order.push("owner")
        }
        // When the proof does not pass, intake reads neither the owner nor the recorded seat proof.
        endpoints({ "a.example": {}, "b.example": {} })
        const missing = await entrance()
        expect(missing.unreachable).toBe(true)
        expect(ownerReads).toBe(0)

        resetSolanaConnectionsForTesting()
        resetSolanaProofCacheForTesting()
        let finishProof: () => void = () => {}
        const proofGate = new Promise<void>(resolve => (finishProof = resolve))
        endpoints({
            "a.example": {
                [PROOF_TX]: async () => {
                    order.push("proof:start")
                    await proofGate
                    order.push("proof:end")
                    return parsedTx()
                },
            },
            "b.example": { [PROOF_TX]: parsedTx() },
        })
        const pending = entrance()
        for (let i = 0; i < 10; i++) await Promise.resolve()
        expect(ownerReads).toBe(0)
        finishProof()
        expect(await pending).toEqual({ valid: true, message: "NFT proof valid" })
        expect(order.indexOf("proof:end")).toBeLessThan(order.indexOf("owner"))
    })
})

describe("a stake whose mint backs another seat", () => {
    beforeEach(() => {
        spyOn(GCR, "getGCRValidatorByMint").mockResolvedValue({ address: SEATED, nft_proof_tx: SEAT_PROOF_TX } as never)
    })

    const proofs = (seatProof: unknown) => ({ [PROOF_TX]: parsedTx({ slot: 200 }), [SEAT_PROOF_TX]: seatProof })

    it("evicts it when both endpoints return the seat's proof at an earlier slot", async () => {
        endpoints({ "a.example": proofs(parsedTx({ slot: 100 })), "b.example": proofs(parsedTx({ slot: 100 })) })
        expect(await entrance()).toEqual({ valid: true, message: `NFT proof valid; evicts ${SEATED}` })
    })

    it.each([
        ["returns the seat's proof at a later slot", parsedTx({ slot: 300 })],
        ["does not have the seat's proof", null],
    ])("does not evict it when one endpoint %s", async (_label, seatProof) => {
        endpoints({ "a.example": proofs(parsedTx({ slot: 100 })), "b.example": proofs(seatProof) })
        const verdict = await entrance()
        expect(verdict.valid).toBe(false)
        expect(verdict.unreachable).toBe(true)
        expect(verdict.message).not.toContain("evicts")
        expect(held()).toBeNull()
    })

    it(
        "reads the seat's proof alongside the stake's proof and holding, so one silent endpoint costs one read timeout",
        async () => {
            // a and b answer at once and agree; c answers nothing until each read times out.
            onOwnerRead = host => (host === "c.example" ? silent() : undefined)
            endpoints({
                "a.example": proofs(parsedTx({ slot: 100 })),
                "b.example": proofs(parsedTx({ slot: 100 })),
                "c.example": { [PROOF_TX]: silent, [SEAT_PROOF_TX]: silent },
            })
            const started = Date.now()
            expect(await entrance({ fresh: true, lane: "pool" })).toEqual({
                valid: true,
                message: `NFT proof valid; evicts ${SEATED}`,
            })
            const elapsed = Date.now() - started
            // c was waited out once, not once per read, inside the merge's seat verdict budget.
            expect(elapsed).toBeGreaterThanOrEqual(SOLANA_RPC_TIMEOUT_MS - 50)
            expect(elapsed).toBeLessThan(SEAT_JUDGE_TIMEOUT_MS)
        },
        3 * SOLANA_RPC_TIMEOUT_MS,
    )
})

// Stakes whose mints each back another address's seat: each reads its proof,
// the wallet's holding and the seat's recorded proof at once.
const keyOf = (byte: number) => new PublicKey(new Uint8Array(32).fill(byte)).toBase58()
type RebindingStake = { hash: string; nft: typeof NFT; seatProofTx: string }
/** `count` such stakes numbered from `first`, each with its own mint, proof and seat proof. */
const rebindingStakes = (first: number, count: number): RebindingStake[] =>
    Array.from({ length: count }, (_, n) => ({
        hash: `0xseat${String(first + n).padStart(2, "0")}`,
        nft: { mint: keyOf(1 + first + n), owner: OWNER, proofTx: keyOf(65 + first + n) },
        seatProofTx: keyOf(129 + first + n),
    }))
const after = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))

/**
 * The seats these stakes' mints back, and both hosts answering every read
 * alike: the stake's proof at slot 200, the seat's proof at slot 100, the
 * wallet holding the NFT. Each answer comes after `latency` ms.
 */
function rebindingOnline(stakes: RebindingStake[], latency = 0): void {
    const seatProofOf = new Map(stakes.map(stake => [stake.nft.mint, stake.seatProofTx]))
    spyOn(GCR, "getGCRValidatorByMint").mockImplementation(
        async (mint: string) => ({ address: SEATED, nft_proof_tx: seatProofOf.get(mint) }) as never,
    )
    const answer = (tx: unknown) => (latency > 0 ? async () => (await after(latency), tx) : tx)
    const answers = Object.fromEntries(
        stakes.flatMap(stake => [
            [stake.nft.proofTx, answer(parsedTx({ slot: 200, mint: stake.nft.mint }))],
            [stake.seatProofTx, answer(parsedTx({ slot: 100, mint: stake.nft.mint }))],
        ]),
    )
    if (latency > 0) onOwnerRead = () => after(latency)
    endpoints({ "a.example": answers, "b.example": answers })
}

// The mempool's seat judge, with each seat tx's staking verdict being the
// seat verdict on its stake's NFT.
const nftOfSeatTx = new Map<string, typeof NFT>()
/** Every staking verdict the judge started, so a test can wait for all of its reads. */
let stakingVerdicts: Promise<unknown>[] = []
mock.module("src/libs/network/routines/transactions/handleStakingTx", () => ({
    handleStakingTx: (tx: { hash: string }, options: { fresh?: boolean }) => {
        const verdict = ValidatorsManagement.checkEntranceNft(nftOfSeatTx.get(tx.hash), VALIDATOR, STAKE_TS, options).then(
            r => ({ success: r.valid, message: r.message, unreachable: r.unreachable }),
        )
        stakingVerdicts.push(verdict)
        return verdict
    },
}))
type SeatVerdict = { success: boolean; message: string; unreachable?: boolean } | null
/** Mempool.judgeSeatTransactions on these stakes' seat txs: each verdict raced against SEAT_JUDGE_TIMEOUT_MS. */
function judgeSeatTxs(stakes: RebindingStake[]): Promise<SeatVerdict[]> {
    for (const stake of stakes) nftOfSeatTx.set(stake.hash, stake.nft)
    const seats = stakes.map(stake => ({ hash: stake.hash, content: { type: "validatorStake" } }))
    return (
        Mempool as unknown as {
            judgeSeatTransactions(seats: unknown[], record?: unknown, lane?: string): Promise<SeatVerdict[]>
        }
    ).judgeSeatTransactions(seats, undefined, "pool")
}

describe("one judged batch of stakes whose mints each back another seat", () => {
    const batch = rebindingStakes(0, SEAT_TXS_JUDGED_PER_BATCH)

    beforeAll(() => setNftAllowlistForTesting(batch.map(stake => stake.nft.mint)))
    afterAll(() => setNftAllowlistForTesting([MINT]))

    it("admits every stake when two hosts answer at once: the read queue holds the batch's reads", async () => {
        rebindingOnline(batch)
        // Judged together and fresh, as the merge judges one batch of seat txs.
        const verdicts = await Promise.all(
            batch.map(stake =>
                ValidatorsManagement.checkEntranceNft(stake.nft, VALIDATOR, STAKE_TS, {
                    fresh: true,
                    lane: "pool",
                }),
            ),
        )
        for (const verdict of verdicts) expect(verdict.message).not.toContain("read limit reached")
        expect(verdicts).toEqual(batch.map(() => ({ valid: true, message: `NFT proof valid; evicts ${SEATED}` })))
    })
})

// mergeMempools starts the re-judge of this node's pooled seat txs, then
// judges the batch it merges: up to SEAT_TXS_JUDGED_PER_BATCH seat txs each,
// judged at the same time.
const rejudged = rebindingStakes(0, SEAT_TXS_JUDGED_PER_BATCH)
const merged = rebindingStakes(SEAT_TXS_JUDGED_PER_BATCH, SEAT_TXS_JUDGED_PER_BATCH)

describe("a merge's batch judged while its own pooled seat txs are judged again", () => {
    beforeAll(() => setNftAllowlistForTesting([...rejudged, ...merged].map(stake => stake.nft.mint)))
    afterAll(() => setNftAllowlistForTesting([MINT]))

    it("admits all 32 stakes whose mints each back another seat when two hosts answer at once", async () => {
        rebindingOnline([...rejudged, ...merged])
        // Both judged batches start before either is awaited.
        const rejudge = judgeSeatTxs(rejudged)
        const merge = judgeSeatTxs(merged)
        const verdicts = [...(await rejudge), ...(await merge)]
        for (const verdict of verdicts) expect(verdict?.message).not.toContain("read limit reached")
        expect(verdicts).toEqual(verdicts.map(() => ({ success: true, message: `NFT proof valid; evicts ${SEATED}` })))
    })
})

describe("seat verdicts when every endpoint answers each read after the same latency", () => {
    beforeAll(() => setNftAllowlistForTesting([...rejudged, ...merged].map(stake => stake.nft.mint)))
    afterAll(() => setNftAllowlistForTesting([MINT]))

    // Each stake judged through Mempool.judgeSeatTransactions, whose
    // SEAT_JUDGE_TIMEOUT_MS clock starts before the stake asks for a read
    // slot. Floors: what the same harness admitted with 8 reads running and
    // 32 queued, each stake reading its proof, then the holding, then the
    // seat's proof, one read slot at a time.
    const rows: Array<[latency: number, load: "16 alone" | "16 + 16 with the re-judge", floor: number]> = [
        [300, "16 alone", 16],
        [300, "16 + 16 with the re-judge", 32],
        [500, "16 alone", 16],
        [500, "16 + 16 with the re-judge", 24],
        [800, "16 alone", 16],
        [800, "16 + 16 with the re-judge", 0],
        [1000, "16 alone", 8],
        [1000, "16 + 16 with the re-judge", 0],
    ]
    for (const [latency, load, floor] of rows) {
        it(
            `admits at least ${floor} of ${load} at ${latency}ms a read`,
            async () => {
                const alone = load === "16 alone"
                rebindingOnline(alone ? merged : [...rejudged, ...merged], latency)
                const judging = alone ? [judgeSeatTxs(merged)] : [judgeSeatTxs(rejudged), judgeSeatTxs(merged)]
                const verdicts = (await Promise.all(judging)).flat()
                // Every stake's reads end before the next row starts.
                await Promise.allSettled(stakingVerdicts)
                expect(solanaReadLoadForTesting()).toEqual({ running: 0, queued: 0 })
                expect(verdicts.filter(verdict => verdict?.success).length).toBeGreaterThanOrEqual(floor)
            },
            SEAT_JUDGE_TIMEOUT_MS + 2 * SOLANA_RPC_TIMEOUT_MS,
        )
    }
})

describe("an outage met by a read whose answer the verdict did not need", () => {
    const down = new Error("503 Service Unavailable")
    const PROOF2 = { ...NFT, proofTx: PROOF_TX2 }
    // The stake's proof as endpoints answer it: a and b disagree on PROOF_TX, agree on PROOF_TX2.
    const conflicting = (host: string) => ({
        [PROOF_TX]: parsedTx({ slot: host === "a.example" ? 100 : 101 }),
        [PROOF_TX2]: parsedTx({ slot: 200 }),
    })

    it("is not kept for the holding when the proof did not pass, so another valid proof reads it again", async () => {
        let ownerDown = true
        let ownerReads = 0
        onOwnerRead = () => {
            ownerReads++
            if (ownerDown) throw down
        }
        endpoints({ "a.example": conflicting("a.example"), "b.example": conflicting("b.example") })
        const first = await entrance({ fresh: true })
        expect(first.unreachable).toBe(true)
        expect(first.message).toContain("disagree")
        expect(ownerReads).toBe(2)

        ownerDown = false
        expect(await entrance({}, PROOF2)).toEqual({ valid: true, message: "NFT proof valid" })
        expect(ownerReads).toBe(4)
    })

    it("is not kept for the seat's proof when the proof did not pass, so another valid proof reads it again", async () => {
        spyOn(GCR, "getGCRValidatorByMint").mockResolvedValue({ address: SEATED, nft_proof_tx: SEAT_PROOF_TX } as never)
        let seatDown = true
        const seatProof = () => {
            if (seatDown) throw down
            return parsedTx({ slot: 100 })
        }
        endpoints({
            "a.example": { ...conflicting("a.example"), [SEAT_PROOF_TX]: seatProof },
            "b.example": { ...conflicting("b.example"), [SEAT_PROOF_TX]: seatProof },
        })
        expect((await entrance({ fresh: true })).unreachable).toBe(true)

        seatDown = false
        expect(await entrance({}, PROOF2)).toEqual({ valid: true, message: `NFT proof valid; evicts ${SEATED}` })
    })

    it("is kept for the holding once the proof passed, until a fresh read is answered", async () => {
        let ownerDown = true
        let ownerReads = 0
        onOwnerRead = () => {
            ownerReads++
            if (ownerDown) throw down
        }
        endpoints({ "a.example": { [PROOF_TX]: parsedTx() }, "b.example": { [PROOF_TX]: parsedTx() } })
        expect((await entrance()).unreachable).toBe(true)

        ownerDown = false
        expect((await entrance()).unreachable).toBe(true)
        expect(ownerReads).toBe(2)
        expect(await entrance({ fresh: true })).toEqual({ valid: true, message: "NFT proof valid" })
        expect(ownerReads).toBe(4)
    })
})

describe("gossip intake takes the sequential branch and spends no token on cached invalid proofs", () => {
    it("5 gossip replays of a cached invalid proof spend no token or owner read, and a good stake afterwards is admitted", async () => {
        let ownerReads = 0
        onOwnerRead = () => {
            ownerReads++
        }
        const badProof = { ...NFT, proofTx: PROOF_TX }
        const goodProof = { ...NFT, proofTx: PROOF_TX2 }
        const hosts = {
            [PROOF_TX]: parsedTx({ signers: [OTHER] }),
            [PROOF_TX2]: parsedTx({ slot: 200 }),
        }
        endpoints({ "a.example": hosts, "b.example": hosts })

        // First gossip caches the invalid proof in proofCache without starting an owner read.
        const first = await entrance({ fresh: true, lane: "intake" }, badProof)
        expect(first).toEqual({
            valid: false,
            message: "NFT proof rejected: proof is not signed by nft.owner",
        })
        expect(ownerReads).toBe(0)

        // 5 gossip replays hit proofCache: no owner reads and no intake tokens spent.
        for (let i = 0; i < 5; i++) {
            const replay = await entrance({ fresh: true, lane: "intake" }, badProof)
            expect(replay).toEqual({
                valid: false,
                message: "NFT proof rejected: proof is not signed by nft.owner",
            })
        }
        expect(ownerReads).toBe(0)

        // Good stake afterwards is still admitted on the intake lane (bucket not drained).
        const good = await entrance({ fresh: true, lane: "intake" }, goodProof)
        expect(good).toEqual({ valid: true, message: "NFT proof valid" })
        expect(ownerReads).toBe(2)
    })
})
