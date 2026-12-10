import { afterEach, beforeEach, describe, expect, it, jest } from "@jest/globals"

jest.mock("@/utilities/logger", () => ({
    __esModule: true,
    default: { info: jest.fn(), debug: jest.fn(), warning: jest.fn(), error: jest.fn() },
}))
const identity = { solanaRpc: "", heliusApiKey: "", validatorSolanaRpcs: "" }
jest.mock("src/config", () => ({
    __esModule: true,
    Config: { getInstance: () => ({ identity }) },
}))

// The real endpoint list, read limiter and shared cache: only the RPC call
// each endpoint answers is stubbed, by endpoint URL and signature.
import { Connection } from "@solana/web3.js"
import { resetSolanaConnectionsForTesting, sharedSolanaRead, SOLANA_RPC_TIMEOUT_MS } from "@/features/staking/solanaRpc"
import { resetSolanaProofCacheForTesting, verifyChallengeEvidence } from "@/features/staking/solanaProof"

const MINT = "7M7TxyCHoX3jmUNh68QxWWnUSbxJwEUTJoN5dHxTctGH"
const OWNER = "2edqWDWbFkTjkcTb4zzj3PwQBHJeXbFuiAynm4bj46yP"
const BUYER = "35MxXW1w6WodorZqZxoZVpXaukNo2n6q2T8zwgamPL3e"
const PROOF_SIG = "5VERv8NMvzbJMEkV8xnrLkEaWRtSz9CosKDYjCJjBRnbJLgp8uirBgmQpjKhoR4tjF3ZpRzrFmBV6UjKdiSZkQUW"
const EVIDENCE_SIG = "4uQeVj5tqViQh7yWWGStvkEG1Zmhx6uasJtWCJziofM9hxRbmg6uMLCpjxvBuHFTaN8wPBaDJVHxuN6Lw6dZZMCt"
const recorded = { mint: MINT, owner: OWNER, proofTx: PROOF_SIG }

const A = "https://a.example"
const B = "https://b.example"
const C = "https://c.example"

type Row = [mint: string, owner: string, amount: string]

function tx(slot: number, pre: Row[], post: Row[], err: unknown = null) {
    const balances = (rows: Row[]) => rows.map(([mint, owner, amount]) => ({ mint, owner, uiTokenAmount: { amount } }))
    return {
        slot,
        blockTime: 1_700_000_000,
        meta: { err, preTokenBalances: balances(pre), postTokenBalances: balances(post) },
        transaction: { message: { accountKeys: [], instructions: [] } },
    }
}

const PROOF = tx(100, [], [[MINT, OWNER, "1"]])
const TRANSFER = tx(200, [[MINT, OWNER, "1"]], [[MINT, BUYER, "1"]])

const HANG = Symbol("hang")
type Answer = unknown

/** What each endpoint answers for each signature; a missing entry is "not found". */
let chain: Record<string, Record<string, Answer>> = {}

function serve(url: string, answers: Record<string, Answer>): void {
    chain[url] = answers
}

/** Every endpoint holds the proof; `evidence` per endpoint (null: not found). */
function evidenceAt(evidence: Record<string, Answer>): void {
    for (const [url, answer] of Object.entries(evidence)) {
        serve(url, { [PROOF_SIG]: PROOF, [EVIDENCE_SIG]: answer })
    }
}

function endpoints(...urls: string[]): void {
    identity.solanaRpc = ""
    identity.heliusApiKey = ""
    identity.validatorSolanaRpcs = urls.join(",")
}

beforeEach(() => {
    chain = {}
    resetSolanaConnectionsForTesting()
    resetSolanaProofCacheForTesting()
    jest.spyOn(Connection.prototype, "getParsedTransaction").mockImplementation(function (
        this: Connection,
        signature: string,
    ) {
        const answer = chain[this.rpcEndpoint]?.[signature] ?? null
        if (answer === HANG) return new Promise(() => {})
        if (answer instanceof Error) return Promise.reject(answer)
        return Promise.resolve(answer)
    } as never)
})

afterEach(() => {
    jest.restoreAllMocks()
    jest.useRealTimers()
})

