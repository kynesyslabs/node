/**
 * web3.js validates a parsed transaction reply on the main thread, at about
 * a second per 3 MB. A transaction read is capped far below the general
 * reply cap, so an endpoint answering with a large well-formed reply is
 * refused before parsing, while a large real transaction still reads.
 * Runs the real Connection against two loopback host names.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, jest } from "@jest/globals"

jest.mock("@/utilities/logger", () => ({
    __esModule: true,
    default: { info: jest.fn(), debug: jest.fn(), warning: jest.fn(), error: jest.fn() },
}))
const identity = { solanaRpc: "", heliusApiKey: "", validatorSolanaRpcs: "" }
jest.mock("src/config", () => ({
    __esModule: true,
    Config: { getInstance: () => ({ identity }) },
}))

import { createServer, type Server } from "http"
import type { AddressInfo } from "net"

import { SOLANA_ACCOUNT_MAX_BYTES, SOLANA_TX_MAX_BYTES, resetSolanaConnectionsForTesting } from "@/features/staking/solanaRpc"
import { resetSolanaProofCacheForTesting, verifyChallengeEvidence, verifyCurrentOwner } from "@/features/staking/solanaProof"

const MINT = "7M7TxyCHoX3jmUNh68QxWWnUSbxJwEUTJoN5dHxTctGH"
const OWNER = "2edqWDWbFkTjkcTb4zzj3PwQBHJeXbFuiAynm4bj46yP"
const BUYER = "35MxXW1w6WodorZqZxoZVpXaukNo2n6q2T8zwgamPL3e"
const PROOF_SIG = "5VERv8NMvzbJMEkV8xnrLkEaWRtSz9CosKDYjCJjBRnbJLgp8uirBgmQpjKhoR4tjF3ZpRzrFmBV6UjKdiSZkQUW"
const EVIDENCE_SIG = "4uQeVj5tqViQh7yWWGStvkEG1Zmhx6uasJtWCJziofM9hxRbmg6uMLCpjxvBuHFTaN8wPBaDJVHxuN6Lw6dZZMCt"
const recorded = { mint: MINT, owner: OWNER, proofTx: PROOF_SIG }

type Row = [owner: string, amount: string]

function balance(accountIndex: number, owner: string, amount: string) {
    return {
        accountIndex,
        mint: MINT,
        owner,
        programId: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
        uiTokenAmount: { amount, decimals: 0, uiAmount: Number(amount), uiAmountString: amount },
    }
}

/** A finalized parsed transaction in the shape web3.js validates, padded to about `logBytes` of logs. */
function parsedTx(slot: number, pre: Row[], post: Row[], logBytes = 0, extraBalances = 0) {
    const others = Array.from({ length: extraBalances }, (_, i) => balance(1, BUYER, String(i + 2)))
    return {
        slot,
        blockTime: 1_700_000_000,
        version: 0,
        transaction: {
            signatures: [EVIDENCE_SIG],
            message: {
                accountKeys: [{ pubkey: OWNER, signer: true, writable: true, source: "transaction" }],
                instructions: [],
                recentBlockhash: "11111111111111111111111111111111",
                addressTableLookups: [],
            },
        },
        meta: {
            err: null,
            fee: 5000,
            preBalances: [0],
            postBalances: [0],
            innerInstructions: [],
            logMessages: logBytes > 0 ? Array.from({ length: Math.ceil(logBytes / 100) }, () => "Program log: " + "x".repeat(87)) : [],
            preTokenBalances: pre.map(([owner, amount], i) => balance(i, owner, amount)),
            postTokenBalances: [...post.map(([owner, amount], i) => balance(i, owner, amount)), ...others],
            loadedAddresses: { writable: [], readonly: [] },
            computeUnitsConsumed: 1000,
        },
    }
}

let replies: Record<string, unknown> = {}
let server: Server
let port = 0

beforeAll(async () => {
    server = createServer((req, res) => {
        let body = ""
        req.on("data", chunk => (body += chunk))
        req.on("end", () => {
            const call = JSON.parse(body) as { id: unknown; params: unknown[] }
            res.writeHead(200, { "Content-Type": "application/json" })
            res.end(JSON.stringify({ jsonrpc: "2.0", id: call.id, result: replies[String(call.params[0])] ?? null }))
        })
    })
    await new Promise<void>(r => server.listen(0, "127.0.0.1", r))
    port = (server.address() as AddressInfo).port
})
afterAll(() => new Promise<void>(r => server.close(() => r())))

beforeEach(() => {
    // Two host names for one loopback server, so two hosts can agree
    identity.solanaRpc = ""
    identity.validatorSolanaRpcs = `http://127.0.0.1:${port},http://localhost:${port}`
    resetSolanaConnectionsForTesting()
    resetSolanaProofCacheForTesting()
})

describe("a transaction read", () => {
    it("refuses a well-formed reply over the transaction cap without parsing it", async () => {
        replies = {
            [PROOF_SIG]: parsedTx(100, [], [[OWNER, "1"]]),
            // About 3 MB of other accounts' balances: the measured shape
            [EVIDENCE_SIG]: parsedTx(200, [[OWNER, "1"]], [[BUYER, "1"]], 0, 12_000),
        }
        expect(JSON.stringify(replies[EVIDENCE_SIG]).length).toBeGreaterThan(2_500_000)
        const started = performance.now()
        const r = await verifyChallengeEvidence(EVIDENCE_SIG, recorded)
        const took = performance.now() - started
        expect(r.status).toBe("unreachable")
        expect((r as { reason: string }).reason).toContain(`exceeds ${SOLANA_TX_MAX_BYTES} bytes`)
        // Parsing that reply twice took over a second; refusing it is a download
        expect(took).toBeLessThan(500)
    })

    it("still reads a large real transaction (100 KB of logs) and decides on it", async () => {
        replies = {
            [PROOF_SIG]: parsedTx(100, [], [[OWNER, "1"]]),
            [EVIDENCE_SIG]: parsedTx(200, [[OWNER, "1"]], [[BUYER, "1"]], 100 * 1024),
        }
        const size = JSON.stringify({ jsonrpc: "2.0", id: 1, result: replies[EVIDENCE_SIG] }).length
        expect(size).toBeGreaterThan(100 * 1024)
        expect(size).toBeLessThan(SOLANA_TX_MAX_BYTES)
        expect(await verifyChallengeEvidence(EVIDENCE_SIG, recorded)).toEqual({ status: "valid", slot: 200 })
    })
})

describe("an owner's token accounts read", () => {
    it("refuses a reply over the account cap: one mint's accounts of one owner are a few hundred bytes", async () => {
        replies = {
            [OWNER]: {
                context: { slot: 300 },
                value: Array.from({ length: 2_000 }, () => ({ pubkey: BUYER, account: { data: { parsed: { info: { padding: "z".repeat(100) } } } } })),
            },
        }
        const r = await verifyCurrentOwner(MINT, OWNER)
        expect(r.status).toBe("unreachable")
        expect((r as { reason: string }).reason).toContain(`exceeds ${SOLANA_ACCOUNT_MAX_BYTES} bytes`)
    })
})
