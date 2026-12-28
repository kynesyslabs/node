/**
 * Current-state verification for `seatHolderChallenge`:
 * - D1: 32-byte token account evidence for a moved NFT.
 * - Burn: 32-byte mint address evidence when supply is 0.
 * - D2: cross-owner rebind verified against current holding of the proof's
 *   post-balance token account, falling back to the recorded-slot order check.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it, setSystemTime, spyOn } from "bun:test"
import "src/utilities/logger"
import { Connection, PublicKey } from "@solana/web3.js"

import { Config } from "src/config"
import { setNftAllowlistForTesting } from "@/features/staking/nftAllowlist"
import { provenProofSlot } from "@/features/staking/provenProofSlots"
import {
    refusedVerdict,
    resetSeatAdmissionForTesting,
    stakeVerdictKey,
} from "@/features/staking/seatAdmission"
import {
    UNREACHABLE_CACHE_MS,
    findChallengeEvidence,
    resetSolanaProofCacheForTesting,
    verifyChallengeEvidence,
    verifyHolderAccount,
    verifyHolderMint,
    verifyNftProof,
} from "@/features/staking/solanaProof"
import {
    SOLANA_ACCOUNT_MAX_BYTES,
    SOLANA_INTAKE_CONCURRENT_READS,
    SOLANA_INTAKE_QUEUED_READS,
    SOLANA_SHARED_RESULT_MS,
    askEverySolana,
    resetSolanaConnectionsForTesting,
    sharedSolanaRead,
} from "@/features/staking/solanaRpc"
import { cloneDefaultForkConfig, loadForkConfigFromGenesis } from "@/forks"
import Chain from "@/libs/blockchain/chain"
import GCR from "@/libs/blockchain/gcr/gcr"
import ValidatorsManagement from "@/libs/blockchain/routines/validatorsManagement"
import { getSharedState } from "@/utilities/sharedState"

const MINT = "7M7TxyCHoX3jmUNh68QxWWnUSbxJwEUTJoN5dHxTctGH"
const OTHER_MINT = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin"
const OWNER = "2edqWDWbFkTjkcTb4zzj3PwQBHJeXbFuiAynm4bj46yP"
const BUYER = "35MxXW1w6WodorZqZxoZVpXaukNo2n6q2T8zwgamPL3e"
const HOLDER_ATA = "HN7cABqLq46Es1jh92dQQisAq662SmxELLLsHHe4YWrH"
const JUNK_ADDR = "11111111111111111111111111111112"
const PROOF_SIG = "5VERv8NMvzbJMEkV8xnrLkEaWRtSz9CosKDYjCJjBRnbJLgp8uirBgmQpjKhoR4tjF3ZpRzrFmBV6UjKdiSZkQUW"
const EVIDENCE_SIG = "4uQeVj5tqViQh7yWWGStvkEG1Zmhx6uasJtWCJziofM9hxRbmg6uMLCpjxvBuHFTaN8wPBaDJVHxuN6Lw6dZZMCt"
const SEAT_PROOF_SIG = "3Yp6ZcVdAnwYtPNkGjYQvVYQqmfrRqZd8hDdvQAj8cCkXUfp8V7aWHcvSBUd1mDgCe4R5mwVxNnkKoaVd3fGsT1u"
const VALIDATOR = "0x" + "a".repeat(64)
const SEATED = "0x" + "c".repeat(64)
const STAKE_TS = 1_700_000_600_000
const MEMO_PROGRAM = "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr"
const TOKEN_PROGRAM = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA")

const recorded = { mint: MINT, owner: OWNER, proofTx: PROOF_SIG }
const key = (s: string) => ({ toBase58: () => s })

function tokenAccountResp(mint: string, owner: string, amount: string, slot = 300) {
    return {
        context: { slot },
        value: {
            executable: false,
            lamports: 2_039_280,
            owner: TOKEN_PROGRAM,
            rentEpoch: 0,
            data: {
                program: "spl-token",
                space: 165,
                parsed: {
                    type: "account",
                    info: { mint, owner, tokenAmount: { amount, decimals: 0 } },
                },
            },
        },
    }
}

function mintAccountResp(supply: string, decimals = 0, slot = 300) {
    return {
        context: { slot },
        value: {
            executable: false,
            lamports: 1_461_600,
            owner: TOKEN_PROGRAM,
            rentEpoch: 0,
            data: {
                program: "spl-token",
                space: 82,
                parsed: {
                    type: "mint",
                    info: { supply, decimals, isInitialized: true },
                },
            },
        },
    }
}

const MISSING = { context: { slot: 300 }, value: null }

function proofTxObj(over: {
    slot?: number
    owner?: string
    tokenAccount?: string
} = {}) {
    const owner = over.owner ?? BUYER
    const accountKeys: Array<{ pubkey: { toBase58(): string }; signer: boolean }> = [
        { pubkey: key(owner), signer: true },
    ]
    const postBalance: Record<string, unknown> = {
        mint: MINT,
        owner,
        uiTokenAmount: { amount: "1" },
    }
    if (over.tokenAccount) {
        accountKeys.push({ pubkey: key(over.tokenAccount), signer: false })
        postBalance.accountIndex = 1
    }
    return {
        slot: over.slot ?? 200,
        blockTime: 1_700_000_000,
        meta: {
            err: null,
            preTokenBalances: [postBalance],
            postTokenBalances: [postBalance],
        },
        transaction: {
            message: {
                accountKeys,
                instructions: [{ programId: key(MEMO_PROGRAM), parsed: `demos-validator:${VALIDATOR}` }],
            },
        },
    }
}

function transferTxObj(slot = 200) {
    return {
        slot,
        blockTime: 1_700_000_000,
        meta: {
            err: null,
            preTokenBalances: [{ mint: MINT, owner: OWNER, uiTokenAmount: { amount: "1" } }],
            postTokenBalances: [{ mint: MINT, owner: BUYER, uiTokenAmount: { amount: "1" } }],
        },
        transaction: { message: { accountKeys: [], instructions: [] } },
    }
}

const OWNER_HOLDING_ATA = "So11111111111111111111111111111111111111112"
const LARGEST_OWNER = {
    context: { slot: 300 },
    value: [{ address: new PublicKey(OWNER_HOLDING_ATA), amount: "1", decimals: 0, uiAmount: 1 }],
}

let txStubs: Record<string, Record<string, unknown>> = {}
let acctStubs: Record<string, Record<string, unknown>> = {}
const txReads: string[] = []
let txSpy: ReturnType<typeof spyOn>
let acctSpy: ReturnType<typeof spyOn>
let ownerSpy: ReturnType<typeof spyOn>
let associatedSpy: ReturnType<typeof spyOn>
let byOwnerSpy: ReturnType<typeof spyOn>
let gcrSpy: ReturnType<typeof spyOn>
let tipSpy: ReturnType<typeof spyOn>

const ENV_KEYS = ["VALIDATOR_SOLANA_RPCS", "SOLANA_RPC", "HELIUS_API_KEY"] as const
const savedEnv = Object.fromEntries(ENV_KEYS.map(name => [name, process.env[name]]))

function configureHosts(hosts: string[]): void {
    process.env.VALIDATOR_SOLANA_RPCS = hosts.map(h => `https://${h}`).join(",")
    Config.resetInstance()
}

beforeAll(() => {
    process.env.SOLANA_RPC = ""
    process.env.HELIUS_API_KEY = ""
    setNftAllowlistForTesting([MINT])
    txSpy = spyOn(Connection.prototype, "getParsedTransaction").mockImplementation(async function (
        this: Connection,
        signature: string,
    ) {
        txReads.push(signature)
        const host = new URL(this.rpcEndpoint).host
        const known = txStubs[host] ?? txStubs["*"] ?? {}
        const value = signature in known ? known[signature] : null
        if (value instanceof Error) throw value
        return value as never
    } as never)
    acctSpy = spyOn(Connection.prototype, "getParsedAccountInfo").mockImplementation(async function (
        this: Connection,
        pubkey: PublicKey,
    ) {
        const host = new URL(this.rpcEndpoint).host
        const addr = pubkey.toBase58()
        const known = acctStubs[host] ?? {}
        if (!(addr in known) && addr === OWNER_HOLDING_ATA) {
            return tokenAccountResp(MINT, BUYER, "1", 300) as never
        }
        const value = addr in known ? known[addr] : MISSING
        if (value instanceof Error) throw value
        return value as never
    } as never)
    // No associated account and no owner index here: these cases drive the
    // largest-accounts read, the last one an endpoint is asked
    associatedSpy = spyOn(Connection.prototype, "getMultipleParsedAccounts").mockImplementation(
        (async () => ({ context: { slot: 7 }, value: [null, null] })) as never,
    )
    byOwnerSpy = spyOn(Connection.prototype, "getParsedTokenAccountsByOwner").mockImplementation(
        (async () => { throw new Error("not served") }) as never,
    )
    ownerSpy = spyOn(Connection.prototype, "getTokenLargestAccounts").mockImplementation(
        async () => LARGEST_OWNER as never,
    )
    gcrSpy = spyOn(GCR, "getGCRValidatorByMint").mockResolvedValue(null as never)
    tipSpy = spyOn(Chain, "getLastBlockNumber").mockResolvedValue(10)
})

afterAll(() => {
    txSpy.mockRestore()
    acctSpy.mockRestore()
    ownerSpy.mockRestore()
    associatedSpy.mockRestore()
    byOwnerSpy.mockRestore()
    gcrSpy.mockRestore()
    tipSpy.mockRestore()
    for (const name of ENV_KEYS) {
        if (savedEnv[name] === undefined) delete process.env[name]
        else process.env[name] = savedEnv[name]
    }
    Config.resetInstance()
    getSharedState.forkConfig = cloneDefaultForkConfig()
})

/** Both hosts return the seat's proof at `slot`. */
function seatProofAt(slot: number): void {
    // Every host, the local RPC servers of the size-cap tests included
    txStubs = { "*": { [PROOF_SIG]: proofTxObj({ slot, owner: OWNER }) } }
}