describe("challenge evidence counts only when endpoints with two host names return the same slot, outcome and balances of the recorded mint and owner", () => {
    it("is not valid when one endpoint returns a transfer the others answer not found", async () => {
        identity.solanaRpc = C
        identity.heliusApiKey = ""
        identity.validatorSolanaRpcs = `${A},${B}`
        evidenceAt({ [C]: TRANSFER, [A]: null, [B]: null })
        const r = await verifyChallengeEvidence(EVIDENCE_SIG, recorded)
        expect(r.status).toBe("unreachable")
        expect((r as { reason: string }).reason).toContain("two must agree")
    })

    it("is valid when endpoints with two host names agree on the transfer and the proof", async () => {
        endpoints(A, B)
        evidenceAt({ [A]: TRANSFER, [B]: TRANSFER })
        expect(await verifyChallengeEvidence(EVIDENCE_SIG, recorded)).toEqual({ status: "valid", slot: 200 })
    })

    it("compares only the slot, outcome and balances of the recorded mint and owner", async () => {
        // Block time and message are not compared: these two answers agree.
        endpoints(A, B)
        const other = {
            ...TRANSFER,
            blockTime: TRANSFER.blockTime + 1,
            transaction: { message: { accountKeys: [BUYER], instructions: [] } },
        }
        evidenceAt({ [A]: TRANSFER, [B]: other })
        expect(await verifyChallengeEvidence(EVIDENCE_SIG, recorded)).toEqual({ status: "valid", slot: 200 })
    })

    it("is valid when one endpoint answers the proof and the evidence without a block time", async () => {
        // Solana may answer a transaction with blockTime null. A challenge
        // does not read it, so such an answer still agrees.
        endpoints(A, B)
        serve(A, { [PROOF_SIG]: { ...PROOF, blockTime: null }, [EVIDENCE_SIG]: { ...TRANSFER, blockTime: null } })
        serve(B, { [PROOF_SIG]: PROOF, [EVIDENCE_SIG]: TRANSFER })
        expect(await verifyChallengeEvidence(EVIDENCE_SIG, recorded)).toEqual({ status: "valid", slot: 200 })
    })

    it("is valid when one endpoint answers only the evidence without a block time", async () => {
        endpoints(A, B)
        evidenceAt({ [A]: TRANSFER, [B]: { ...TRANSFER, blockTime: null } })
        expect(await verifyChallengeEvidence(EVIDENCE_SIG, recorded)).toEqual({ status: "valid", slot: 200 })
    })

    it("is not valid when two endpoints disagree on the recorded owner's balances", async () => {
        endpoints(A, B)
        evidenceAt({ [A]: TRANSFER, [B]: tx(200, [[MINT, OWNER, "1"]], [[MINT, OWNER, "1"]]) })
        expect((await verifyChallengeEvidence(EVIDENCE_SIG, recorded)).status).toBe("unreachable")
    })

    it("is not valid when two endpoints disagree on the evidence's slot", async () => {
        endpoints(A, B)
        evidenceAt({ [A]: TRANSFER, [B]: tx(250, [[MINT, OWNER, "1"]], [[MINT, BUYER, "1"]]) })
        expect((await verifyChallengeEvidence(EVIDENCE_SIG, recorded)).status).toBe("unreachable")
    })

    it("is not valid when two endpoints disagree on whether the evidence failed", async () => {
        endpoints(A, B)
        evidenceAt({ [A]: TRANSFER, [B]: tx(200, [[MINT, OWNER, "1"]], [[MINT, BUYER, "1"]], { InstructionError: [0, "Custom"] }) })
        expect((await verifyChallengeEvidence(EVIDENCE_SIG, recorded)).status).toBe("unreachable")
    })

    it("is not valid when two endpoints disagree on the proof's slot", async () => {
        endpoints(A, B)
        serve(A, { [PROOF_SIG]: PROOF, [EVIDENCE_SIG]: TRANSFER })
        serve(B, { [PROOF_SIG]: tx(300, [], [[MINT, OWNER, "1"]]), [EVIDENCE_SIG]: TRANSFER })
        expect((await verifyChallengeEvidence(EVIDENCE_SIG, recorded)).status).toBe("unreachable")
    })

    it("is not valid when only one endpoint holds the proof", async () => {
        endpoints(A, B)
        serve(A, { [PROOF_SIG]: PROOF, [EVIDENCE_SIG]: TRANSFER })
        serve(B, { [EVIDENCE_SIG]: TRANSFER })
        expect((await verifyChallengeEvidence(EVIDENCE_SIG, recorded)).status).toBe("unreachable")
    })

    it("refuses evidence only when two endpoints agree it fails a rule", async () => {
        endpoints(A, B)
        evidenceAt({ [A]: tx(50, [[MINT, OWNER, "1"]], [[MINT, BUYER, "1"]]), [B]: tx(50, [[MINT, OWNER, "1"]], [[MINT, BUYER, "1"]]) })
        expect((await verifyChallengeEvidence(EVIDENCE_SIG, recorded)).status).toBe("invalid")
    })

    it("never judges a challenge valid on a node with one endpoint", async () => {
        endpoints(A)
        evidenceAt({ [A]: TRANSFER })
        const r = await verifyChallengeEvidence(EVIDENCE_SIG, recorded)
        expect(r.status).toBe("unreachable")
        expect((r as { reason: string }).reason).toContain("two must agree")
    })

    it("counts two URLs on one host name as one endpoint", async () => {
        endpoints(A, `${A}/`)
        evidenceAt({ [A]: TRANSFER, [`${A}/`]: TRANSFER })
        expect((await verifyChallengeEvidence(EVIDENCE_SIG, recorded)).status).toBe("unreachable")
    })

    // An unreachable check is what the admission reports as "Challenge evidence could not be verified".
    it("counts one host name on two ports as one endpoint", async () => {
        const [P443, P8443] = ["https://rpc.example:443", "https://rpc.example:8443"]
        endpoints(P443, P8443)
        evidenceAt({ [P443]: TRANSFER, [P8443]: TRANSFER })
        const r = await verifyChallengeEvidence(EVIDENCE_SIG, recorded)
        expect(r.status).toBe("unreachable")
        expect((r as { reason: string }).reason).toContain("two must agree")
    })

    it("counts host names without case or a trailing dot", async () => {
        const [UPPER, DOT] = ["https://RPC.example", "https://rpc.example."]
        endpoints(UPPER, DOT)
        evidenceAt({ [UPPER]: TRANSFER, [DOT]: TRANSFER })
        const r = await verifyChallengeEvidence(EVIDENCE_SIG, recorded)
        expect(r.status).toBe("unreachable")
        expect((r as { reason: string }).reason).toContain("two must agree")
    })

    it("is valid when endpoints with two different host names agree, on ports of their own", async () => {
        const [P1, P2] = ["https://rpc-one.example:8443", "https://rpc-two.example:8899"]
        endpoints(P1, P2)
        evidenceAt({ [P1]: TRANSFER, [P2]: TRANSFER })
        expect(await verifyChallengeEvidence(EVIDENCE_SIG, recorded)).toEqual({ status: "valid", slot: 200 })
    })

    it("counts an endpoint whose URL does not parse for no host name", async () => {
        // Port out of range: Connection takes it, new URL() does not.
        const BAD = "https://b.example:99999"
        endpoints(A, BAD)
        evidenceAt({ [A]: TRANSFER, [BAD]: TRANSFER })
        const r = await verifyChallengeEvidence(EVIDENCE_SIG, recorded)
        expect(r.status).toBe("unreachable")
        expect((r as { reason: string }).reason).toContain("two must agree")
    })

    it("counts SOLANA_RPC and Helius as endpoints of their own", async () => {
        identity.solanaRpc = C
        identity.heliusApiKey = "k"
        identity.validatorSolanaRpcs = ""
        evidenceAt({ [C]: TRANSFER, "https://mainnet.helius-rpc.com/?api-key=k": TRANSFER })
        // The two built-in public endpoints answer too, and agree.
        evidenceAt({ "https://api.mainnet-beta.solana.com": TRANSFER, "https://solana-rpc.publicnode.com": TRANSFER })
        expect(await verifyChallengeEvidence(EVIDENCE_SIG, recorded)).toEqual({ status: "valid", slot: 200 })
    })
})

