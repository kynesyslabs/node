/**
 * Seat transaction checks for `validatorUnstake` and `validatorExit` under
 * `nftValidatorGating`: gossip intake judges every staking type, records
 * local admission on acceptance, and refuses non-validators; intake checks
 * behave the same way; and a real validator's unstake and exit pass through
 * admission and candidate selection.
 */

import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from "bun:test"
import type { Transaction } from "@kynesyslabs/demosdk/types"

mock.module("@/libs/blockchain/routines/calculateCurrentGas", () => ({
    __esModule: true,
    calculateFeeBreakdown: async () => ({ total: 2, network_fee: 2, rpc_fee: 0, additional_fee: 0 }),
    default: async () => 2,
}))

const { default: Mempool } = await import("./mempool")
const { default: GCR } = await import("./gcr/gcr")
const { default: Chain } = await import("./chain")
const { handleStakingTx } = await import("@/libs/network/routines/transactions/handleStakingTx")
const {
    resetSeatAdmissionForTesting,
    seatAdmittedHere,
} = await import("@/features/staking/seatAdmission")
const { getSharedState } = await import("@/utilities/sharedState")
const { cloneDefaultForkConfig } = await import("@/forks/forkConfig")

const ACTIVE_VALIDATOR = "0x" + "11".repeat(32)
const UNSTAKING_VALIDATOR = "0x" + "22".repeat(32)
const NON_VALIDATOR = "0x" + "33".repeat(32)

const activeSet = (n: number) =>
    Array.from({ length: n }, (_, i) => ({ address: `0x${(i + 1).toString(16).padStart(64, "0")}`, status: "2" }))

function seatTx(
    type: "validatorUnstake" | "validatorExit",
    from: string,
    hash: string,
): Transaction {
    return {
        hash,
        content: {
            type,
            from,
            from_ed25519_address: from,
            to: from,
            amount: 0,
            nonce: 1,
            timestamp: Date.now(),
            data: [type, {}],
            transaction_fee: { network_fee: "3000000000", rpc_fee: "0", additional_fee: "0" },
            gcr_edits: [],
        },
        signature: { type: "ed25519", data: "sig" },
        status: "pending",
        blockNumber: 100,
    } as unknown as Transaction
}

let savedForkConfig: typeof getSharedState.forkConfig
let savedTip: number

beforeEach(() => {
    resetSeatAdmissionForTesting()
    savedForkConfig = getSharedState.forkConfig
    savedTip = getSharedState.lastBlockNumber
    getSharedState.lastBlockNumber = 100
    const cfg = cloneDefaultForkConfig()
    cfg.nftValidatorGating.activationHeight = 0
    cfg.tokenStakingGate.activationHeight = 0
    cfg.tokenStaking.activationHeight = 0
    getSharedState.forkConfig = cfg
    if (!getSharedState.hasShardSize) getSharedState.setShardSizeFromGenesis(10)

    spyOn(Chain, "getLastBlockNumber").mockResolvedValue(100)
    spyOn(GCR, "getGCRValidatorsAtBlock").mockResolvedValue(activeSet(10) as any)
    spyOn(GCR, "getGCRValidatorStatus").mockImplementation((async (addr: string) => {
        const key = addr.toLowerCase()
        if (key === ACTIVE_VALIDATOR) {
            return {
                address: ACTIVE_VALIDATOR,
                status: "2",
                unstake_requested_at: null,
                unstake_available_at: null,
            }
        }
        if (key === UNSTAKING_VALIDATOR) {
            return {
                address: UNSTAKING_VALIDATOR,
                status: "3",
                unstake_requested_at: 50,
                unstake_available_at: 90,
            }
        }
        return null
    }) as any)
})

afterEach(() => {
    getSharedState.forkConfig = savedForkConfig
    getSharedState.lastBlockNumber = savedTip
    mock.restore()
})