beforeEach(() => {
    seatProofAt(200)
    acctStubs = {}
    txReads.length = 0
    resetSolanaProofCacheForTesting()
    resetSolanaConnectionsForTesting()
    resetSeatAdmissionForTesting()
    configureHosts(["a.example", "b.example"])
    getSharedState.forkConfig = cloneDefaultForkConfig()
    loadForkConfigFromGenesis({
        forks: {
            nftValidatorGating: { activationHeight: 0 },
            seatHolderChallenge: { activationHeight: 0 },
        },
    })
    gcrSpy.mockResolvedValue(null as never)
    tipSpy.mockResolvedValue(10)
})

const ACTIVE_OPTS = { seatHolderChallenge: true } as const

describe("D1 current-holder challenge evidence", () => {
    it("accepts a moved NFT held in a 32-byte token account, reading only the seat's proof from history", async () => {
        const state = {
            [HOLDER_ATA]: tokenAccountResp(MINT, BUYER, "1", 310),
            [MINT]: mintAccountResp("1", 0, 310),
        }
        acctStubs = { "a.example": state, "b.example": state }
        const res = await verifyChallengeEvidence(HOLDER_ATA, recorded, ACTIVE_OPTS)
        expect(res).toEqual({ status: "valid", slot: 310 })
        expect(new Set(txReads)).toEqual(new Set([PROOF_SIG]))
    })

    it("does not take two lagging hosts' holder over the seat's newer proof, and accepts once they catch up", async () => {
        seatProofAt(400)
        const stale = {
            [HOLDER_ATA]: tokenAccountResp(MINT, BUYER, "1", 300),
            [MINT]: mintAccountResp("1", 0, 300),
        }
        acctStubs = { "a.example": stale, "b.example": stale }
        const res = await verifyChallengeEvidence(HOLDER_ATA, recorded, ACTIVE_OPTS)
        expect(res.status).toBe("unreachable")
        expect(res).toMatchObject({ reason: expect.stringContaining("answered from before slot 400") })

        // Lagging hosts are not an outage: once the shared poll expires the
        // next read sees them caught up, with no cache reset
        const fresh = {
            [HOLDER_ATA]: tokenAccountResp(MINT, BUYER, "1", 410),
            [MINT]: mintAccountResp("1", 0, 410),
        }
        acctStubs = { "a.example": fresh, "b.example": fresh }
        setSystemTime(new Date(Date.now() + SOLANA_SHARED_RESULT_MS + 1_000))
        try {
            expect(await verifyChallengeEvidence(HOLDER_ATA, recorded, ACTIVE_OPTS)).toEqual({ status: "valid", slot: 410 })
        } finally {
            setSystemTime()
        }
    })

    it("does not count a host that answers from before the seat's proof", async () => {
        seatProofAt(400)
        acctStubs = {
            "a.example": { [HOLDER_ATA]: tokenAccountResp(MINT, BUYER, "1", 410), [MINT]: mintAccountResp("1", 0, 410) },
            "b.example": { [HOLDER_ATA]: tokenAccountResp(MINT, BUYER, "1", 300), [MINT]: mintAccountResp("1", 0, 410) },
        }
        expect((await verifyChallengeEvidence(HOLDER_ATA, recorded, ACTIVE_OPTS)).status).toBe("unreachable")
    })

    it("lets two fresh hosts decide while a third lags behind the seat's proof", async () => {
        configureHosts(["a.example", "b.example", "c.example"])
        seatProofAt(400)
        const fresh = { [HOLDER_ATA]: tokenAccountResp(MINT, BUYER, "1", 410), [MINT]: mintAccountResp("1", 0, 410) }
        acctStubs = {
            "a.example": fresh,
            "b.example": fresh,
            "c.example": { [HOLDER_ATA]: tokenAccountResp(MINT, OWNER, "1", 300), [MINT]: mintAccountResp("1", 0, 300) },
        }
        expect(await verifyChallengeEvidence(HOLDER_ATA, recorded, ACTIVE_OPTS)).toEqual({ status: "valid", slot: 410 })
    })


    it("rejects the recorded owner's own token account", async () => {
        const state = {
            [HOLDER_ATA]: tokenAccountResp(MINT, OWNER, "1"),
            [MINT]: mintAccountResp("1", 0),
        }
        acctStubs = { "a.example": state, "b.example": state }
        const res = await verifyChallengeEvidence(HOLDER_ATA, recorded, ACTIVE_OPTS)
        expect(res.status).toBe("invalid")
        expect(new Set(txReads)).toEqual(new Set([PROOF_SIG]))
    })

    it("rejects a token account holding another mint", async () => {
        const state = {
            [HOLDER_ATA]: tokenAccountResp(OTHER_MINT, BUYER, "1"),
            [MINT]: mintAccountResp("1", 0),
        }
        acctStubs = { "a.example": state, "b.example": state }
        const res = await verifyChallengeEvidence(HOLDER_ATA, recorded, ACTIVE_OPTS)
        expect(res.status).toBe("invalid")
    })

    it("rejects a token account with amount 0", async () => {
        const state = {
            [HOLDER_ATA]: tokenAccountResp(MINT, BUYER, "0"),
            [MINT]: mintAccountResp("1", 0),
        }
        acctStubs = { "a.example": state, "b.example": state }
        const res = await verifyChallengeEvidence(HOLDER_ATA, recorded, ACTIVE_OPTS)
        expect(res.status).toBe("invalid")
    })

    it("rejects when mint supply is 2", async () => {
        const state = {
            [HOLDER_ATA]: tokenAccountResp(MINT, BUYER, "1"),
            [MINT]: mintAccountResp("2", 0),
        }
        acctStubs = { "a.example": state, "b.example": state }
        const res = await verifyChallengeEvidence(HOLDER_ATA, recorded, ACTIVE_OPTS)
        expect(res.status).toBe("invalid")
    })

    it("rejects when mint decimals is not 0", async () => {
        const state = {
            [HOLDER_ATA]: tokenAccountResp(MINT, BUYER, "1"),
            [MINT]: mintAccountResp("1", 6),
        }
        acctStubs = { "a.example": state, "b.example": state }
        const res = await verifyChallengeEvidence(HOLDER_ATA, recorded, ACTIVE_OPTS)
        expect(res.status).toBe("invalid")
    })

    it("returns unreachable when only one host answers", async () => {
        const state = {
            [HOLDER_ATA]: tokenAccountResp(MINT, BUYER, "1"),
            [MINT]: mintAccountResp("1", 0),
        }
        acctStubs = {
            "a.example": state,
            "b.example": { [HOLDER_ATA]: new Error("timeout"), [MINT]: new Error("timeout") },
        }
        const res = await verifyChallengeEvidence(HOLDER_ATA, recorded, ACTIVE_OPTS)
        expect(res.status).toBe("unreachable")
    })

    it("returns unreachable when one host returns an account that others report missing", async () => {
        acctStubs = {
            "a.example": {
                [HOLDER_ATA]: tokenAccountResp(MINT, BUYER, "1"),
                [MINT]: mintAccountResp("1", 0),
            },
            "b.example": {
                [HOLDER_ATA]: MISSING,
                [MINT]: mintAccountResp("1", 0),
            },
        }
        const res = await verifyChallengeEvidence(HOLDER_ATA, recorded, ACTIVE_OPTS)
        expect(res.status).toBe("unreachable")
    })

    it("returns unreachable for a junk 32-byte address every host reports missing", async () => {
        const state = { [JUNK_ADDR]: MISSING, [MINT]: mintAccountResp("1", 0) }
        acctStubs = { "a.example": state, "b.example": state }
        const res = await verifyChallengeEvidence(JUNK_ADDR, recorded, ACTIVE_OPTS)
        expect(res.status).toBe("unreachable")
    })

    it("keeps the transfer rule and history reads for 64-byte evidence signatures", async () => {
        const txs = {
            [PROOF_SIG]: proofTxObj({ slot: 100, owner: OWNER }),
            [EVIDENCE_SIG]: transferTxObj(200),
        }
        txStubs = { "a.example": txs, "b.example": txs }
        const res = await verifyChallengeEvidence(EVIDENCE_SIG, recorded, ACTIVE_OPTS)
        expect(res).toEqual({ status: "valid", slot: 200 })
        expect(txReads).toContain(PROOF_SIG)
        expect(txReads).toContain(EVIDENCE_SIG)
    })
})

