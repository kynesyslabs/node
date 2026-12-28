/**
 * Fork boundary and dormant-mode checks for `seatHolderChallenge`:
 * - Dormant by default (`activationHeight: null`); mainnet template sets 0.
 * - With the fork dormant, 32-byte, burn and D2 paths behave as the base.
 * - Activation at H binds from the block applied on tip H (block H + 1):
 *   admission, gossip, merge and own re-judge gate on the live tip;
 *   released-list judgement and apply use `blockNumber - 1`.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it, spyOn } from "bun:test"
import { readFileSync } from "node:fs"
import { Connection, PublicKey } from "@solana/web3.js"

import { Config } from "src/config"
import { setNftAllowlistForTesting } from "@/features/staking/nftAllowlist"
import { resetSeatAdmissionForTesting } from "@/features/staking/seatAdmission"
import { resetSolanaProofCacheForTesting } from "@/features/staking/solanaProof"
import { resetSolanaConnectionsForTesting } from "@/features/staking/solanaRpc"
import {
    DEFAULT_FORK_CONFIG,
    cloneDefaultForkConfig,
    isForkActive,
    loadForkConfigFromGenesis,
} from "@/forks"
import {
    seatHolderChallengeActive,
    seatHolderChallengeAtTip,
} from "@/forks/seatHolderChallengeGate"
import Chain from "@/libs/blockchain/chain"
import GCR from "@/libs/blockchain/gcr/gcr"
import GCRValidatorStakeRoutines from "@/libs/blockchain/gcr/gcr_routines/GCRValidatorStakeRoutines"
import Mempool from "@/libs/blockchain/mempool"
import ValidatorsManagement from "@/libs/blockchain/routines/validatorsManagement"
import { verifyEditsAtApply } from "@/libs/blockchain/validation/editBinding"
import { generateGcrEdits } from "@/libs/blockchain/validation/generateGcrEdits"
import { getSharedState } from "@/utilities/sharedState"

const MINT = "7M7TxyCHoX3jmUNh68QxWWnUSbxJwEUTJoN5dHxTctGH"
const OWNER = "2edqWDWbFkTjkcTb4zzj3PwQBHJeXbFuiAynm4bj46yP"
const BUYER = "35MxXW1w6WodorZqZxoZVpXaukNo2n6q2T8zwgamPL3e"
const HOLDER_ATA = "HN7cABqLq46Es1jh92dQQisAq662SmxELLLsHHe4YWrH"
const PROOF_SIG = "5VERv8NMvzbJMEkV8xnrLkEaWRtSz9CosKDYjCJjBRnbJLgp8uirBgmQpjKhoR4tjF3ZpRzrFmBV6UjKdiSZkQUW"
const SEAT_PROOF_SIG = "3Yp6ZcVdAnwYtPNkGjYQvVYQqmfrRqZd8hDdvQAj8cCkXUfp8V7aWHcvSBUd1mDgCe4R5mwVxNnkKoaVd3fGsT1u"
const VALIDATOR = "0x" + "a".repeat(64)
const SEATED = "0x" + "c".repeat(64)
const CHALLENGER = "0x" + "d".repeat(64)
const STAKE_TS = 1_700_000_600_000
const MEMO_PROGRAM = "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr"
const TOKEN_PROGRAM = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA")
const key = (s: string) => ({ toBase58: () => s })

function tokenAccountResp(mint: string, owner: string, amount: string) {
    return {
        context: { slot: 300 },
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

function mintAccountResp(supply: string, decimals = 0) {
    return {
        context: { slot: 300 },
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

function proofTxObj(owner: string, tokenAccount: string) {
    const bal = { mint: MINT, owner, accountIndex: 1, uiTokenAmount: { amount: "1" } }
    return {
        slot: 250,
        blockTime: 1_700_000_000,
        meta: { err: null, preTokenBalances: [bal], postTokenBalances: [bal] },
        transaction: {
            message: {
                accountKeys: [
                    { pubkey: key(owner), signer: true },
                    { pubkey: key(tokenAccount), signer: false },
                ],
                instructions: [{ programId: key(MEMO_PROGRAM), parsed: `demos-validator:${VALIDATOR}` }],
            },
        },
    }
}

function challengeTx(hash: string, evidenceTx: string) {
    return {
        hash,
        status: "pending",
        content: {
            type: "validatorChallenge",
            from: CHALLENGER,
            from_ed25519_address: CHALLENGER,
            to: CHALLENGER,
            amount: 0,
            nonce: 1,
            timestamp: STAKE_TS,
            transaction_fee: { network_fee: 0, rpc_fee: 0, additional_fee: 0 },
            gcr_edits: [
                {
                    type: "validatorStake",
                    isRollback: false,
                    account: SEATED,
                    operation: "evict",
                    amount: "0",
                    evidenceTx,
                    proofTx: SEAT_PROOF_SIG,
                    txhash: hash,
                },
                {
                    type: "nonce",
                    operation: "add",
                    account: CHALLENGER,
                    amount: 1,
                    isRollback: false,
                    txhash: hash,
                },
            ],
            data: [
                "validatorChallenge",
                { validator: SEATED, evidenceTx, proofTx: SEAT_PROOF_SIG },
            ],
        },
    } as any
}

const OWNER_HOLDING_ATA = "So11111111111111111111111111111111111111112"
const LARGEST_OWNER = {
    context: { slot: 300 },
    value: [{ address: new PublicKey(OWNER_HOLDING_ATA), amount: "1", decimals: 0, uiAmount: 1 }],
}

const txReads: string[] = []
let acctData: Record<string, unknown> = {}
let txData: Record<string, unknown> = {}
let currentTip = 99
let txSpy: ReturnType<typeof spyOn>
let acctSpy: ReturnType<typeof spyOn>
let ownerSpy: ReturnType<typeof spyOn>
let associatedSpy: ReturnType<typeof spyOn>
let byOwnerSpy: ReturnType<typeof spyOn>
let tipSpy: ReturnType<typeof spyOn>
let statusSpy: ReturnType<typeof spyOn>
let byMintSpy: ReturnType<typeof spyOn>
let activeSpy: ReturnType<typeof spyOn>

const ENV_KEYS = ["VALIDATOR_SOLANA_RPCS", "SOLANA_RPC", "HELIUS_API_KEY"] as const
const savedEnv = Object.fromEntries(ENV_KEYS.map(name => [name, process.env[name]]))

const seatedRow = () => ({
    address: SEATED,
    status: "2",
    valid_at: 0,
    staked_amount: "0",
    bonded_amount: "0",
    nft_mint: MINT,
    nft_owner: OWNER,
    nft_proof_tx: SEAT_PROOF_SIG,
    unstake_requested_at: null,
    unstake_available_at: null,
})

beforeAll(() => {
    process.env.SOLANA_RPC = ""
    process.env.HELIUS_API_KEY = ""
    process.env.VALIDATOR_SOLANA_RPCS = "https://a.example,https://b.example"
    Config.resetInstance()
    setNftAllowlistForTesting([MINT])
    if (!getSharedState.hasShardSize) getSharedState.setShardSizeFromGenesis(10)

    txSpy = spyOn(Connection.prototype, "getParsedTransaction").mockImplementation(async function (
        this: Connection,
        signature: string,
    ) {
        txReads.push(signature)
        return (signature in txData ? txData[signature] : null) as never
    } as never)
    acctSpy = spyOn(Connection.prototype, "getParsedAccountInfo").mockImplementation(async function (
        this: Connection,
        pubkey: PublicKey,
    ) {
        const addr = pubkey.toBase58()
        if (!(addr in acctData) && addr === OWNER_HOLDING_ATA) {
            return tokenAccountResp(MINT, BUYER, "1") as never
        }
        return (addr in acctData ? acctData[addr] : { context: { slot: 300 }, value: null }) as never
    } as never)
    // No associated account and no owner index here: these cases drive the
    // largest-accounts read, the last one an endpoint is asked
    associatedSpy = spyOn(Connection.prototype, "getMultipleParsedAccounts").mockImplementation(
        (async () => ({ context: { slot: 7 }, value: [null, null] })) as never,
    )
    byOwnerSpy = spyOn(Connection.prototype, "getParsedTokenAccountsByOwner").mockImplementation(
        (async () => { throw new Error("not served") }) as never,
    )
    ownerSpy = spyOn(Connection.prototype, "getTokenLargestAccounts").mockResolvedValue(
        LARGEST_OWNER as never,
    )
    tipSpy = spyOn(Chain, "getLastBlockNumber").mockImplementation(async () => currentTip)
    statusSpy = spyOn(GCR, "getGCRValidatorStatus").mockImplementation(async () => seatedRow() as never)
    byMintSpy = spyOn(GCR, "getGCRValidatorByMint").mockImplementation(async () => seatedRow() as never)
    activeSpy = spyOn(GCR, "getGCRValidatorsAtBlock").mockResolvedValue(
        Array.from({ length: 12 }, (_, i) => ({ address: `0x${i.toString(16).padStart(64, "0")}`, status: "2" })) as never,
    )
})

afterAll(() => {
    txSpy.mockRestore()
    acctSpy.mockRestore()
    ownerSpy.mockRestore()
    associatedSpy.mockRestore()
    byOwnerSpy.mockRestore()
    tipSpy.mockRestore()
    statusSpy.mockRestore()
    byMintSpy.mockRestore()
    activeSpy.mockRestore()
    for (const name of ENV_KEYS) {
        if (savedEnv[name] === undefined) delete process.env[name]
        else process.env[name] = savedEnv[name]
    }
    Config.resetInstance()
    getSharedState.forkConfig = cloneDefaultForkConfig()
})

beforeEach(() => {
    txReads.length = 0
    txData = {}
    acctData = {
        [HOLDER_ATA]: tokenAccountResp(MINT, BUYER, "1"),
        [MINT]: mintAccountResp("1", 0),
    }
    currentTip = 99
    getSharedState.lastBlockNumber = 99
    resetSolanaProofCacheForTesting()
    resetSolanaConnectionsForTesting()
    resetSeatAdmissionForTesting()
    getSharedState.forkConfig = cloneDefaultForkConfig()
})

describe("seatHolderChallenge fork config", () => {
    it("is dormant by default and activates at a pinned height alongside nftValidatorGating", () => {
        expect(DEFAULT_FORK_CONFIG.seatHolderChallenge.activationHeight).toBeNull()
        expect(isForkActive("seatHolderChallenge", 1_000_000)).toBe(false)
        expect(seatHolderChallengeActive(1_000_000)).toBe(false)

        loadForkConfigFromGenesis({
            forks: {
                nftValidatorGating: { activationHeight: 0 },
                seatHolderChallenge: { activationHeight: 100 },
            },
        })
        expect(seatHolderChallengeActive(99)).toBe(false)
        expect(seatHolderChallengeActive(100)).toBe(true)
        getSharedState.lastBlockNumber = 99
        expect(seatHolderChallengeAtTip()).toBe(false)
        getSharedState.lastBlockNumber = 100
        expect(seatHolderChallengeAtTip()).toBe(true)
    })

    it("sets activationHeight 0 in the mainnet template and null in devnet genesis", () => {
        const mainnet = JSON.parse(readFileSync("docs/mainnet/genesis.template.json", "utf8"))
        const devnet = JSON.parse(readFileSync("testing/devnet/genesis.devnet.json", "utf8"))
        expect(mainnet.forks.seatHolderChallenge).toEqual({ activationHeight: 0 })
        expect(devnet.forks.seatHolderChallenge).toEqual({ activationHeight: null })
    })
})

describe("seatHolderChallenge dormant and activation-height gates", () => {
    it("with the fork dormant, 32-byte, burn and D2 paths behave as the base", async () => {
        loadForkConfigFromGenesis({
            forks: {
                nftValidatorGating: { activationHeight: 0 },
                seatHolderChallenge: { activationHeight: null },
            },
        })
        currentTip = 100
        getSharedState.lastBlockNumber = 100

        // 32-byte challenge falls through to getParsedTransaction -> unreachable
        const d1 = await ValidatorsManagement.manageValidatorChallengeTx(challengeTx("0x11", HOLDER_ATA))
        expect(d1.valid).toBe(false)
        expect(d1.unreachable).toBe(true)
        expect(txReads).toContain(HOLDER_ATA)

        // Burn challenge also falls through to getParsedTransaction -> unreachable
        txReads.length = 0
        acctData[MINT] = mintAccountResp("0", 0)
        const burn = await ValidatorsManagement.manageValidatorChallengeTx(challengeTx("0x12", MINT))
        expect(burn.valid).toBe(false)
        expect(burn.unreachable).toBe(true)
        expect(txReads).toContain(MINT)

        // D2 cross-owner rebind reads the evicted seat's recorded proof
        txReads.length = 0
        resetSolanaProofCacheForTesting()
        resetSolanaConnectionsForTesting()
        acctData[MINT] = mintAccountResp("1", 0)
        txData[PROOF_SIG] = proofTxObj(BUYER, HOLDER_ATA)
        const rebind = await ValidatorsManagement.checkEntranceNft(
            { mint: MINT, owner: BUYER, proofTx: PROOF_SIG },
            VALIDATOR,
            STAKE_TS,
        )
        expect(rebind.valid).toBe(false)
        expect(rebind.unreachable).toBe(true)
        expect(txReads).toContain(SEAT_PROOF_SIG)
    })

    it("admission and gossip gate on live tip H, not H - 1", async () => {
        // The seat rests on a proof older than the holder state the hosts return
        txData[SEAT_PROOF_SIG] = proofTxObj(OWNER, HOLDER_ATA)
        loadForkConfigFromGenesis({
            forks: {
                nftValidatorGating: { activationHeight: 0 },
                seatHolderChallenge: { activationHeight: 100 },
            },
        })
        const tx = challengeTx("0x21", HOLDER_ATA)

        // Tip H - 1 (99): refused
        currentTip = 99
        getSharedState.lastBlockNumber = 99
        const beforeAdm = await ValidatorsManagement.manageValidatorChallengeTx(tx)
        expect(beforeAdm.valid).toBe(false)
        const beforeGossip = await Mempool.gossipSeatRefusal(tx)
        expect(beforeGossip).not.toBeNull()

        // Tip H (100): accepted
        resetSolanaProofCacheForTesting()
        resetSolanaConnectionsForTesting()
        resetSeatAdmissionForTesting()
        currentTip = 100
        getSharedState.lastBlockNumber = 100
        const atAdm = await ValidatorsManagement.manageValidatorChallengeTx(tx)
        expect(atAdm.valid).toBe(true)
        const atGossip = await Mempool.gossipSeatRefusal(tx)
        expect(atGossip).toBeNull()
    })

    it("released-list judgement gates on blockNumber - 1", async () => {
        // The seat rests on a proof older than the holder state the hosts return
        txData[SEAT_PROOF_SIG] = proofTxObj(OWNER, HOLDER_ATA)
        loadForkConfigFromGenesis({
            forks: {
                nftValidatorGating: { activationHeight: 0 },
                seatHolderChallenge: { activationHeight: 100 },
            },
        })
        // Live tip set to 100, yet block 100 applies on tip 99 (blockNumber - 1 = 99 < 100).
        currentTip = 100
        getSharedState.lastBlockNumber = 100
        const tx = challengeTx("0x31", HOLDER_ATA)

        const atBlockH = await Mempool.releasedSeatRefusals([tx], 100)
        expect(atBlockH.has(tx.hash)).toBe(true)

        // Block 101 applies on tip 100 (blockNumber - 1 = 100 >= 100).
        resetSolanaProofCacheForTesting()
        resetSolanaConnectionsForTesting()
        resetSeatAdmissionForTesting()
        const atBlockHPlus1 = await Mempool.releasedSeatRefusals([tx], 101)
        expect(atBlockHPlus1.size).toBe(0)
    })

    it("apply and edit verification read no Solana and accept 32-byte and burn challenges using blockNumber - 1", async () => {
        loadForkConfigFromGenesis({
            forks: {
                nftValidatorGating: { activationHeight: 0 },
                seatHolderChallenge: { activationHeight: 100 },
            },
        })
        for (const evidence of [HOLDER_ATA, MINT]) {
            txReads.length = 0
            const tx = challengeTx(`0x4${evidence === MINT ? "2" : "1"}`, evidence)
            const edits = await generateGcrEdits(tx, true)
            tx.content.gcr_edits = edits
            expect(edits[0]).toMatchObject({
                type: "validatorStake",
                operation: "evict",
                account: SEATED,
                evidenceTx: evidence,
                proofTx: SEAT_PROOF_SIG,
            })
            const bound = await verifyEditsAtApply(tx, { postFork: true, nftGating: true })
            expect(bound.ok).toBe(true)

            const row = seatedRow()
            const saved: unknown[] = []
            const fakeRepo = {
                findOneBy: async () => row,
                find: async () => Array.from({ length: 12 }, (_, i) => ({ address: `0x${i}`, status: "2" })),
                findBy: async () => Array.from({ length: 12 }, (_, i) => ({ address: `0x${i}`, status: "2" })),
                save: async (r: unknown) => {
                    saved.push(r)
                    return r
                },
            } as any
            const applied = await GCRValidatorStakeRoutines.apply(
                edits[0] as any,
                fakeRepo,
                100, // blockNumber - 1 for block 101
                { account: null },
            )
            expect(applied.success).toBe(true)
            expect(row.status).toBe("0")
            expect(txReads).toEqual([])
        }
    })
})
