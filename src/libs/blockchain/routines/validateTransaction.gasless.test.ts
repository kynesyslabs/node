/**
 * The fee gate at confirm time once gasFeeSeparation is active. Under
 * nftValidatorGating a validator seat transaction is confirmed for an account
 * that cannot pay the fee; before it, and for every other type, the fee is
 * charged as before. The balance is 1 OS: enough for the transfer, not the fee.
 */

import { afterEach, beforeEach, describe, expect, it, mock, setSystemTime, spyOn } from "bun:test"
import { Connection } from "@solana/web3.js"

mock.module("src/utilities/logger", () => ({
    __esModule: true,
    default: {
        debug: () => {},
        info: () => {},
        warning: () => {},
        warn: () => {},
        error: () => {},
        only: () => {},
        custom: () => {},
    },
}))
mock.module("src/libs/blockchain/chain", () => ({
    __esModule: true,
    default: { getLastBlockNumber: async () => 100 },
}))
let validatorStatus: unknown = null
mock.module("src/libs/blockchain/gcr/gcr", () => ({
    __esModule: true,
    default: {
        getAccountNonce: async () => 0,
        getAccountBalance: async () => 1n,
        getGCRValidatorStatus: async () => validatorStatus,
        getGCRValidatorByMint: async () => null,
        getGCRValidatorsAtBlock: async () => Array.from({ length: 10 }, (_, i) => ({ address: `0x${i}`, status: VALIDATOR_STATUS_ACTIVE })),
    },
}))
mock.module("src/libs/blockchain/validation/txAdmission", () => ({
    checkTxAdmissible: async () => ({ ok: true }),
}))
mock.module("src/libs/blockchain/validation/validityData", () => ({
    signValidityData: async (v: unknown) => v,
}))

import { DemosTransactions } from "@kynesyslabs/demosdk/websdk"
import type { Transaction } from "@kynesyslabs/demosdk/types"
import type { ForkConfigByName } from "@/forks/forkConfig"
import { getSharedState } from "@/utilities/sharedState"
import { PEER, SENDER, chainIs, demos, handMade, onTheWire } from "src/libs/blockchain/validation/editBinding.fixtures"

const { confirmTransaction } = await import("./validateTransaction")
const {
    resetSeatAdmissionForTesting,
    seatIntakeRefusal,
    SEAT_INTAKE_BURST,
    SEAT_INTAKE_BUSY,
    SEAT_INTAKE_REFILL_MS,
    SEAT_TX_RATE_LIMIT,
} = await import("src/features/staking/seatAdmission")
const { setNftAllowlistForTesting } = await import("src/features/staking/nftAllowlist")
const { resetSolanaProofCacheForTesting } = await import("src/features/staking/solanaProof")
const {
    askEverySolana,
    SOLANA_INTAKE_CONCURRENT_READS,
    SOLANA_INTAKE_QUEUED_READS,
    resetSolanaConnectionsForTesting,
} = await import("src/features/staking/solanaRpc")
const { VALIDATOR_STATUS_ACTIVE } = await import("src/features/staking/constants")

const MINT = "7M7TxyCHoX3jmUNh68QxWWnUSbxJwEUTJoN5dHxTctGH"
const OWNER = "2edqWDWbFkTjkcTb4zzj3PwQBHJeXbFuiAynm4bj46yP"
const PROOF_TX = "5VERv8NMvzbJMEkV8xnrLkEaWRtSz9CosKDYjCJjBRnbJLgp8uirBgmQpjKhoR4tjF3ZpRzrFmBV6UjKdiSZkQUW"
const PROOF_TX2 = "3Yp6ZcVdAnwYtPNkGjYQvVYQqmfrRqZd8hDdvQAj8cCkXUfp8V7aWHcvSBUd1mDgCe4R5mwVxNnkKoaVd3fGsT1u"

const FEE_ERROR = "[FEE ERROR]"
let savedForks: ForkConfigByName

const confirm = async (tx: Transaction) =>
    (await confirmTransaction(tx as never, SENDER)).data.message

beforeEach(() => {
    validatorStatus = null
    resetSeatAdmissionForTesting()
    resetSolanaProofCacheForTesting()
    resetSolanaConnectionsForTesting()
    savedForks = getSharedState.forkConfig
    chainIs(true, 0)
    getSharedState.forkConfig.gasFeeSeparation.activationHeight = 0
    getSharedState.forkConfig.gasFeeSeparation.treasuryAddress = "0x" + "ab".repeat(32)
})

afterEach(() => {
    getSharedState.forkConfig = savedForks
})