describe("a seat that keeps its proof's slot", () => {
    const moved = {
        [HOLDER_ATA]: tokenAccountResp(MINT, BUYER, "1", 310),
        [MINT]: mintAccountResp("1", 0, 310),
    }

    it("is challenged on current state when history no longer serves the seat's proof", async () => {
        // Both hosts pruned the proof
        txStubs = {}
        acctStubs = { "a.example": moved, "b.example": moved }
        expect((await verifyChallengeEvidence(HOLDER_ATA, recorded, ACTIVE_OPTS)).status).toBe("unreachable")
        resetSolanaProofCacheForTesting()
        txReads.length = 0
        expect(await verifyChallengeEvidence(HOLDER_ATA, { ...recorded, proofSlot: 200 }, ACTIVE_OPTS)).toEqual({ status: "valid", slot: 310 })
        expect(txReads).toEqual([])
    })

    it("still counts only answers from the kept slot on", async () => {
        txStubs = {}
        acctStubs = { "a.example": moved, "b.example": moved }
        const res = await verifyChallengeEvidence(HOLDER_ATA, { ...recorded, proofSlot: 400 }, ACTIVE_OPTS)
        expect(res).toMatchObject({ status: "unreachable", reason: expect.stringContaining("answered from before slot 400") })
    })

    it("admits a cross-owner rebind of a pruned seat on the kept slot", async () => {
        gcrSpy.mockResolvedValue({
            address: SEATED,
            nft_mint: MINT,
            nft_owner: OWNER,
            nft_proof_tx: SEAT_PROOF_SIG,
            nft_proof_slot: 300,
        } as never)
        const newProof = proofTxObj({ slot: 250, owner: BUYER, tokenAccount: HOLDER_ATA })
        // The seat's own proof is gone from history on both hosts
        txStubs = { "a.example": { [PROOF_SIG]: newProof }, "b.example": { [PROOF_SIG]: newProof } }
        acctStubs = { "a.example": moved, "b.example": moved }

        const res = await ValidatorsManagement.checkEntranceNft(
            { mint: MINT, owner: BUYER, proofTx: PROOF_SIG },
            VALIDATOR,
            STAKE_TS,
        )
        expect(res.valid).toBe(true)
        expect(txReads).not.toContain(SEAT_PROOF_SIG)
    })

    it("remembers the slot of a proof it verified, for the seat it takes", async () => {
        expect(provenProofSlot(PROOF_SIG)).toBeNull()
        const res = await verifyNftProof({ mint: MINT, owner: OWNER, proofTx: PROOF_SIG }, VALIDATOR, STAKE_TS)
        expect(res.status).toBe("valid")
        expect(provenProofSlot(PROOF_SIG)).toBe(200)
    })
})

describe("current account state across hosts", () => {
    it("lets a lagging host that has no such account abstain while two hosts agree", async () => {
        configureHosts(["a.example", "b.example", "c.example"])
        const state = {
            [HOLDER_ATA]: tokenAccountResp(MINT, BUYER, "1", 310),
            [MINT]: mintAccountResp("1", 0, 310),
        }
        acctStubs = { "a.example": state, "b.example": state, "c.example": { [MINT]: mintAccountResp("1", 0, 310) } }
        const res = await verifyChallengeEvidence(HOLDER_ATA, recorded, ACTIVE_OPTS)
        expect(res).toEqual({ status: "valid", slot: 310 })
    })

    it("does not refuse a holding on one host's word that the account is gone", async () => {
        acctStubs = {
            "a.example": { [MINT]: mintAccountResp("1", 0) },
            "b.example": { [MINT]: mintAccountResp("1", 0), [HOLDER_ATA]: new Error("429 Too Many Requests") },
        }
        const res = await verifyHolderAccount(HOLDER_ATA, MINT, BUYER, ACTIVE_OPTS)
        expect(res.status).toBe("unreachable")
    })

    it("refuses a holding two hosts agree is gone", async () => {
        const state = { [MINT]: mintAccountResp("1", 0) }
        acctStubs = { "a.example": state, "b.example": state }
        const res = await verifyHolderAccount(HOLDER_ATA, MINT, BUYER, ACTIVE_OPTS)
        expect(res.status).toBe("invalid")
    })
})

describe("local read limits on holder evidence", () => {
    it("does not keep a full intake lane as a Solana outage for current-holder evidence", async () => {
        const state = {
            [HOLDER_ATA]: tokenAccountResp(MINT, BUYER, "1", 310),
            [MINT]: mintAccountResp("1", 0, 310),
        }
        acctStubs = { "a.example": state, "b.example": state }
        let releaseAll!: () => void
        const gate = new Promise<string>(resolve => {
            releaseAll = () => resolve("ok")
        })
        const fillers = Array.from(
            { length: SOLANA_INTAKE_CONCURRENT_READS + SOLANA_INTAKE_QUEUED_READS },
            (_, i) => askEverySolana(`fill-${i}`, () => gate, "intake"),
        )
        try {
            expect(await verifyChallengeEvidence(HOLDER_ATA, recorded, ACTIVE_OPTS)).toMatchObject({ status: "unreachable", busy: true })
        } finally {
            releaseAll()
            await Promise.all(fillers)
        }
        expect(await verifyChallengeEvidence(HOLDER_ATA, recorded, ACTIVE_OPTS)).toEqual({ status: "valid", slot: 310 })
    })
})

describe("Burn challenge evidence", () => {
    it("accepts evidence equal to the recorded mint when supply is 0 without reading history", async () => {
        const state = { [MINT]: mintAccountResp("0", 0, 320) }
        acctStubs = { "a.example": state, "b.example": state }
        const res = await verifyChallengeEvidence(MINT, recorded, ACTIVE_OPTS)
        expect(res).toEqual({ status: "valid", slot: 320 })
        expect(txReads).toEqual([])
    })

    it("rejects burn evidence when mint supply is 1", async () => {
        const state = { [MINT]: mintAccountResp("1", 0) }
        acctStubs = { "a.example": state, "b.example": state }
        const res = await verifyChallengeEvidence(MINT, recorded, ACTIVE_OPTS)
        expect(res.status).toBe("invalid")
    })

    it("returns unreachable for burn evidence when only one host answers", async () => {
        acctStubs = {
            "a.example": { [MINT]: mintAccountResp("0", 0) },
            "b.example": { [MINT]: new Error("503") },
        }
        const res = await verifyChallengeEvidence(MINT, recorded, ACTIVE_OPTS)
        expect(res.status).toBe("unreachable")
    })
})

