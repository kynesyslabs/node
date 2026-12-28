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
const HOLDER_ATA = "HN7cABqLq46Es1jh92dQQisAq662SmxELLLsHHe4YWrH"
const EMPTY_ATA = "11111111111111111111111111111112"
const TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"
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
let statusOverride: number | null = null
let server: Server
let port = 0

function parsedTokenAccount(mint: string, owner: string, amount: string, slot = 300) {
    return {
        context: { slot },
        value: {
            executable: false,
            lamports: 2_039_280,
            owner: TOKEN_PROGRAM,
            rentEpoch: 0,
            data: {
                program: "spl-token",
                parsed: {
                    type: "account",
                    info: {
                        mint,
                        owner,
                        tokenAmount: { amount, decimals: 0, uiAmount: Number(amount), uiAmountString: amount },
                    },
                },
                space: 165,
            },
        },
    }
}

function tokenAccountEntry(pubkey: string, owner: string, amount: string) {
    return {
        pubkey,
        account: {
            executable: false,
            lamports: 2_039_280,
            owner: TOKEN_PROGRAM,
            rentEpoch: 0,
            data: {
                program: "spl-token",
                parsed: {
                    type: "account",
                    info: {
                        isNative: false,
                        mint: MINT,
                        owner,
                        state: "initialized",
                        tokenAmount: { amount, decimals: 0, uiAmount: Number(amount), uiAmountString: amount },
                    },
                },
                space: 165,
            },
        },
    }
}

beforeAll(async () => {
    server = createServer((req, res) => {
        let body = ""
        req.on("data", chunk => (body += chunk))
        req.on("end", () => {
            if (statusOverride !== null) {
                res.writeHead(statusOverride, { "Content-Type": "text/plain" })
                res.end("upstream error")
                return
            }
            const call = JSON.parse(body) as { id: unknown; method: string; params: unknown[] }
            const key = `${call.method}:${String(call.params[0])}`
            // The wallet has no associated account unless a case says so
            const unset = call.method === "getMultipleAccounts" ? { context: { slot: 300 }, value: [null, null] } : null
            const result = key in replies ? replies[key] : replies[String(call.params[0])] ?? unset
            res.writeHead(200, { "Content-Type": "application/json" })
            res.end(JSON.stringify({ jsonrpc: "2.0", id: call.id, result }))
        })
    })
    await new Promise<void>(r => server.listen(0, "127.0.0.1", r))
    port = (server.address() as AddressInfo).port
})
afterAll(() => new Promise<void>(r => server.close(() => r())))

beforeEach(() => {
    // Two host names for one loopback server, so two hosts can agree
    statusOverride = null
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

describe("an owner's single-NFT read", () => {
    it("verifies an owner who has many empty token accounts alongside the holding account", async () => {
        const ownerAccountsReply = {
            context: { slot: 300 },
            value: [
                tokenAccountEntry(HOLDER_ATA, OWNER, "1"),
                ...Array.from({ length: 180 }, () => tokenAccountEntry(EMPTY_ATA, OWNER, "0")),
            ],
        }
        expect(JSON.stringify(ownerAccountsReply).length).toBeGreaterThan(SOLANA_ACCOUNT_MAX_BYTES)
        replies = {
            [`getTokenAccountsByOwner:${OWNER}`]: ownerAccountsReply,
            [`getTokenLargestAccounts:${MINT}`]: {
                context: { slot: 300 },
                value: [
                    { address: HOLDER_ATA, amount: "1", decimals: 0, uiAmount: 1, uiAmountString: "1" },
                    ...Array.from({ length: 19 }, () => ({
                        address: EMPTY_ATA,
                        amount: "0",
                        decimals: 0,
                        uiAmount: 0,
                        uiAmountString: "0",
                    })),
                ],
            },
            [`getAccountInfo:${HOLDER_ATA}`]: parsedTokenAccount(MINT, OWNER, "1", 300),
        }
        expect(await verifyCurrentOwner(MINT, OWNER)).toEqual({ status: "valid", slot: 300 })
    })

    it("rejects a non-owner when the holding account belongs to another wallet", async () => {
        replies = {
            [`getTokenLargestAccounts:${MINT}`]: {
                context: { slot: 300 },
                value: [
                    { address: HOLDER_ATA, amount: "1", decimals: 0, uiAmount: 1, uiAmountString: "1" },
                    ...Array.from({ length: 19 }, () => ({
                        address: EMPTY_ATA,
                        amount: "0",
                        decimals: 0,
                        uiAmount: 0,
                        uiAmountString: "0",
                    })),
                ],
            },
            [`getAccountInfo:${HOLDER_ATA}`]: parsedTokenAccount(MINT, BUYER, "1", 300),
        }
        expect((await verifyCurrentOwner(MINT, OWNER)).status).toBe("invalid")
    })

    it("reports unreachable when endpoints fail", async () => {
        statusOverride = 503
        expect((await verifyCurrentOwner(MINT, OWNER)).status).toBe("unreachable")
    })

    it("refuses a largest-accounts reply over the account cap", async () => {
        replies = {
            [`getTokenLargestAccounts:${MINT}`]: {
                context: { slot: 300 },
                value: Array.from({ length: 2_000 }, () => ({
                    address: EMPTY_ATA,
                    amount: "0",
                    decimals: 0,
                    uiAmount: 0,
                    padding: "z".repeat(100),
                })),
            },
        }
        const r = await verifyCurrentOwner(MINT, OWNER)
        expect(r.status).toBe("unreachable")
        expect((r as { reason: string }).reason).toContain(`exceeds ${SOLANA_ACCOUNT_MAX_BYTES} bytes`)
    })

    it("refuses a holding-account reply over the account cap", async () => {
        replies = {
            [`getTokenLargestAccounts:${MINT}`]: {
                context: { slot: 300 },
                value: [{ address: HOLDER_ATA, amount: "1", decimals: 0, uiAmount: 1, uiAmountString: "1" }],
            },
            [`getAccountInfo:${HOLDER_ATA}`]: {
                context: { slot: 300 },
                value: { padding: "z".repeat(SOLANA_ACCOUNT_MAX_BYTES + 1024) },
            },
        }
        const r = await verifyCurrentOwner(MINT, OWNER)
        expect(r.status).toBe("unreachable")
        expect((r as { reason: string }).reason).toContain(`exceeds ${SOLANA_ACCOUNT_MAX_BYTES} bytes`)
    })
})
