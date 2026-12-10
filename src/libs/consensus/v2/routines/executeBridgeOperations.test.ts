/**
 * A shard member's bridge step: one deposit pays out at most once per batch,
 * the member re-judges every transaction itself, and a refused or failing
 * one fails without stopping the validator.
 *
 * Run this file in its own `bun test` process, because its `mock.module`
 * stubs last for the whole process.
 */
import { beforeEach, describe, expect, it, mock } from "bun:test"

const DEPOSIT = "0x" + "12".repeat(32)
const OTHER_DEPOSIT = "0x" + "34".repeat(32)

let refusals = new Map<string, string>()
let withdrawals: string[] = []
let paid: bigint[] = []
let withdrawalError: Error | null = null
let tankBalance = 10n ** 18n

mock.module("@/utilities/logger", () => ({
    default: { info() {}, debug() {}, warning() {}, error() {} },
}))
// This branch's tsconfig does not resolve "@/" under bun, so the real
// binding module is handed over under the alias the routine imports.
const depositBinding = await import("../../../../features/bridges/native/depositBinding")
mock.module("@/features/bridges/native/depositBinding", () => depositBinding)
mock.module("@/utilities/sharedState", () => ({ getSharedState: {} }))
mock.module("../types/secretaryManager", () => ({
    default: { getInstance: () => ({ shard: { blockRef: 7 } }) },
}))
mock.module("@/features/bridges/native/bridgeTxGuard", () => ({
    bridgeTxRefusal: async (tx: { hash: string }) => refusals.get(tx.hash) ?? null,
}))
mock.module("@/features/bridges/native/EVMSmartContractManagement", () => ({
    EVMSmartContractManagement: {
        getInstance: () => ({
            verifyDeposit: async () => ({ valid: true }),
            getTankConfig: () => ({ address: "0xtank" }),
            getUSDCBalance: async () => tankBalance,
            executeWithdrawal: async (bridgeId: string, _chain: string, _to: string, _token: string, amount: bigint) => {
                if (withdrawalError) throw withdrawalError
                withdrawals.push(bridgeId)
                paid.push(amount)
                return `0xwithdrawal_${bridgeId}`
            },
        }),
    },
}))

const { default: executeBridgeOperations } = await import("./executeBridgeOperations")

function bridgeTx(
    hash: string,
    deposit: string,
    bridgeId: string,
    amounts: { amountToDeposit: string; amountToPay: string } = { amountToDeposit: "100000000", amountToPay: "100000000" },
) {
    return {
        hash,
        content: {
            type: "nativeBridge",
            data: [
                "nativeBridge",
                {
                    txHash: deposit,
                    bridgeId,
                    operation: {
                        content: {
                            operation: {
                                from: { chain: "evm.eth.sepolia" },
                                to: { chain: "evm.base.sepolia", address: "0x" + "02".repeat(20) },
                                token: { name: "usdc", amount: "100" },
                            },
                            tankData: { tankAddress: "0xtank", ...amounts },
                        },
                    },
                },
            ],
        },
    } as any
}

beforeEach(() => {
    refusals = new Map()
    withdrawals = []
    paid = []
    withdrawalError = null
    tankBalance = 10n ** 18n
})

describe("a shard member executing the bridge transactions of a round", () => {
    it("pays the amount in the destination token's units, not the deposit's", async () => {
        // 100 units deposited on an 18-decimal token, paid on a 6-decimal one
        const tx = bridgeTx("0xaa", DEPOSIT, "bridge_1", {
            amountToDeposit: (100n * 10n ** 18n).toString(),
            amountToPay: "100000000",
        })
        await executeBridgeOperations([tx])
        expect(withdrawals).toEqual(["bridge_1"])
        expect(paid).toEqual([100000000n])
    })

    it("checks the destination tank's liquidity against the payout, not the deposit", async () => {
        tankBalance = 100000000n
        const tx = bridgeTx("0xaa", DEPOSIT, "bridge_1", {
            amountToDeposit: (100n * 10n ** 18n).toString(),
            amountToPay: "100000000",
        })
        await executeBridgeOperations([tx])
        expect(withdrawals).toEqual(["bridge_1"])
    })

    it("pays one deposit once, failing the later transactions that reuse it under new bridge IDs", async () => {
        const [, failed] = await executeBridgeOperations([
            bridgeTx("0xaa", DEPOSIT, "bridge_1"),
            bridgeTx("0xbb", DEPOSIT.toUpperCase().replace("0X", "0x"), "bridge_2"),
            bridgeTx("0xcc", OTHER_DEPOSIT, "bridge_3"),
            bridgeTx("0xdd", DEPOSIT, "bridge_4"),
        ])
        expect(withdrawals.sort()).toEqual(["bridge_1", "bridge_3"])
        expect(failed).toEqual(["0xbb", "0xdd"])
    })

    it("fails a transaction its own guard refuses, without paying it", async () => {
        refusals.set("0xaa", "deposit already backs a bridge transaction in the chain")
        const [, failed] = await executeBridgeOperations([bridgeTx("0xaa", DEPOSIT, "bridge_1")])
        expect(withdrawals).toEqual([])
        expect(failed).toEqual(["0xaa"])
    })

    it("fails a transaction whose withdrawal throws, instead of rejecting the round", async () => {
        withdrawalError = new Error("rpc down")
        const [ok, failed] = await executeBridgeOperations([bridgeTx("0xaa", DEPOSIT, "bridge_1")])
        expect(ok).toEqual([])
        expect(failed).toEqual(["0xaa"])
    })

    it("pays out when the tank holds exactly the amount, as compilation allows", async () => {
        tankBalance = 100000000n
        const [ok, failed] = await executeBridgeOperations([bridgeTx("0xaa", DEPOSIT, "bridge_1")])
        expect(ok).toEqual(["0xwithdrawal_bridge_1"])
        expect(failed).toEqual([])
        expect(withdrawals).toEqual(["bridge_1"])
    })

    it("fails a transaction the tank cannot cover", async () => {
        tankBalance = 99999999n
        const [ok, failed] = await executeBridgeOperations([bridgeTx("0xaa", DEPOSIT, "bridge_1")])
        expect(ok).toEqual([])
        expect(failed).toEqual(["0xaa"])
        expect(withdrawals).toEqual([])
    })
})