describe("D2 cross-owner rebind on current holding", () => {
    it("admits a proof older than the seat's when two hosts agree, from the seat's proof slot on, that the new owner holds the NFT", async () => {
        gcrSpy.mockResolvedValue({
            address: SEATED,
            nft_mint: MINT,
            nft_owner: OWNER,
            nft_proof_tx: SEAT_PROOF_SIG,
        } as never)
        const newProof = proofTxObj({ slot: 250, owner: BUYER, tokenAccount: HOLDER_ATA })
        const newerSeatProof = proofTxObj({ slot: 300, owner: OWNER })
        txStubs = {
            "a.example": { [PROOF_SIG]: newProof, [SEAT_PROOF_SIG]: newerSeatProof },
            "b.example": { [PROOF_SIG]: newProof, [SEAT_PROOF_SIG]: newerSeatProof },
        }
        const state = {
            [HOLDER_ATA]: tokenAccountResp(MINT, BUYER, "1", 310),
            [MINT]: mintAccountResp("1", 0, 310),
        }
        acctStubs = { "a.example": state, "b.example": state }

        const res = await ValidatorsManagement.checkEntranceNft(
            { mint: MINT, owner: BUYER, proofTx: PROOF_SIG },
            VALIDATOR,
            STAKE_TS,
        )
        expect(res.valid).toBe(true)
        expect(txReads).toContain(PROOF_SIG)
        expect(txReads).toContain(SEAT_PROOF_SIG)
    })

    it("does not evict a newer seat on holding answered from before the seat's proof, and admits once the hosts catch up", async () => {
        gcrSpy.mockResolvedValue({
            address: SEATED,
            nft_mint: MINT,
            nft_owner: OWNER,
            nft_proof_tx: SEAT_PROOF_SIG,
        } as never)
        // The seat was taken at slot 400; the new owner's proof is from slot 200
        const newProof = proofTxObj({ slot: 200, owner: BUYER, tokenAccount: HOLDER_ATA })
        const newerSeatProof = proofTxObj({ slot: 400, owner: OWNER })
        txStubs = {
            "a.example": { [PROOF_SIG]: newProof, [SEAT_PROOF_SIG]: newerSeatProof },
            "b.example": { [PROOF_SIG]: newProof, [SEAT_PROOF_SIG]: newerSeatProof },
        }
        // Two hosts still show the new owner holding, as of slot 300
        const stale = {
            [HOLDER_ATA]: tokenAccountResp(MINT, BUYER, "1", 300),
            [MINT]: mintAccountResp("1", 0, 300),
        }
        acctStubs = { "a.example": stale, "b.example": stale }
        const nft = { mint: MINT, owner: BUYER, proofTx: PROOF_SIG }

        const first = await ValidatorsManagement.checkEntranceNft(nft, VALIDATOR, STAKE_TS)
        expect(first.valid).toBe(false)
        expect(first.unreachable).toBe(true)
        expect(first.message).toContain("answered from before slot 400")
        expect(refusedVerdict(stakeVerdictKey(PROOF_SIG, VALIDATOR), Date.now())).toBeNull()

        const fresh = {
            [HOLDER_ATA]: tokenAccountResp(MINT, BUYER, "1", 410),
            [MINT]: mintAccountResp("1", 0, 410),
        }
        acctStubs = { "a.example": fresh, "b.example": fresh }
        setSystemTime(new Date(Date.now() + SOLANA_SHARED_RESULT_MS + 1_000))
        try {
            expect((await ValidatorsManagement.checkEntranceNft(nft, VALIDATOR, STAKE_TS)).valid).toBe(true)
        } finally {
            setSystemTime()
        }
    })

    it("falls back to the recorded-slot order check when the new owner's proof account is empty", async () => {
        gcrSpy.mockResolvedValue({
            address: SEATED,
            nft_mint: MINT,
            nft_owner: OWNER,
            nft_proof_tx: SEAT_PROOF_SIG,
        } as never)
        const newProof = proofTxObj({ slot: 250, owner: BUYER, tokenAccount: HOLDER_ATA })
        const oldProof = proofTxObj({ slot: 100, owner: OWNER })
        txStubs = {
            "a.example": { [PROOF_SIG]: newProof, [SEAT_PROOF_SIG]: oldProof },
            "b.example": { [PROOF_SIG]: newProof, [SEAT_PROOF_SIG]: oldProof },
        }
        const state = {
            [HOLDER_ATA]: tokenAccountResp(MINT, BUYER, "0"),
            [MINT]: mintAccountResp("1", 0),
        }
        acctStubs = { "a.example": state, "b.example": state }

        const res = await ValidatorsManagement.checkEntranceNft(
            { mint: MINT, owner: BUYER, proofTx: PROOF_SIG },
            VALIDATOR,
            STAKE_TS,
        )
        expect(res.valid).toBe(true)
        expect(txReads).toContain(SEAT_PROOF_SIG)
    })

    it("runs the recorded-slot order check unchanged for a same-owner rebind", async () => {
        gcrSpy.mockResolvedValue({
            address: SEATED,
            nft_mint: MINT,
            nft_owner: BUYER,
            nft_proof_tx: SEAT_PROOF_SIG,
        } as never)
        const newProof = proofTxObj({ slot: 250, owner: BUYER, tokenAccount: HOLDER_ATA })
        const oldProof = proofTxObj({ slot: 100, owner: BUYER })
        txStubs = {
            "a.example": { [PROOF_SIG]: newProof, [SEAT_PROOF_SIG]: oldProof },
            "b.example": { [PROOF_SIG]: newProof, [SEAT_PROOF_SIG]: oldProof },
        }
        const state = {
            [HOLDER_ATA]: tokenAccountResp(MINT, BUYER, "1"),
            [MINT]: mintAccountResp("1", 0),
        }
        acctStubs = { "a.example": state, "b.example": state }

        const res = await ValidatorsManagement.checkEntranceNft(
            { mint: MINT, owner: BUYER, proofTx: PROOF_SIG },
            VALIDATOR,
            STAKE_TS,
        )
        expect(res.valid).toBe(true)
        expect(txReads).toContain(SEAT_PROOF_SIG)
    })

    it("returns unreachable without caching a refusal when the holding read is unreachable, then admits on recovery", async () => {
        gcrSpy.mockResolvedValue({
            address: SEATED,
            nft_mint: MINT,
            nft_owner: OWNER,
            nft_proof_tx: SEAT_PROOF_SIG,
        } as never)
        // Older proof than the evicted seat's proof: falling back to the order
        // check would produce `invalid` and poison the 10-minute refused cache.
        const newProof = proofTxObj({ slot: 200, owner: BUYER, tokenAccount: HOLDER_ATA })
        const newerSeatProof = proofTxObj({ slot: 300, owner: OWNER })
        txStubs = {
            "a.example": { [PROOF_SIG]: newProof, [SEAT_PROOF_SIG]: newerSeatProof },
            "b.example": { [PROOF_SIG]: newProof, [SEAT_PROOF_SIG]: newerSeatProof },
        }
        acctStubs = {
            "a.example": {
                [HOLDER_ATA]: tokenAccountResp(MINT, BUYER, "1"),
                [MINT]: mintAccountResp("1", 0),
            },
            "b.example": {
                [HOLDER_ATA]: new Error("timeout"),
                [MINT]: mintAccountResp("1", 0),
            },
        }

        let now = 1_700_000_600_000
        const nowSpy = spyOn(Date, "now").mockImplementation(() => now)
        try {
            const first = await ValidatorsManagement.checkEntranceNft(
                { mint: MINT, owner: BUYER, proofTx: PROOF_SIG },
                VALIDATOR,
                STAKE_TS,
            )
            expect(first.valid).toBe(false)
            expect(first.unreachable).toBe(true)
            expect(refusedVerdict(stakeVerdictKey(PROOF_SIG, VALIDATOR), now)).toBeNull()

            // Recover Solana and advance past the 60s unreachable cache (still well
            // inside the 10-minute refused verdict TTL).
            const healthy = {
                [HOLDER_ATA]: tokenAccountResp(MINT, BUYER, "1"),
                [MINT]: mintAccountResp("1", 0),
            }
            acctStubs = { "a.example": healthy, "b.example": healthy }
            now += UNREACHABLE_CACHE_MS + 1

            const second = await ValidatorsManagement.checkEntranceNft(
                { mint: MINT, owner: BUYER, proofTx: PROOF_SIG },
                VALIDATOR,
                STAKE_TS,
            )
            expect(second.valid).toBe(true)
        } finally {
            nowSpy.mockRestore()
        }
    })

    it("returns unreachable when the round-1 mint read is unreachable, then admits on recovery", async () => {
        gcrSpy.mockResolvedValue({
            address: SEATED,
            nft_mint: MINT,
            nft_owner: OWNER,
            nft_proof_tx: SEAT_PROOF_SIG,
        } as never)
        const newProof = proofTxObj({ slot: 200, owner: BUYER, tokenAccount: HOLDER_ATA })
        const newerSeatProof = proofTxObj({ slot: 300, owner: OWNER })
        txStubs = {
            "a.example": { [PROOF_SIG]: newProof, [SEAT_PROOF_SIG]: newerSeatProof },
            "b.example": { [PROOF_SIG]: newProof, [SEAT_PROOF_SIG]: newerSeatProof },
        }
        acctStubs = {
            "a.example": {
                [HOLDER_ATA]: tokenAccountResp(MINT, BUYER, "1"),
                [MINT]: mintAccountResp("1", 0),
            },
            "b.example": {
                [HOLDER_ATA]: tokenAccountResp(MINT, BUYER, "1"),
                [MINT]: new Error("timeout"),
            },
        }

        let now = 1_700_000_600_000
        const nowSpy = spyOn(Date, "now").mockImplementation(() => now)
        try {
            const first = await ValidatorsManagement.checkEntranceNft(
                { mint: MINT, owner: BUYER, proofTx: PROOF_SIG },
                VALIDATOR,
                STAKE_TS,
            )
            expect(first.valid).toBe(false)
            expect(first.unreachable).toBe(true)
            expect(refusedVerdict(stakeVerdictKey(PROOF_SIG, VALIDATOR), now)).toBeNull()

            const healthy = {
                [HOLDER_ATA]: tokenAccountResp(MINT, BUYER, "1"),
                [MINT]: mintAccountResp("1", 0),
            }
            acctStubs = { "a.example": healthy, "b.example": healthy }
            now += UNREACHABLE_CACHE_MS + 1

            const second = await ValidatorsManagement.checkEntranceNft(
                { mint: MINT, owner: BUYER, proofTx: PROOF_SIG },
                VALIDATOR,
                STAKE_TS,
            )
            expect(second.valid).toBe(true)
        } finally {
            nowSpy.mockRestore()
        }
    })

    it("reads nothing else for a gossiped cross-owner rebind whose proof is already judged", async () => {
        gcrSpy.mockResolvedValue({
            address: SEATED,
            nft_mint: MINT,
            nft_owner: OWNER,
            nft_proof_tx: SEAT_PROOF_SIG,
        } as never)
        const nft = { mint: MINT, owner: BUYER, proofTx: PROOF_SIG }
        // Both hosts say the proof does not exist: judged and kept
        const first = await ValidatorsManagement.checkEntranceNft(nft, VALIDATOR, STAKE_TS, { parallel: true })
        expect(first.valid).toBe(false)

        // A read that would start asks for a token first; the judged proof needs none
        let asked = 0
        const onBeforeRead = () => {
            asked++
            return null
        }
        const again = await ValidatorsManagement.checkEntranceNft(nft, VALIDATOR, STAKE_TS, { parallel: true, onBeforeRead })
        expect(again.valid).toBe(false)
        expect(asked).toBe(0)
    })

    it("issues the mint read before the proof read resolves when a merge judges a cross-owner rebind", async () => {
        gcrSpy.mockResolvedValue({
            address: SEATED,
            nft_mint: MINT,
            nft_owner: OWNER,
            nft_proof_tx: SEAT_PROOF_SIG,
        } as never)
        const newProof = proofTxObj({ slot: 250, owner: BUYER, tokenAccount: HOLDER_ATA })
        const events: string[] = []
        let releaseProof!: () => void
        const proofGate = new Promise<void>(resolve => {
            releaseProof = resolve
        })
        let markMintStarted!: () => void
        const mintStarted = new Promise<void>(resolve => {
            markMintStarted = resolve
        })

        const prevTxImpl = txSpy.getMockImplementation()
        const prevAcctImpl = acctSpy.getMockImplementation()
        txSpy.mockImplementation(async function (this: Connection, signature: string) {
            txReads.push(signature)
            events.push(`tx-start:${signature}`)
            if (signature === PROOF_SIG) {
                await proofGate
                events.push(`tx-end:${signature}`)
                return newProof as never
            }
            // The seat's proof is newer, so current holding decides
            if (signature === SEAT_PROOF_SIG) return proofTxObj({ slot: 300, owner: OWNER }) as never
            return null as never
        } as never)
        acctSpy.mockImplementation(async function (this: Connection, pubkey: PublicKey) {
            const addr = pubkey.toBase58()
            events.push(`acct-start:${addr}`)
            if (addr === MINT) {
                markMintStarted()
                return mintAccountResp("1", 0) as never
            }
            if (addr === HOLDER_ATA || addr === OWNER_HOLDING_ATA) {
                return tokenAccountResp(MINT, BUYER, "1") as never
            }
            return MISSING as never
        } as never)

        try {
            // The merge lane judges inside the seat-judging budget, so it reads all at once
            const pending = ValidatorsManagement.checkEntranceNft(
                { mint: MINT, owner: BUYER, proofTx: PROOF_SIG },
                VALIDATOR,
                STAKE_TS,
                { fresh: true, lane: "pool" },
            )
            const startedBeforeProof = await Promise.race([
                mintStarted.then(() => true),
                new Promise<boolean>(resolve => setTimeout(() => resolve(false), 200)),
            ])
            expect(startedBeforeProof).toBe(true)
            expect(events).toContain(`acct-start:${MINT}`)
            expect(events).not.toContain(`tx-end:${PROOF_SIG}`)
            expect(events).not.toContain(`acct-start:${HOLDER_ATA}`)

            releaseProof()
            const res = await pending
            expect(res.valid).toBe(true)
            expect(events.indexOf(`acct-start:${MINT}`)).toBeLessThan(
                events.indexOf(`tx-end:${PROOF_SIG}`),
            )
            expect(events.indexOf(`tx-end:${PROOF_SIG}`)).toBeLessThan(
                events.indexOf(`acct-start:${HOLDER_ATA}`),
            )
        } finally {
            if (prevTxImpl) txSpy.mockImplementation(prevTxImpl)
            if (prevAcctImpl) acctSpy.mockImplementation(prevAcctImpl)
        }
    })

    it("falls back to the recorded-slot order check when the proof token account is missing on both hosts", async () => {
        gcrSpy.mockResolvedValue({
            address: SEATED,
            nft_mint: MINT,
            nft_owner: OWNER,
            nft_proof_tx: SEAT_PROOF_SIG,
        } as never)
        const newProof = proofTxObj({ slot: 250, owner: BUYER, tokenAccount: HOLDER_ATA })
        const oldProof = proofTxObj({ slot: 100, owner: OWNER })
        txStubs = {
            "a.example": { [PROOF_SIG]: newProof, [SEAT_PROOF_SIG]: oldProof },
            "b.example": { [PROOF_SIG]: newProof, [SEAT_PROOF_SIG]: oldProof },
        }
        const state = { [HOLDER_ATA]: MISSING, [MINT]: mintAccountResp("1", 0) }
        acctStubs = { "a.example": state, "b.example": state }

        const newer = await ValidatorsManagement.checkEntranceNft(
            { mint: MINT, owner: BUYER, proofTx: PROOF_SIG },
            VALIDATOR,
            STAKE_TS,
        )
        expect(newer.valid).toBe(true)
        expect(txReads).toContain(SEAT_PROOF_SIG)

        // When the fallback order check finds an older proof, it rejects rather than staying unreachable.
        txReads.length = 0
        resetSolanaProofCacheForTesting()
        resetSolanaConnectionsForTesting()
        resetSeatAdmissionForTesting()
        const olderNewProof = proofTxObj({ slot: 100, owner: BUYER, tokenAccount: HOLDER_ATA })
        const newerSeatProof = proofTxObj({ slot: 250, owner: OWNER })
        txStubs = {
            "a.example": { [PROOF_SIG]: olderNewProof, [SEAT_PROOF_SIG]: newerSeatProof },
            "b.example": { [PROOF_SIG]: olderNewProof, [SEAT_PROOF_SIG]: newerSeatProof },
        }
        const older = await ValidatorsManagement.checkEntranceNft(
            { mint: MINT, owner: BUYER, proofTx: PROOF_SIG },
            VALIDATOR,
            STAKE_TS,
        )
        expect(older.valid).toBe(false)
        expect(older.unreachable).toBeUndefined()
        expect(txReads).toContain(SEAT_PROOF_SIG)
    })

    it("stays unreachable on a proof older than the seat's when the proof account is missing on one host and present on the other", async () => {
        gcrSpy.mockResolvedValue({
            address: SEATED,
            nft_mint: MINT,
            nft_owner: OWNER,
            nft_proof_tx: SEAT_PROOF_SIG,
        } as never)
        const newProof = proofTxObj({ slot: 250, owner: BUYER, tokenAccount: HOLDER_ATA })
        const newerSeatProof = proofTxObj({ slot: 300, owner: OWNER })
        txStubs = {
            "a.example": { [PROOF_SIG]: newProof, [SEAT_PROOF_SIG]: newerSeatProof },
            "b.example": { [PROOF_SIG]: newProof, [SEAT_PROOF_SIG]: newerSeatProof },
        }
        acctStubs = {
            "a.example": {
                [HOLDER_ATA]: MISSING,
                [MINT]: mintAccountResp("1", 0),
            },
            "b.example": {
                [HOLDER_ATA]: tokenAccountResp(MINT, BUYER, "1"),
                [MINT]: mintAccountResp("1", 0),
            },
        }

        const res = await ValidatorsManagement.checkEntranceNft(
            { mint: MINT, owner: BUYER, proofTx: PROOF_SIG },
            VALIDATOR,
            STAKE_TS,
        )
        expect(res.valid).toBe(false)
        expect(res.unreachable).toBe(true)
    })

    it("stays unreachable on a proof older than the seat's when only one host answers null for the proof account", async () => {
        gcrSpy.mockResolvedValue({
            address: SEATED,
            nft_mint: MINT,
            nft_owner: OWNER,
            nft_proof_tx: SEAT_PROOF_SIG,
        } as never)
        const newProof = proofTxObj({ slot: 250, owner: BUYER, tokenAccount: HOLDER_ATA })
        const newerSeatProof = proofTxObj({ slot: 300, owner: OWNER })
        txStubs = {
            "a.example": { [PROOF_SIG]: newProof, [SEAT_PROOF_SIG]: newerSeatProof },
            "b.example": { [PROOF_SIG]: newProof, [SEAT_PROOF_SIG]: newerSeatProof },
        }
        acctStubs = {
            "a.example": {
                [HOLDER_ATA]: MISSING,
                [MINT]: mintAccountResp("1", 0),
            },
            "b.example": {
                [HOLDER_ATA]: new Error("timeout"),
                [MINT]: mintAccountResp("1", 0),
            },
        }

        const res = await ValidatorsManagement.checkEntranceNft(
            { mint: MINT, owner: BUYER, proofTx: PROOF_SIG },
            VALIDATOR,
            STAKE_TS,
        )
        expect(res.valid).toBe(false)
        expect(res.unreachable).toBe(true)
    })
})