describe("challenge evidence when endpoints fail", () => {
    it("is valid when two endpoints agree and a third fails", async () => {
        endpoints(A, B, C)
        evidenceAt({ [A]: TRANSFER, [B]: TRANSFER })
        serve(C, { [PROOF_SIG]: new Error("429 Too Many Requests"), [EVIDENCE_SIG]: new Error("429 Too Many Requests") })
        expect(await verifyChallengeEvidence(EVIDENCE_SIG, recorded)).toEqual({ status: "valid", slot: 200 })
    })

    it("is unreachable when one endpoint returns a transfer and the others fail", async () => {
        endpoints(A, B, C)
        evidenceAt({ [A]: TRANSFER })
        serve(B, { [PROOF_SIG]: new Error("fetch failed"), [EVIDENCE_SIG]: new Error("fetch failed") })
        serve(C, { [PROOF_SIG]: new Error("fetch failed"), [EVIDENCE_SIG]: new Error("fetch failed") })
        expect((await verifyChallengeEvidence(EVIDENCE_SIG, recorded)).status).toBe("unreachable")
    })

    it("is unreachable when every endpoint answers not found", async () => {
        endpoints(A, B)
        evidenceAt({ [A]: null, [B]: null })
        expect((await verifyChallengeEvidence(EVIDENCE_SIG, recorded)).status).toBe("unreachable")
    })

    it("is unreachable after one read timeout when every endpoint hangs", async () => {
        jest.useFakeTimers()
        endpoints(A, B)
        serve(A, { [PROOF_SIG]: HANG, [EVIDENCE_SIG]: HANG })
        serve(B, { [PROOF_SIG]: HANG, [EVIDENCE_SIG]: HANG })
        const pending = verifyChallengeEvidence(EVIDENCE_SIG, recorded)
        await jest.advanceTimersByTimeAsync(SOLANA_RPC_TIMEOUT_MS)
        const r = await pending
        expect(r.status).toBe("unreachable")
        expect((r as { reason: string }).reason).toContain("timed out")
    })

    it("is valid once two endpoints agree, when a third hangs past the read timeout", async () => {
        jest.useFakeTimers()
        endpoints(A, B, C)
        evidenceAt({ [A]: TRANSFER, [B]: TRANSFER })
        serve(C, { [PROOF_SIG]: HANG, [EVIDENCE_SIG]: HANG })
        const pending = verifyChallengeEvidence(EVIDENCE_SIG, recorded)
        await jest.advanceTimersByTimeAsync(SOLANA_RPC_TIMEOUT_MS)
        expect(await pending).toEqual({ status: "valid", slot: 200 })
    })
})