describe("the fee gate for an account that cannot pay the fee", () => {
    // The released SDK builds only bonded stakes, so the seat stake (amount 0)
    // is put together by hand.
    const bondedStake = async () =>
        onTheWire(await DemosTransactions.stake("1000", "https://node.example", demos))
    const seatStake = async () =>
        onTheWire(await handMade("validatorStake", { amount: "0", connectionUrl: "https://node.example" }))

    it("refuses a native transfer", async () => {
        const tx = onTheWire(await DemosTransactions.pay(PEER, 1n, demos))
        expect(await confirm(tx)).toContain(FEE_ERROR)
    })

    it("charges an identity transaction", async () => {
        const identity = await handMade("identity", {
            context: "zk",
            method: "zk_commitmentadd",
            payload: [{ commitment: "c1", provider: "github" }],
        })
        expect(await confirm(onTheWire(identity))).toContain(FEE_ERROR)
    })

    it("charges a validator stake before nftValidatorGating", async () => {
        expect(await confirm(await bondedStake())).toContain(FEE_ERROR)
    })

    it("lets a validator stake through under nftValidatorGating", async () => {
        const forks = getSharedState.forkConfig as unknown as Record<string, unknown>
        const before = forks.nftValidatorGating
        forks.nftValidatorGating = { activationHeight: 0 }
        try {
            // The stake clears the fee gate and is judged as a seat entrance.
            const message = await confirm(await seatStake())
            expect(message).not.toContain(FEE_ERROR)
            expect(message).toContain("NFT proof is required")
        } finally {
            forks.nftValidatorGating = before
        }
    })

    it("refuses a sender's seat transactions past the rate limit under nftValidatorGating, and not before", async () => {
        const forks = getSharedState.forkConfig as unknown as Record<string, unknown>
        const before = forks.nftValidatorGating
        forks.nftValidatorGating = { activationHeight: 0 }
        try {
            for (let i = 0; i < SEAT_TX_RATE_LIMIT; i++) {
                expect(await confirm(await seatStake())).toContain("NFT proof is required")
            }
            expect(await confirm(await seatStake())).toContain("Too many seat transactions")
        } finally {
            forks.nftValidatorGating = before
        }
        resetSeatAdmissionForTesting()
        for (let i = 0; i <= SEAT_TX_RATE_LIMIT; i++) {
            expect(await confirm(await bondedStake())).not.toContain("Too many seat transactions")
        }
    })

    const stakeWithProof = async (proofTx = PROOF_TX, mint = MINT, owner = OWNER) =>
        onTheWire(
            await handMade("validatorStake", {
                amount: "0",
                connectionUrl: "https://node.example",
                nft: { mint, owner, proofTx },
            }),
        )

    it("refuses seat-transaction intake past the budget without reading Solana", async () => {
        setNftAllowlistForTesting([MINT])
        const spy = spyOn(Connection.prototype, "getParsedTransaction").mockResolvedValue(null as never)
        const forks = getSharedState.forkConfig as unknown as Record<string, unknown>
        const before = forks.nftValidatorGating
        forks.nftValidatorGating = { activationHeight: 0 }
        try {
            const now = Date.now()
            for (let i = 0; i < SEAT_INTAKE_BURST; i++) {
                seatIntakeRefusal(now)
            }
            const msg = await confirm(await stakeWithProof())
            expect(msg).toContain(SEAT_INTAKE_BUSY)
            expect(spy).not.toHaveBeenCalled()
        } finally {
            forks.nftValidatorGating = before
            spy.mockRestore()
            setNftAllowlistForTesting(null)
        }
    })

    it("takes local intake past the budget", async () => {
        setNftAllowlistForTesting([MINT])
        const spy = spyOn(Connection.prototype, "getParsedTransaction").mockResolvedValue(null as never)
        const forks = getSharedState.forkConfig as unknown as Record<string, unknown>
        const before = forks.nftValidatorGating
        forks.nftValidatorGating = { activationHeight: 0 }
        try {
            const now = Date.now()
            for (let i = 0; i < SEAT_INTAKE_BURST; i++) {
                seatIntakeRefusal(now)
            }
            const localMsg = (
                await confirmTransaction((await stakeWithProof()) as never, SENDER, { local: true })
            ).data.message
            expect(localMsg).not.toContain(SEAT_INTAKE_BUSY)
            expect(spy).toHaveBeenCalled()
        } finally {
            forks.nftValidatorGating = before
            spy.mockRestore()
            setNftAllowlistForTesting(null)
        }
    })

    it("does not spend a sender's rate allowance on busy intake refusals", async () => {
        setNftAllowlistForTesting([MINT])
        const spy = spyOn(Connection.prototype, "getParsedTransaction").mockResolvedValue(null as never)
        const forks = getSharedState.forkConfig as unknown as Record<string, unknown>
        const before = forks.nftValidatorGating
        forks.nftValidatorGating = { activationHeight: 0 }
        const start = 1_700_000_000_000
        setSystemTime(start)
        try {
            for (let i = 0; i < SEAT_INTAKE_BURST; i++) {
                expect(seatIntakeRefusal(start)).toBeNull()
            }
            for (let i = 0; i < SEAT_TX_RATE_LIMIT; i++) {
                expect(await confirm(await stakeWithProof())).toContain(SEAT_INTAKE_BUSY)
            }
            expect(spy).not.toHaveBeenCalled()
            // Refill one intake token while staying inside the sender's rate window.
            setSystemTime(start + SEAT_INTAKE_REFILL_MS)
            const msg = await confirm(await stakeWithProof())
            expect(msg).not.toContain("Too many seat transactions")
            expect(msg).not.toContain(SEAT_INTAKE_BUSY)
            expect(spy).toHaveBeenCalled()
        } finally {
            setSystemTime()
            forks.nftValidatorGating = before
            spy.mockRestore()
            setNftAllowlistForTesting(null)
        }
    })

    it("leaves the intake bucket full after three no-NFT stakes", async () => {
        const forks = getSharedState.forkConfig as unknown as Record<string, unknown>
        const before = forks.nftValidatorGating
        forks.nftValidatorGating = { activationHeight: 0 }
        const start = 1_700_000_000_000
        setSystemTime(start)
        try {
            for (let i = 0; i < 3; i++) {
                expect(await confirm(await seatStake())).toContain("NFT proof is required")
            }
            // All SEAT_INTAKE_BURST tokens remain available.
            for (let i = 0; i < SEAT_INTAKE_BURST; i++) {
                expect(seatIntakeRefusal(start)).toBeNull()
            }
            expect(seatIntakeRefusal(start)).toBe(SEAT_INTAKE_BUSY)
        } finally {
            setSystemTime()
            forks.nftValidatorGating = before
        }
    })

    it("admits an active validator's own stake tx without spending or being blocked by the intake bucket", async () => {
        const forks = getSharedState.forkConfig as unknown as Record<string, unknown>
        const before = forks.nftValidatorGating
        forks.nftValidatorGating = { activationHeight: 0 }
        const start = 1_700_000_000_000
        setSystemTime(start)
        try {
            // No-NFT stakes spend no intake token.
            for (let i = 0; i < SEAT_TX_RATE_LIMIT; i++) {
                expect(await confirm(await seatStake())).toContain("NFT proof is required")
            }
            // Even when the bucket is actually drained to zero, an active validator's top-up is admitted.
            resetSeatAdmissionForTesting()
            for (let i = 0; i < SEAT_INTAKE_BURST; i++) {
                expect(seatIntakeRefusal(start)).toBeNull()
            }
            // A top-up that moves the seat to a new address; one that changes nothing is refused
            validatorStatus = { status: VALIDATOR_STATUS_ACTIVE, connection_url: "https://old.example" }
            const topUpMsg = await confirm(await seatStake())
            expect(topUpMsg).not.toContain(SEAT_INTAKE_BUSY)
            expect(topUpMsg).toContain("Transaction signature verified")
        } finally {
            setSystemTime()
            forks.nftValidatorGating = before
        }
    })

    it("spends one intake token for a stake that reads Solana, and none for cached unreachable or non-base58 inputs", async () => {
        setNftAllowlistForTesting([MINT])
        const spy = spyOn(Connection.prototype, "getParsedTransaction").mockResolvedValue(null as never)
        const forks = getSharedState.forkConfig as unknown as Record<string, unknown>
        const before = forks.nftValidatorGating
        forks.nftValidatorGating = { activationHeight: 0 }
        const start = 1_700_000_000_000
        setSystemTime(start)
        try {
            // Non-base58 owner does not read Solana and spends no token.
            expect(await confirm(await stakeWithProof(PROOF_TX, MINT, "not-base58"))).toContain("is not base58")
            expect(spy).not.toHaveBeenCalled()

            // A valid-base58 allowlisted stake reads Solana and spends exactly one token.
            const firstMsg = await confirm(await stakeWithProof(PROOF_TX2))
            expect(firstMsg).not.toContain(SEAT_INTAKE_BUSY)
            expect(spy).toHaveBeenCalled()

            // Replay within UNREACHABLE_CACHE_MS hits the cache without reading Solana and spends no second token.
            const callsAfterFirst = spy.mock.calls.length
            await confirm(await stakeWithProof(PROOF_TX2))
            expect(spy.mock.calls.length).toBe(callsAfterFirst)

            // Exactly SEAT_INTAKE_BURST - 1 tokens remain.
            for (let i = 0; i < SEAT_INTAKE_BURST - 1; i++) {
                expect(seatIntakeRefusal(start)).toBeNull()
            }
            expect(seatIntakeRefusal(start)).toBe(SEAT_INTAKE_BUSY)
        } finally {
            setSystemTime()
            forks.nftValidatorGating = before
            spy.mockRestore()
            setNftAllowlistForTesting(null)
        }
    })

    it("spends intake tokens on validatorChallenge only when about to read Solana", async () => {
        const spy = spyOn(Connection.prototype, "getParsedTransaction").mockResolvedValue(null as never)
        const forks = getSharedState.forkConfig as unknown as Record<string, unknown>
        const before = forks.nftValidatorGating
        forks.nftValidatorGating = { activationHeight: 0 }
        const start = 1_700_000_000_000
        setSystemTime(start)
        const challenge = async (evidenceTx = PROOF_TX2) =>
            onTheWire(
                await handMade("validatorChallenge", {
                    validator: PEER,
                    proofTx: PROOF_TX,
                    evidenceTx,
                }),
            )
        try {
            // Target not found: refused without reading Solana and spends no token.
            expect(await confirm(await challenge())).toContain("not found")
            expect(spy).not.toHaveBeenCalled()

            // Target active with matching proofTx: non-base58 evidenceTx spends no token.
            if (!getSharedState.hasShardSize) getSharedState.setShardSizeFromGenesis(10)
            validatorStatus = { status: VALIDATOR_STATUS_ACTIVE, nft_mint: MINT, nft_owner: OWNER, nft_proof_tx: PROOF_TX }
            expect(await confirm(await challenge("not-base58"))).toContain("is not base58")
            expect(spy).not.toHaveBeenCalled()

            // Valid-base58 challenge reads Solana and spends exactly one token.
            const msg = await confirm(await challenge(PROOF_TX2))
            expect(msg).not.toContain(SEAT_INTAKE_BUSY)
            expect(spy).toHaveBeenCalled()
            for (let i = 0; i < SEAT_INTAKE_BURST - 1; i++) {
                expect(seatIntakeRefusal(start)).toBeNull()
            }
            expect(seatIntakeRefusal(start)).toBe(SEAT_INTAKE_BUSY)
        } finally {
            setSystemTime()
            forks.nftValidatorGating = before
            spy.mockRestore()
        }
    })

    it("refunds the sender's seat rate attempt and does not cache an outage on intake-lane busy refusal", async () => {
        setNftAllowlistForTesting([MINT])
        const spy = spyOn(Connection.prototype, "getParsedTransaction").mockResolvedValue(null as never)
        const forks = getSharedState.forkConfig as unknown as Record<string, unknown>
        const before = forks.nftValidatorGating
        forks.nftValidatorGating = { activationHeight: 0 }
        const start = 1_700_000_000_000
        setSystemTime(start)
        let releaseAll!: () => void
        const gate = new Promise<string>(resolve => {
            releaseAll = () => resolve("ok")
        })
        try {
            // Saturate the intake lane (running + queued) so confirm hits SolanaReadBusyError.
            const fillers = Array.from(
                { length: SOLANA_INTAKE_CONCURRENT_READS + SOLANA_INTAKE_QUEUED_READS },
                (_, i) => askEverySolana(`fill-${i}`, () => gate, "intake"),
            )
            // Repeat more than SEAT_TX_RATE_LIMIT times while local lane is full; each attempt is refunded.
            for (let i = 0; i < SEAT_TX_RATE_LIMIT + 1; i++) {
                setSystemTime(start + i * SEAT_INTAKE_REFILL_MS)
                const msg = await confirm(await stakeWithProof(PROOF_TX))
                expect(msg).toContain("Solana read limit reached")
                expect(msg).not.toContain("Too many seat transactions")
            }
            expect(spy).not.toHaveBeenCalled()

            // Release the intake lane and retry 2s later: reads Solana (no cached outage, not rate-limited).
            releaseAll()
            await Promise.all(fillers)
            setSystemTime(start + (SEAT_TX_RATE_LIMIT + 2) * SEAT_INTAKE_REFILL_MS)
            const retryMsg = await confirm(await stakeWithProof(PROOF_TX))
            expect(retryMsg).not.toContain("Solana read limit reached")
            expect(retryMsg).not.toContain("Too many seat transactions")
            expect(spy).toHaveBeenCalled()
        } finally {
            releaseAll()
            setSystemTime()
            forks.nftValidatorGating = before
            spy.mockRestore()
            setNftAllowlistForTesting(null)
        }
    })
})