describe("Shared cache parsing for current-state account reads", () => {
    it("does not keep raw base64 account data in the shared cache and yields the not-an-account result", async () => {
        const rawBase64 = "A".repeat(4096)
        const rawAccountResp = {
            context: { slot: 350 },
            value: {
                executable: false,
                lamports: 10_000_000,
                owner: new PublicKey("11111111111111111111111111111111"),
                rentEpoch: 0,
                data: [rawBase64, "base64"],
            },
        }
        const state = { [JUNK_ADDR]: rawAccountResp, [MINT]: mintAccountResp("1", 0, 350) }
        acctStubs = { "a.example": state, "b.example": state }

        // Challenge path treats agreed-not-found / non-SPL account as unreachable (never valid).
        const challenge = await verifyChallengeEvidence(JUNK_ADDR, recorded, ACTIVE_OPTS)
        expect(challenge.status).toBe("unreachable")

        // Rebind holder path treats non-SPL base64 account as invalid (not a token account).
        const holder = await verifyHolderAccount(JUNK_ADDR, MINT, BUYER, ACTIVE_OPTS)
        expect(holder.status).toBe("invalid")

        // The shared cache keeps only the parsed null + slot, never the raw base64 payload.
        const cached = await sharedSolanaRead<{ answers: Array<{ state: unknown; slot: number }> }>(
            `getParsedAccountInfo(token):${JUNK_ADDR}`,
            () => Promise.reject(new Error("no shared read cached")),
        )
        expect(cached.answers).toEqual([
            { state: null, slot: 350 },
            { state: null, slot: 350 },
        ])
        expect(JSON.stringify(cached)).not.toContain(rawBase64)
    })

    it("keeps only the parsed token and mint fields in the shared cache", async () => {
        const state = {
            [HOLDER_ATA]: tokenAccountResp(MINT, BUYER, "1", 310),
            [MINT]: mintAccountResp("1", 0, 310),
        }
        acctStubs = { "a.example": state, "b.example": state }

        const res = await verifyChallengeEvidence(HOLDER_ATA, recorded, ACTIVE_OPTS)
        expect(res).toEqual({ status: "valid", slot: 310 })

        const cachedToken = await sharedSolanaRead<{ answers: Array<{ state: unknown; slot: number }> }>(
            `getParsedAccountInfo(token):${HOLDER_ATA}`,
            () => Promise.reject(new Error("no shared read cached")),
        )
        expect(cachedToken.answers).toEqual([
            { state: { mint: MINT, owner: BUYER, amount: "1" }, slot: 310 },
            { state: { mint: MINT, owner: BUYER, amount: "1" }, slot: 310 },
        ])

        const cachedMint = await sharedSolanaRead<{ answers: Array<{ state: unknown; slot: number }> }>(
            `getParsedAccountInfo(mint):${MINT}`,
            () => Promise.reject(new Error("no shared read cached")),
        )
        expect(cachedMint.answers).toEqual([
            { state: { supply: "1", decimals: 0 }, slot: 310 },
            { state: { supply: "1", decimals: 0 }, slot: 310 },
        ])
    })
})