describe("the read every challenge of one transaction shares", () => {
    /** The shared `agreed:` read of `signature`, as cached; rejects if nothing is cached. */
    function sharedRead(signature: string) {
        return sharedSolanaRead<unknown>(
            `agreed:challengeView:${recorded.mint}:${recorded.owner}:hasBalances:untimed:${signature}`,
            () => Promise.reject(new Error("no shared read cached")),
        )
    }

    /**
     * What the shared read keeps of an answer: its slot, block time, outcome, the recorded
     * holder's entries of the two token balance lists, the signing keys and the memo
     * instructions (the fixtures have none).
     */
    function kept(answer: {
        slot: number
        blockTime?: number
        meta: { err: unknown; preTokenBalances?: unknown; postTokenBalances?: unknown }
        transaction?: { message: { accountKeys: { signer: boolean }[] } }
    }) {
        const held = (list: unknown) =>
            Array.isArray(list) ? list.filter(b => b.mint === recorded.mint && b.owner === recorded.owner) : list
        const { err } = answer.meta
        const preTokenBalances = held(answer.meta.preTokenBalances)
        const postTokenBalances = held(answer.meta.postTokenBalances)
        return {
            slot: answer.slot,
            ...(answer.blockTime === undefined ? {} : { blockTime: answer.blockTime }),
            meta: {
                err,
                ...(preTokenBalances === undefined ? {} : { preTokenBalances }),
                ...(postTokenBalances === undefined ? {} : { postTokenBalances }),
            },
            ...(answer.transaction === undefined
                ? {}
                : {
                      transaction: {
                          message: { accountKeys: answer.transaction.message.accountKeys.filter(k => k.signer), instructions: [] },
                      },
                  }),
        }
    }

    it("agrees when one endpoint's answer carries a large transaction and the other's does not, and keeps only the slot, outcome and the recorded holder's balances", async () => {
        endpoints(A, B)
        const large = {
            ...TRANSFER,
            version: 0,
            transaction: {
                signatures: [EVIDENCE_SIG],
                message: {
                    accountKeys: Array.from({ length: 500 }, () => ({ pubkey: BUYER, signer: false, writable: true })),
                    instructions: Array.from({ length: 500 }, () => ({ programId: BUYER, data: "x".repeat(1_000) })),
                },
            },
        }
        const bare = { slot: TRANSFER.slot, meta: TRANSFER.meta }
        evidenceAt({ [A]: large, [B]: bare })
        expect(await verifyChallengeEvidence(EVIDENCE_SIG, recorded)).toEqual({ status: "valid", slot: 200 })
        expect(await sharedRead(EVIDENCE_SIG)).toStrictEqual({
            // The large answer keeps what the bare one has plus its block time and signers.
            answers: [kept(TRANSFER), kept(bare)],
            hostKeys: ["a.example", "b.example"],
            failures: [],
            endpoints: 2,
        })
        expect(((await sharedRead(PROOF_SIG)) as { answers: unknown[] }).answers).toStrictEqual([kept(PROOF), kept(PROOF)])
    })

    it("shares a poll only when it decides or every endpoint finds nothing", async () => {
        endpoints(A, B, C, "https://d.example")
        serve(A, { [PROOF_SIG]: PROOF, [EVIDENCE_SIG]: TRANSFER })
        serve(B, { [PROOF_SIG]: PROOF, [EVIDENCE_SIG]: { ...TRANSFER, meta: { err: null } } })
        serve(C, { [PROOF_SIG]: PROOF, [EVIDENCE_SIG]: null })
        serve("https://d.example", { [PROOF_SIG]: PROOF, [EVIDENCE_SIG]: new Error("429 Too Many Requests") })
        const r = await verifyChallengeEvidence(EVIDENCE_SIG, recorded)
        expect(r.status).toBe("unreachable")
        expect((r as { reason: string }).reason).toContain("two must agree")
        await expect(sharedRead(EVIDENCE_SIG)).rejects.toThrow("no shared read cached")

        // Every endpoint answered, but no view is on two hosts: not kept either, so one
        // endpoint's answer cannot sit in the cache beside the others' "not found".
        resetSolanaConnectionsForTesting()
        resetSolanaProofCacheForTesting()
        serve("https://d.example", { [PROOF_SIG]: PROOF, [EVIDENCE_SIG]: null })
        const r2 = await verifyChallengeEvidence(EVIDENCE_SIG, recorded)
        expect(r2.status).toBe("unreachable")
        await expect(sharedRead(EVIDENCE_SIG)).rejects.toThrow("no shared read cached")

        // Not found at every endpoint decides, and is kept
        resetSolanaConnectionsForTesting()
        resetSolanaProofCacheForTesting()
        for (const url of [A, B, C, "https://d.example"]) serve(url, { [PROOF_SIG]: PROOF, [EVIDENCE_SIG]: null })
        expect((await verifyChallengeEvidence(EVIDENCE_SIG, recorded)).status).toBe("unreachable")
        expect(await sharedRead(EVIDENCE_SIG)).toStrictEqual({
            answers: [null, null, null, null],
            hostKeys: ["a.example", "b.example", "c.example", "d.example"],
            failures: [],
            endpoints: 4,
        })
    })

    it("keeps only the recorded holder's balances of an answer listing thousands of accounts", async () => {
        endpoints(A, B)
        const crowded = {
            ...TRANSFER,
            meta: {
                ...TRANSFER.meta,
                postTokenBalances: [
                    ...TRANSFER.meta.postTokenBalances,
                    ...Array.from({ length: 5_000 }, (_, i) => ({ mint: MINT, owner: BUYER, uiTokenAmount: { amount: String(i) } })),
                ],
            },
        }
        evidenceAt({ [A]: crowded, [B]: crowded })
        expect(await verifyChallengeEvidence(EVIDENCE_SIG, recorded)).toEqual({ status: "valid", slot: 200 })
        const poll = (await sharedRead(EVIDENCE_SIG)) as { answers: { meta: { postTokenBalances: unknown[] } }[] }
        expect(poll.answers.map(a => a.meta.postTokenBalances)).toStrictEqual([[], []])
        expect(JSON.stringify(poll).length).toBeLessThan(2_000)
    })

    it("gives each seat's (mint, owner) its own challengeView poll and does not reuse an incomplete poll across seats", async () => {
        // One transaction moves the NFTs of two seats. The endpoints agree on
        // the first seat's balances and differ on the second's.
        const MINT2 = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin"
        const OWNER2 = "HN7cABqLq46Es1jh92dQQisAq662SmxELLLsHHe4YWrH"
        const PROOF2_SIG = "3VERv8NMvzbJMEkV8xnrLkEaWRtSz9CosKDYjCJjBRnbJLgp8uirBgmQpjKhoR4tjF3ZpRzrFmBV6UjKdiSZkQUW"
        const seat2 = { mint: MINT2, owner: OWNER2, proofTx: PROOF2_SIG }
        const PROOF2 = tx(100, [], [[MINT2, OWNER2, "1"]])
        const before: Row[] = [[MINT, OWNER, "1"], [MINT2, OWNER2, "1"]]
        endpoints(A, B)
        serve(A, { [PROOF_SIG]: PROOF, [PROOF2_SIG]: PROOF2, [EVIDENCE_SIG]: tx(200, before, [[MINT, BUYER, "1"], [MINT2, BUYER, "1"]]) })
        serve(B, { [PROOF_SIG]: PROOF, [PROOF2_SIG]: PROOF2, [EVIDENCE_SIG]: tx(200, before, [[MINT, BUYER, "1"], [MINT2, OWNER2, "1"]]) })
        const [first, second] = await Promise.all([
            verifyChallengeEvidence(EVIDENCE_SIG, recorded),
            verifyChallengeEvidence(EVIDENCE_SIG, seat2),
        ])
        expect(first).toEqual({ status: "valid", slot: 200 })
        expect(second.status).toBe("unreachable")
        expect((second as { reason: string }).reason).toContain("the endpoints that answered disagree")
        // Each seat has its own (mint, owner) challengeView cache key (2 endpoints x 2 seats).
        const evidenceReads = jest
            .mocked(Connection.prototype.getParsedTransaction)
            .mock.calls.filter(([signature]) => signature === EVIDENCE_SIG)
        expect(evidenceReads).toHaveLength(4)

        // Incomplete poll for seat2 must not poison a subsequent fresh list check for recorded.
        resetSolanaConnectionsForTesting()
        resetSolanaProofCacheForTesting()
        const spy = jest.mocked(Connection.prototype.getParsedTransaction)
        spy.mockClear()
        endpoints(A, B, C)
        const emptyTransfer = tx(200, [], [])
        serve(A, { [PROOF_SIG]: PROOF, [PROOF2_SIG]: PROOF2, [EVIDENCE_SIG]: new Error("429") })
        serve(B, { [PROOF_SIG]: PROOF, [PROOF2_SIG]: PROOF2, [EVIDENCE_SIG]: TRANSFER })
        serve(C, { [PROOF_SIG]: PROOF, [PROOF2_SIG]: PROOF2, [EVIDENCE_SIG]: emptyTransfer })
        const firstChallenge = await verifyChallengeEvidence(EVIDENCE_SIG, seat2)
        expect(firstChallenge).toEqual({
            status: "invalid",
            reason: "evidence does not move the NFT out of the recorded owner",
        })

        // A recovers within the shared-result window; a fresh list check for recorded re-polls and succeeds.
        serve(A, { [PROOF_SIG]: PROOF, [PROOF2_SIG]: PROOF2, [EVIDENCE_SIG]: TRANSFER })
        const secondChallenge = await verifyChallengeEvidence(EVIDENCE_SIG, recorded, { fresh: true, lane: "list" })
        expect(secondChallenge).toEqual({ status: "valid", slot: 200 })
        const polledEvidence = spy.mock.calls.filter(([signature]) => signature === EVIDENCE_SIG)
        expect(polledEvidence).toHaveLength(6)
    })

    it("abstains when one host returns a non-numeric uiTokenAmount.amount", async () => {
        endpoints(A, B, C)
        evidenceAt({
            [A]: TRANSFER,
            [B]: TRANSFER,
            [C]: tx(200, [[MINT, OWNER, "not-a-number"]], [[MINT, BUYER, "1"]]),
        })
        expect(await verifyChallengeEvidence(EVIDENCE_SIG, recorded)).toEqual({ status: "valid", slot: 200 })
    })
})