describe("validatorUnstake and validatorExit seat checks under nftValidatorGating", () => {
    it("refuses a non-validator's validatorUnstake and validatorExit at intake and on gossip", async () => {
        const unstake = seatTx("validatorUnstake", NON_VALIDATOR, "0xnonval-unstake")
        const exit = seatTx("validatorExit", NON_VALIDATOR, "0xnonval-exit")

        expect(await handleStakingTx(unstake, { lane: "intake" })).toEqual({
            success: false,
            message: "Not a validator",
        })
        expect(await handleStakingTx(exit, { lane: "intake" })).toEqual({
            success: false,
            message: "Not a validator",
        })

        expect(await Mempool.gossipSeatRefusal(unstake)).toBe("Not a validator")
        expect(await Mempool.gossipSeatRefusal(exit)).toBe("Not a validator")
        expect(seatAdmittedHere(unstake.hash)).toBe(false)
        expect(seatAdmittedHere(exit.hash)).toBe(false)
    })

    it("admits an active validator's validatorUnstake at intake, on gossip, and in candidate selection", async () => {
        const unstake = seatTx("validatorUnstake", ACTIVE_VALIDATOR, "0xval-unstake")

        expect(await handleStakingTx(unstake, { lane: "intake" })).toEqual({
            success: true,
            message: "Unstake valid",
        })
        expect(await Mempool.gossipSeatRefusal(unstake)).toBeNull()
        expect(seatAdmittedHere(unstake.hash)).toBe(true)
        expect((await Mempool.boundSeatTransactions([unstake])).map(t => t.hash)).toEqual([
            unstake.hash,
        ])
    })

    it("admits an unstaking validator's validatorExit once the lock elapses", async () => {
        const exit = seatTx("validatorExit", UNSTAKING_VALIDATOR, "0xval-exit")

        expect(await handleStakingTx(exit, { lane: "intake" })).toEqual({
            success: true,
            message: "Exit valid",
        })
        expect(await Mempool.gossipSeatRefusal(exit)).toBeNull()
        expect(seatAdmittedHere(exit.hash)).toBe(true)
        expect((await Mempool.boundSeatTransactions([exit])).map(t => t.hash)).toEqual([
            exit.hash,
        ])
    })

    it("refuses an active validator's validatorExit before unstaking on gossip", async () => {
        const earlyExit = seatTx("validatorExit", ACTIVE_VALIDATOR, "0xactive-exit")

        expect(await Mempool.gossipSeatRefusal(earlyExit)).toContain("must be unstaking")
        expect(seatAdmittedHere(earlyExit.hash)).toBe(false)
    })

    it("skips gossip seat judgement before nftValidatorGating activates", async () => {
        getSharedState.forkConfig!.nftValidatorGating.activationHeight = null
        const unstake = seatTx("validatorUnstake", NON_VALIDATOR, "0xprefork-unstake")
        expect(await Mempool.gossipSeatRefusal(unstake)).toBeNull()
    })
})

describe("seat slots per sender", () => {
    const chained = (from: string, nonce: number, hash: string): Transaction => {
        const tx = seatTx("validatorUnstake", from, hash)
        ;(tx.content as any).type = "validatorStake"
        ;(tx.content as any).nonce = nonce
        ;(tx.content as any).gcr_edits = [{ type: "nonce", account: from, operation: "add", amount: 1 }]
        return tx
    }

    it("takes at most two of one sender's seat txs, predecessors included, leaving the others' slots", async () => {
        const { recordSeatVerdict } = await import("@/features/staking/seatAdmission")
        spyOn(GCR, "getAccountNonces").mockResolvedValue({} as never)
        // Nonces 1-16 of one validator; the lowest hash sits at the end of its chain
        const flood = Array.from({ length: 16 }, (_, i) =>
            chained(ACTIVE_VALIDATOR, i + 1, `0x0${(16 - i).toString(16).padStart(2, "0")}`),
        )
        const honest = chained(NON_VALIDATOR, 1, "0xff-honest")
        for (const tx of [...flood, honest]) recordSeatVerdict(tx.hash, { success: true })

        const taken = (await Mempool.boundSeatTransactions([...flood, honest])).map(t => t.hash)
        expect(taken).toContain(honest.hash)
        expect(taken.filter(hash => hash !== honest.hash)).toEqual([flood[0].hash, flood[1].hash])
    })
})