describe("Proof view token-account agreement scoping", () => {
    function proofWithBrokenNonSignerKey(slot = 250, owner = BUYER) {
        const tx = proofTxObj({ slot, owner, tokenAccount: HOLDER_ATA })
        // Endpoint omits the non-signer token-account key from accountKeys.
        tx.transaction.message.accountKeys = [{ pubkey: key(owner), signer: true }]
        return tx
    }

    it("agrees with fork dormant even when one endpoint omits usable non-signer accountKeys", async () => {
        getSharedState.forkConfig = cloneDefaultForkConfig()
        loadForkConfigFromGenesis({
            forks: {
                nftValidatorGating: { activationHeight: 0 },
                seatHolderChallenge: { activationHeight: null },
            },
        })
        const withKey = proofTxObj({ slot: 250, owner: BUYER, tokenAccount: HOLDER_ATA })
        const withoutKey = proofWithBrokenNonSignerKey(250, BUYER)
        const oldProof = proofTxObj({ slot: 100, owner: OWNER })
        txStubs = {
            "a.example": { [PROOF_SIG]: withKey, [SEAT_PROOF_SIG]: oldProof },
            "b.example": { [PROOF_SIG]: withoutKey, [SEAT_PROOF_SIG]: oldProof },
        }

        // Standard stake with fork dormant succeeds.
        const fresh = await ValidatorsManagement.checkEntranceNft(
            { mint: MINT, owner: BUYER, proofTx: PROOF_SIG },
            VALIDATOR,
            STAKE_TS,
        )
        expect(fresh.valid).toBe(true)

        // Cross-owner rebind with fork dormant also succeeds via the base view + recorded-slot order check.
        resetSolanaProofCacheForTesting()
        resetSolanaConnectionsForTesting()
        gcrSpy.mockResolvedValue({
            address: SEATED,
            nft_mint: MINT,
            nft_owner: OWNER,
            nft_proof_tx: SEAT_PROOF_SIG,
        } as never)
        const dormantRebind = await ValidatorsManagement.checkEntranceNft(
            { mint: MINT, owner: BUYER, proofTx: PROOF_SIG },
            VALIDATOR,
            STAKE_TS,
        )
        expect(dormantRebind.valid).toBe(true)
        expect(txReads).toContain(SEAT_PROOF_SIG)
    })

    it("agrees on non-rebind and same-owner rebind under the active fork when one endpoint lacks non-signer accountKeys", async () => {
        const withKey = proofTxObj({ slot: 250, owner: BUYER, tokenAccount: HOLDER_ATA })
        const withoutKey = proofWithBrokenNonSignerKey(250, BUYER)
        const oldProof = proofTxObj({ slot: 100, owner: BUYER })
        txStubs = {
            "a.example": { [PROOF_SIG]: withKey, [SEAT_PROOF_SIG]: oldProof },
            "b.example": { [PROOF_SIG]: withoutKey, [SEAT_PROOF_SIG]: oldProof },
        }

        // Standard stake (no evicted seat), even with explicit seatHolderChallenge: true (releasedSeatRefusals path).
        const fresh = await ValidatorsManagement.checkEntranceNft(
            { mint: MINT, owner: BUYER, proofTx: PROOF_SIG },
            VALIDATOR,
            STAKE_TS,
            { fresh: true, seatHolderChallenge: true },
        )
        expect(fresh.valid).toBe(true)

        // Same-owner rebind under the active fork also keeps the base proof view.
        resetSolanaProofCacheForTesting()
        resetSolanaConnectionsForTesting()
        gcrSpy.mockResolvedValue({
            address: SEATED,
            nft_mint: MINT,
            nft_owner: BUYER,
            nft_proof_tx: SEAT_PROOF_SIG,
        } as never)
        const sameOwner = await ValidatorsManagement.checkEntranceNft(
            { mint: MINT, owner: BUYER, proofTx: PROOF_SIG },
            VALIDATOR,
            STAKE_TS,
            { fresh: true, seatHolderChallenge: true },
        )
        expect(sameOwner.valid).toBe(true)
        expect(txReads).toContain(SEAT_PROOF_SIG)
    })

    it("requires token-account agreement on a cross-owner rebind under the active fork", async () => {
        gcrSpy.mockResolvedValue({
            address: SEATED,
            nft_mint: MINT,
            nft_owner: OWNER,
            nft_proof_tx: SEAT_PROOF_SIG,
        } as never)
        const withKey = proofTxObj({ slot: 250, owner: BUYER, tokenAccount: HOLDER_ATA })
        const withoutKey = proofWithBrokenNonSignerKey(250, BUYER)
        const oldProof = proofTxObj({ slot: 100, owner: OWNER })
        txStubs = {
            "a.example": { [PROOF_SIG]: withKey, [SEAT_PROOF_SIG]: oldProof },
            "b.example": { [PROOF_SIG]: withoutKey, [SEAT_PROOF_SIG]: oldProof },
        }
        const state = { [HOLDER_ATA]: tokenAccountResp(MINT, BUYER, "1"), [MINT]: mintAccountResp("1", 0) }
        acctStubs = { "a.example": state, "b.example": state }

        // Disagreement on the proof's token account fails closed to unreachable on the cross-owner rebind path.
        const disagreed = await ValidatorsManagement.checkEntranceNft(
            { mint: MINT, owner: BUYER, proofTx: PROOF_SIG },
            VALIDATOR,
            STAKE_TS,
        )
        expect(disagreed.valid).toBe(false)
        expect(disagreed.unreachable).toBe(true)
        expect(txReads).not.toContain(SEAT_PROOF_SIG)

        // When both hosts agree on the token account, the later proof rebinds on the recorded-slot order.
        resetSolanaProofCacheForTesting()
        resetSolanaConnectionsForTesting()
        txStubs = {
            "a.example": { [PROOF_SIG]: withKey, [SEAT_PROOF_SIG]: oldProof },
            "b.example": { [PROOF_SIG]: withKey, [SEAT_PROOF_SIG]: oldProof },
        }
        const agreed = await ValidatorsManagement.checkEntranceNft(
            { mint: MINT, owner: BUYER, proofTx: PROOF_SIG },
            VALIDATOR,
            STAKE_TS,
        )
        expect(agreed.valid).toBe(true)
        expect(txReads).toContain(SEAT_PROOF_SIG)
    })

    it("keeps base proofCache entries separate from token-account-agreed entries", async () => {
        const withKey = proofTxObj({ slot: 250, owner: BUYER, tokenAccount: HOLDER_ATA })
        const withoutKey = proofWithBrokenNonSignerKey(250, BUYER)
        txStubs = {
            "a.example": { [PROOF_SIG]: withKey },
            "b.example": { [PROOF_SIG]: withoutKey },
        }
        const proof = { mint: MINT, owner: BUYER, proofTx: PROOF_SIG }

        // Base proof check succeeds and omits tokenAccount.
        const base = await verifyNftProof(proof, VALIDATOR, STAKE_TS)
        expect(base).toEqual({ status: "valid", slot: 250 })

        // Subsequent token-account-scoped check still requires agreement on the token account.
        const rebind = await verifyNftProof(proof, VALIDATOR, STAKE_TS, undefined, {
            fresh: true,
            seatHolderChallenge: true,
        })
        expect(rebind.status).toBe("unreachable")

        // Once both hosts agree on the token account, the scoped check succeeds and returns tokenAccount.
        resetSolanaConnectionsForTesting()
        txStubs = {
            "a.example": { [PROOF_SIG]: withKey },
            "b.example": { [PROOF_SIG]: withKey },
        }
        const agreed = await verifyNftProof(proof, VALIDATOR, STAKE_TS, undefined, {
            fresh: true,
            seatHolderChallenge: true,
        })
        expect(agreed).toEqual({ status: "valid", slot: 250, tokenAccount: HOLDER_ATA })
    })
})

describe("account-state response size cap", () => {
    const CHUNK_BYTES = 16 * 1024
    const ONE_MIB = 1024 * 1024

    function rpcJsonResponse(id: number, result: unknown): Response {
        return new Response(JSON.stringify({ jsonrpc: "2.0", id, result }), {
            status: 200,
            headers: { "content-type": "application/json" },
        })
    }

    function parsedRpcTokenResult(mint: string, owner: string, amount: string, slot = 310) {
        return {
            context: { slot },
            value: {
                executable: false,
                lamports: 2_039_280,
                owner: TOKEN_PROGRAM.toBase58(),
                rentEpoch: 0,
                data: {
                    program: "spl-token",
                    space: 165,
                    parsed: { type: "account", info: { mint, owner, tokenAmount: { amount, decimals: 0 } } },
                },
            },
        }
    }

    function parsedRpcMintResult(supply: string, decimals = 0, slot = 310) {
        return {
            context: { slot },
            value: {
                executable: false,
                lamports: 1_461_600,
                owner: TOKEN_PROGRAM.toBase58(),
                rentEpoch: 0,
                data: {
                    program: "spl-token",
                    space: 82,
                    parsed: { type: "mint", info: { supply, decimals, isInitialized: true } },
                },
            },
        }
    }

    function oversizedNonSplResponse(
        id: number,
        totalBytes: number,
        withContentLength: boolean,
        tracker: { bytesRead: number; cancelled: boolean },
        signal: AbortSignal,
    ): Response {
        const prefix = Buffer.from(
            `{"jsonrpc":"2.0","id":${id},"result":{"context":{"slot":310},"value":{"executable":false,"lamports":1,"owner":"11111111111111111111111111111111","rentEpoch":0,"data":["`,
        )
        const suffix = Buffer.from("\",\"base64\"]}}}", "utf8")
        const payloadBytes = Math.max(0, totalBytes - prefix.byteLength - suffix.byteLength)
        const full = Buffer.concat([prefix, Buffer.alloc(payloadBytes, 0x41), suffix])
        let offset = 0
        signal.addEventListener("abort", () => {
            tracker.cancelled = true
        }, { once: true })
        const stream = new ReadableStream<Uint8Array>({
            async pull(controller) {
                await new Promise(resolve => setTimeout(resolve, withContentLength ? 15 : 2))
                if (signal.aborted) {
                    tracker.cancelled = true
                    controller.close()
                    return
                }
                if (offset >= full.byteLength) {
                    controller.close()
                    return
                }
                const slice = full.subarray(offset, Math.min(offset + CHUNK_BYTES, full.byteLength))
                offset += slice.byteLength
                tracker.bytesRead += slice.byteLength
                controller.enqueue(slice)
            },
            cancel() {
                tracker.cancelled = true
            },
        })
        const headers: Record<string, string> = { "content-type": "application/json" }
        if (withContentLength) headers["content-length"] = String(full.byteLength)
        return new Response(stream, { status: 200, headers })
    }

    async function withLocalRpcServers(
        endpoints: Array<{
            host: "127.0.0.1" | "localhost"
            handler: (req: { id: number; params: [string, unknown] }, signal: AbortSignal) => Response
        }>,
        run: () => Promise<void>,
    ): Promise<void> {
        acctSpy.mockRestore()
        const servers = endpoints.map(ep =>
            Bun.serve({
                hostname: "127.0.0.1",
                port: 0,
                async fetch(req) {
                    const parsed = (await req.json()) as { id: number; params: [string, unknown] }
                    return ep.handler(parsed, req.signal)
                },
            }),
        )
        process.env.VALIDATOR_SOLANA_RPCS = servers.map((s, i) => `http://${endpoints[i].host}:${s.port}`).join(",")
        Config.resetInstance()
        resetSolanaConnectionsForTesting()
        try {
            await run()
        } finally {
            for (const s of servers) s.stop(true)
            acctSpy = spyOn(Connection.prototype, "getParsedAccountInfo").mockImplementation(async function (
                this: Connection,
                pubkey: PublicKey,
            ) {
                const host = new URL(this.rpcEndpoint).host
                const addr = pubkey.toBase58()
                const known = acctStubs[host] ?? {}
                const value = addr in known ? known[addr] : MISSING
                if (value instanceof Error) throw value
                return value as never
            } as never)
        }
    }

    it("refuses a 1 MiB streamed non-SPL account without reading the full body", async () => {
        const trackers = [
            { bytesRead: 0, cancelled: false },
            { bytesRead: 0, cancelled: false },
        ]
        await withLocalRpcServers(
            [
                {
                    host: "localhost",
                    handler: (req, signal) =>
                        req.params[0] === MINT
                            ? rpcJsonResponse(req.id, parsedRpcMintResult("1", 0))
                            : oversizedNonSplResponse(req.id, ONE_MIB, false, trackers[0], signal),
                },
                {
                    host: "127.0.0.1",
                    handler: (req, signal) =>
                        req.params[0] === MINT
                            ? rpcJsonResponse(req.id, parsedRpcMintResult("1", 0))
                            : oversizedNonSplResponse(req.id, ONE_MIB, false, trackers[1], signal),
                },
            ],
            async () => {
                const res = await verifyChallengeEvidence(JUNK_ADDR, recorded, ACTIVE_OPTS)
                expect(res.status).toBe("unreachable")
                if (res.status === "unreachable") expect(res.reason).toContain(`${SOLANA_ACCOUNT_MAX_BYTES} bytes`)
                for (const tracker of trackers) {
                    expect(tracker.bytesRead).toBeGreaterThan(0)
                    expect(tracker.bytesRead).toBeLessThan(ONE_MIB)
                }
            },
        )
    })

    it("aborts a 1 MiB non-SPL account when Content-Length exceeds the cap", async () => {
        const makeBigBuffer = (id: number) => {
            const prefix = Buffer.from(
                `{"jsonrpc":"2.0","id":${id},"result":{"context":{"slot":310},"value":{"executable":false,"lamports":1,"owner":"11111111111111111111111111111111","rentEpoch":0,"data":["`,
            )
            const suffix = Buffer.from("\",\"base64\"]}}}", "utf8")
            return Buffer.concat([prefix, Buffer.alloc(ONE_MIB - prefix.byteLength - suffix.byteLength, 0x41), suffix])
        }
        const bigResponse = (id: number) => {
            const body = makeBigBuffer(id)
            return new Response(body, {
                status: 200,
                headers: { "content-type": "application/json", "content-length": String(body.byteLength) },
            })
        }
        await withLocalRpcServers(
            [
                {
                    host: "localhost",
                    handler: req =>
                        req.params[0] === MINT
                            ? rpcJsonResponse(req.id, parsedRpcMintResult("1", 0))
                            : bigResponse(req.id),
                },
                {
                    host: "127.0.0.1",
                    handler: req =>
                        req.params[0] === MINT
                            ? rpcJsonResponse(req.id, parsedRpcMintResult("1", 0))
                            : bigResponse(req.id),
                },
            ],
            async () => {
                const res = await verifyChallengeEvidence(JUNK_ADDR, recorded, ACTIVE_OPTS)
                expect(res.status).toBe("unreachable")
                if (res.status === "unreachable") expect(res.reason).toContain(`${SOLANA_ACCOUNT_MAX_BYTES} bytes`)
            },
        )
    })

    it("still judges a valid SPL token account over the capped fetch, and treats one cut-off endpoint as a failure", async () => {
        const validHandler = (slot: number) => (req: { id: number; params: [string, unknown] }) =>
            req.params[0] === MINT
                ? rpcJsonResponse(req.id, parsedRpcMintResult("1", 0, slot))
                : rpcJsonResponse(req.id, parsedRpcTokenResult(MINT, BUYER, "1", slot))

        await withLocalRpcServers(
            [
                { host: "localhost", handler: validHandler(310) },
                { host: "127.0.0.1", handler: validHandler(310) },
            ],
            async () => {
                const res = await verifyChallengeEvidence(HOLDER_ATA, recorded, ACTIVE_OPTS)
                expect(res).toEqual({ status: "valid", slot: 310 })
            },
        )

        // When one of three endpoints cuts off above the cap, the remaining two agreeing hosts still decide the challenge.
        resetSolanaProofCacheForTesting()
        const cTracker = { bytesRead: 0, cancelled: false }
        await withLocalRpcServers(
            [
                { host: "localhost", handler: validHandler(315) },
                { host: "127.0.0.1", handler: validHandler(315) },
                {
                    host: "127.0.0.1",
                    handler: (req, signal) =>
                        req.params[0] === MINT
                            ? rpcJsonResponse(req.id, parsedRpcMintResult("1", 0, 315))
                            : oversizedNonSplResponse(req.id, ONE_MIB, false, cTracker, signal),
                },
            ],
            async () => {
                const res = await verifyChallengeEvidence(HOLDER_ATA, recorded, ACTIVE_OPTS)
                expect(res).toEqual({ status: "valid", slot: 315 })
                expect(cTracker.bytesRead).toBeLessThan(ONE_MIB)
            },
        )

        // When one of two hosts cuts off, only one host answered, so agreement stays unreachable.
        resetSolanaProofCacheForTesting()
        const bTracker = { bytesRead: 0, cancelled: false }
        await withLocalRpcServers(
            [
                { host: "localhost", handler: validHandler(320) },
                {
                    host: "127.0.0.1",
                    handler: (req, signal) =>
                        req.params[0] === MINT
                            ? rpcJsonResponse(req.id, parsedRpcMintResult("1", 0, 320))
                            : oversizedNonSplResponse(req.id, ONE_MIB, false, bTracker, signal),
                },
            ],
            async () => {
                const res = await verifyChallengeEvidence(HOLDER_ATA, recorded, ACTIVE_OPTS)
                expect(res.status).toBe("unreachable")
                if (res.status === "unreachable") expect(res.reason).toContain("returned from 1 host name(s) of 2 endpoints")
                expect(bTracker.bytesRead).toBeLessThan(ONE_MIB)
            },
        )
    })

    it("verifyHolderMint returns valid against two local endpoints and refuses a 1 MiB answer as that endpoint failing", async () => {
        await withLocalRpcServers(
            [
                { host: "localhost", handler: req => rpcJsonResponse(req.id, parsedRpcMintResult("1", 0, 310)) },
                { host: "127.0.0.1", handler: req => rpcJsonResponse(req.id, parsedRpcMintResult("1", 0, 310)) },
            ],
            async () => {
                const res = await verifyHolderMint(MINT, ACTIVE_OPTS)
                expect(res).toEqual({ status: "valid", slot: 310 })
            },
        )

        resetSolanaProofCacheForTesting()
        const overTracker = { bytesRead: 0, cancelled: false }
        await withLocalRpcServers(
            [
                { host: "localhost", handler: req => rpcJsonResponse(req.id, parsedRpcMintResult("1", 0, 315)) },
                {
                    host: "127.0.0.1",
                    handler: (req, signal) => oversizedNonSplResponse(req.id, ONE_MIB, false, overTracker, signal),
                },
            ],
            async () => {
                const res = await verifyHolderMint(MINT, ACTIVE_OPTS)
                expect(res.status).toBe("unreachable")
                if (res.status === "unreachable") {
                    expect(res.reason).toContain("returned from 1 host name(s) of 2 endpoints")
                }
                expect(overTracker.bytesRead).toBeLessThan(ONE_MIB)
            },
        )

        // When both endpoints send 1 MiB, both fail with the size-cap error.
        resetSolanaProofCacheForTesting()
        const t1 = { bytesRead: 0, cancelled: false }
        const t2 = { bytesRead: 0, cancelled: false }
        await withLocalRpcServers(
            [
                {
                    host: "localhost",
                    handler: (req, signal) => oversizedNonSplResponse(req.id, ONE_MIB, false, t1, signal),
                },
                {
                    host: "127.0.0.1",
                    handler: (req, signal) => oversizedNonSplResponse(req.id, ONE_MIB, false, t2, signal),
                },
            ],
            async () => {
                const res = await verifyHolderMint(MINT, ACTIVE_OPTS)
                expect(res.status).toBe("unreachable")
                if (res.status === "unreachable") {
                    expect(res.reason).toContain(`${SOLANA_ACCOUNT_MAX_BYTES} bytes`)
                }
                expect(t1.bytesRead).toBeLessThan(ONE_MIB)
                expect(t2.bytesRead).toBeLessThan(ONE_MIB)
            },
        )
    })
})

describe("evidence the seat watch files", () => {
    let largestSpy: ReturnType<typeof spyOn>
    let largest: Record<string, Array<{ address: string; amount: string }> | Error> = {}

    beforeAll(() => {
        largestSpy = spyOn(Connection.prototype, "getTokenLargestAccounts").mockImplementation(async function (
            this: Connection,
        ) {
            const answer = largest[new URL(this.rpcEndpoint).host] ?? []
            if (answer instanceof Error) throw answer
            return {
                context: { slot: 310 },
                value: answer.map(a => ({ address: new PublicKey(a.address), amount: a.amount, decimals: 0, uiAmount: Number(a.amount) })),
            } as never
        } as never)
    })
    afterAll(() => largestSpy.mockRestore())
    beforeEach(() => {
        largest = {}
    })

    it("names the account holding a sold NFT, and the challenge it files is judged valid", async () => {
        const state = {
            [HOLDER_ATA]: tokenAccountResp(MINT, BUYER, "1", 310),
            [MINT]: mintAccountResp("1", 0, 310),
        }
        acctStubs = { "a.example": state, "b.example": state }
        largest = {
            "a.example": [{ address: HOLDER_ATA, amount: "1" }, { address: JUNK_ADDR, amount: "0" }],
            "b.example": [{ address: HOLDER_ATA, amount: "1" }],
        }
        const evidence = await findChallengeEvidence(MINT)
        expect(evidence).toBe(HOLDER_ATA)
        expect(await verifyChallengeEvidence(evidence as string, recorded, ACTIVE_OPTS)).toEqual({ status: "valid", slot: 310 })
    })

    it("names the mint of a burned NFT", async () => {
        const state = { [MINT]: mintAccountResp("0", 0, 310) }
        acctStubs = { "a.example": state, "b.example": state }
        expect(await findChallengeEvidence(MINT)).toBe(MINT)
    })

    it("takes the holder most hosts name, and none when no host names one", async () => {
        configureHosts(["a.example", "b.example", "c.example"])
        const state = { [MINT]: mintAccountResp("1", 0, 310) }
        acctStubs = { "a.example": state, "b.example": state, "c.example": state }
        largest = {
            "a.example": [{ address: JUNK_ADDR, amount: "1" }],
            "b.example": [{ address: HOLDER_ATA, amount: "1" }],
            "c.example": [{ address: HOLDER_ATA, amount: "1" }],
        }
        expect(await findChallengeEvidence(MINT)).toBe(HOLDER_ATA)
        largest = { "a.example": new Error("down"), "b.example": [{ address: HOLDER_ATA, amount: "0" }] }
        expect(await findChallengeEvidence(MINT)).toBeNull()
    })
})
