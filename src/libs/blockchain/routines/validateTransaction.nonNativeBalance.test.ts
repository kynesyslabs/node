/**
 * Confirm-time balance checks for non-native transactions across both
 * `applyGasFeeSeparation` and `handleValidateTransaction` (`checkSenderFeeBalance`),
 * with `osDenomination` active and inactive, alongside a native send check.
 */

import { afterAll, afterEach, beforeEach, describe, expect, it, mock } from "bun:test"

let senderBalance = 0n
const quiet = Object.fromEntries(
    ["debug", "info", "warning", "warn", "error", "only", "custom"].map(level => [level, () => {}]),
)
mock.module("src/utilities/logger", () => ({ __esModule: true, default: quiet }))
mock.module("src/libs/blockchain/chain", () => ({
    __esModule: true,
    default: {
        getLastBlockNumber: async () => 100,
        getExistingTransactionHashes: async () => new Set<string>(),
    },
}))
mock.module("src/libs/blockchain/gcr/gcr", () => ({
    __esModule: true,
    default: {
        getAccountNonce: async () => 7,
        getAccountBalance: async () => senderBalance,
    },
}))
mock.module("src/libs/blockchain/validation/txAdmission", () => ({
    checkTxAdmissible: async () => ({ ok: true }),
}))
mock.module("src/libs/blockchain/validation/validityData", () => ({
    signValidityData: async (v: unknown) => v,
}))
mock.module("src/libs/blockchain/validation/txValidatorPool", () => ({
    __esModule: true,
    default: { getInstance: () => ({ sign: async () => ({ signature: new Uint8Array(1) }) }) },
}))

import { DemosTransactions } from "@kynesyslabs/demosdk/websdk"
import { Identities } from "@kynesyslabs/demosdk/abstraction"
import { StorageProgram } from "@kynesyslabs/demosdk/storage"
import type { Transaction } from "@kynesyslabs/demosdk/types"
import { getSharedState } from "@/utilities/sharedState"
import { OS, PEER, SENDER, chainIs, demos, onTheWire, viaConfirm } from "../validation/editBinding.fixtures"

const { applyGasFeeSeparation } = await import("./applyGasFeeSeparation")
const { confirmTransaction } = await import("./validateTransaction")
const { handleValidateTransaction } = await import("../../network/endpointValidation")

const saved = {
    forkConfig: getSharedState.forkConfig,
    lastBlockNumber: getSharedState.lastBlockNumber,
    PROD: getSharedState.PROD,
    networkFee: getSharedState.networkFee,
    rpcFee: getSharedState.rpcFee,
    additionalFee: getSharedState.additionalFee,
    feeDistribution: getSharedState.feeDistribution,
}
const savedParams = demos._getNetworkParametersCached

function configureForks(postFork: boolean, gasFeeSeparation: boolean, feeBinding = true) {
    chainIs(postFork, 0)
    getSharedState.forkConfig.gasFeeSeparation.activationHeight = gasFeeSeparation ? 0 : null
    getSharedState.forkConfig.feeBinding.activationHeight = feeBinding ? 0 : null
    getSharedState.forkConfig.feePayerBinding.activationHeight = 0
}

async function buildStorageTx(): Promise<Transaction> {
    const tx = DemosTransactions.empty()
    tx.content.type = "storage" as never
    tx.content.to = SENDER
    tx.content.nonce = 8
    tx.content.timestamp = Date.now()
    tx.content.data = ["storage", { key: "k", value: "v" }] as never
    return onTheWire(await demos.sign(tx)) as Transaction
}

async function buildStorageProgramTx(): Promise<Transaction> {
    const payload = StorageProgram.createStorageProgram(
        SENDER,
        "confirm-balance-test",
        { a: 1 },
        "json",
        undefined,
        { nonce: 1 },
    )
    return onTheWire(await demos.storagePrograms.sign(payload)) as Transaction
}

const identities = new Identities()

async function buildIdentityTx(): Promise<Transaction> {
    return onTheWire(
        await viaConfirm(() =>
            identities.removeWeb2Identity(demos, { context: "github", username: "someone" } as never),
        ),
    ) as Transaction
}

beforeEach(() => {
    senderBalance = 0n
    getSharedState.PROD = true
    getSharedState.networkFee = 1
    getSharedState.rpcFee = 1
    getSharedState.additionalFee = 0
    demos._getNetworkParametersCached = async () => ({
        networkFee: 1,
        rpcFee: 1,
        additionalFee: 0,
    })
    getSharedState.feeDistribution = {
        burnAddress: "0x" + "00".repeat(32),
        treasuryAddress: "0x" + "f7".repeat(32),
        networkFee: { burnPct: 50, treasuryPct: 50 },
        additionalFee: { burnPct: 25, treasuryPct: 75 },
        specialOps: { burnPct: 25, rpcPct: 50, treasuryPct: 25 },
    }
})

afterEach(() => {
    Object.assign(getSharedState, saved)
    demos._getNetworkParametersCached = savedParams
})

afterAll(() => mock.restore())

describe("non-native confirm balance checks with osDenomination active", () => {
    it("applyGasFeeSeparation refuses storage from a 3 OS sender and accepts at exact charge", async () => {
        configureForks(true, true)
        const tx = await buildStorageTx()

        senderBalance = 3n
        expect((await applyGasFeeSeparation(tx)).ok).toBe(false)

        senderBalance = OS - 1n
        expect((await applyGasFeeSeparation(tx)).ok).toBe(false)

        senderBalance = OS
        expect(await applyGasFeeSeparation(tx)).toEqual({ ok: true })
    })

    it("applyGasFeeSeparation refuses storageProgram from a 3 OS sender and accepts at exact charge", async () => {
        configureForks(true, true)
        const tx = await buildStorageProgramTx()

        senderBalance = 3n
        expect((await applyGasFeeSeparation(tx)).ok).toBe(false)

        senderBalance = 2n * OS - 1n
        expect((await applyGasFeeSeparation(tx)).ok).toBe(false)

        senderBalance = 2n * OS
        expect(await applyGasFeeSeparation(tx)).toEqual({ ok: true })
    })

    it("handleValidateTransaction checkSenderFeeBalance refuses storage from 3 OS and accepts at exact charge", async () => {
        // gasFeeSeparation off exercises checkSenderFeeBalance directly
        configureForks(true, false)
        const tx = await buildStorageTx()

        senderBalance = 3n
        const refused = await handleValidateTransaction(tx, SENDER)
        expect(refused.data.valid).toBe(false)
        expect(refused.data.message).toContain("Insufficient balance")

        const refusedAnon = await handleValidateTransaction(tx, "")
        expect(refusedAnon.data.valid).toBe(false)
        expect(refusedAnon.data.message).toContain("Insufficient balance")

        senderBalance = OS
        const accepted = await handleValidateTransaction(tx, SENDER)
        expect(accepted.data.valid).toBe(true)
    })

    it("handleValidateTransaction checkSenderFeeBalance refuses storageProgram from 3 OS and accepts at exact charge", async () => {
        configureForks(true, false)
        const tx = await buildStorageProgramTx()

        senderBalance = 3n
        const refused = await handleValidateTransaction(tx, SENDER)
        expect(refused.data.valid).toBe(false)
        expect(refused.data.message).toContain("Insufficient balance")

        senderBalance = 2n * OS - 1n
        expect((await handleValidateTransaction(tx, SENDER)).data.valid).toBe(false)

        senderBalance = 2n * OS
        const accepted = await handleValidateTransaction(tx, SENDER)
        expect(accepted.data.valid).toBe(true)
    })

    it("full confirm (both checks active) enforces exact OS charges for storage and storageProgram", async () => {
        configureForks(true, true)
        const storage = await buildStorageTx()
        const storageProgram = await buildStorageProgramTx()

        senderBalance = 3n
        expect((await handleValidateTransaction(storage, SENDER)).data.valid).toBe(false)
        expect((await handleValidateTransaction(storageProgram, SENDER)).data.valid).toBe(false)

        senderBalance = OS
        expect((await handleValidateTransaction(storage, SENDER)).data.valid).toBe(true)
        expect((await handleValidateTransaction(storageProgram, SENDER)).data.valid).toBe(false)

        senderBalance = 2n * OS
        expect((await handleValidateTransaction(storageProgram, SENDER)).data.valid).toBe(true)
    })
})

describe("non-native confirm balance checks with osDenomination inactive", () => {
    it("applyGasFeeSeparation and checkSenderFeeBalance compare in DEM for storage", async () => {
        configureForks(false, true)
        const tx = await buildStorageTx()

        senderBalance = 0n
        expect((await applyGasFeeSeparation(tx)).ok).toBe(false)
        senderBalance = 1n
        expect(await applyGasFeeSeparation(tx)).toEqual({ ok: true })

        configureForks(false, false)
        senderBalance = 0n
        expect((await handleValidateTransaction(tx, SENDER)).data.valid).toBe(false)
        senderBalance = 1n
        expect((await handleValidateTransaction(tx, SENDER)).data.valid).toBe(true)
    })

    it("applyGasFeeSeparation and checkSenderFeeBalance compare in DEM for storageProgram", async () => {
        configureForks(false, true)
        const tx = await buildStorageProgramTx()

        senderBalance = 1n
        expect((await applyGasFeeSeparation(tx)).ok).toBe(false)
        senderBalance = 2n
        expect(await applyGasFeeSeparation(tx)).toEqual({ ok: true })

        configureForks(false, false)
        senderBalance = 1n
        expect((await handleValidateTransaction(tx, SENDER)).data.valid).toBe(false)
        senderBalance = 2n
        expect((await handleValidateTransaction(tx, SENDER)).data.valid).toBe(true)
    })
})

describe("native send confirm balance behaviour", () => {
    it("requires amount plus fee in OS when osDenomination is active", async () => {
        configureForks(true, true, true)
        const amount = 3n * OS
        const fee = 2n * OS
        const tx = onTheWire(await DemosTransactions.pay(PEER, amount, demos)) as Transaction

        senderBalance = amount + fee - 1n
        expect((await confirmTransaction(tx as never, SENDER)).data.valid).toBe(false)
        expect((await handleValidateTransaction(tx, SENDER)).data.valid).toBe(false)

        senderBalance = amount + fee
        expect((await confirmTransaction(tx as never, SENDER)).data.valid).toBe(true)
        expect((await handleValidateTransaction(tx, SENDER)).data.valid).toBe(true)
    })

    it("requires amount plus fee in DEM when osDenomination is inactive", async () => {
        configureForks(false, true, true)
        const amountDem = 3n
        const feeDem = 2n
        const tx = onTheWire(await DemosTransactions.pay(PEER, amountDem * OS, demos)) as Transaction

        senderBalance = amountDem + feeDem - 1n
        expect((await confirmTransaction(tx as never, SENDER)).data.valid).toBe(false)

        senderBalance = amountDem + feeDem
        expect((await confirmTransaction(tx as never, SENDER)).data.valid).toBe(true)
        expect((await handleValidateTransaction(tx, SENDER)).data.valid).toBe(true)
    })
})

describe("gasless identity confirm balance checks", () => {
    it("applyGasFeeSeparation and full confirm keep the base fee floor (refuse 0 and 1, accept 2) with osDenomination active", async () => {
        configureForks(true, true)
        const tx = await buildIdentityTx()
        expect(tx.content.type).toBe("identity")

        senderBalance = 0n
        expect(await applyGasFeeSeparation(tx)).toEqual({
            ok: false,
            message: "sender balance 0 < total fee 2",
        })
        expect((await handleValidateTransaction(tx, SENDER)).data.valid).toBe(false)

        senderBalance = 1n
        expect(await applyGasFeeSeparation(tx)).toEqual({
            ok: false,
            message: "sender balance 1 < total fee 2",
        })
        expect((await handleValidateTransaction(tx, SENDER)).data.valid).toBe(false)

        senderBalance = 2n
        expect(await applyGasFeeSeparation(tx)).toEqual({ ok: true })
        expect((await handleValidateTransaction(tx, SENDER)).data.valid).toBe(true)
    })

    it("applyGasFeeSeparation keeps the base fee floor with osDenomination inactive", async () => {
        configureForks(false, true)
        const tx = await buildIdentityTx()

        senderBalance = 0n
        expect(await applyGasFeeSeparation(tx)).toEqual({
            ok: false,
            message: "sender balance 0 < total fee 2",
        })
        senderBalance = 1n
        expect(await applyGasFeeSeparation(tx)).toEqual({
            ok: false,
            message: "sender balance 1 < total fee 2",
        })
        senderBalance = 2n
        expect(await applyGasFeeSeparation(tx)).toEqual({ ok: true })
    })

    it("checkSenderFeeBalance keeps base zero-debit behaviour when gasFeeSeparation is inactive", async () => {
        configureForks(true, false)
        const tx = await buildIdentityTx()

        for (const balance of [0n, 1n, 2n]) {
            senderBalance = balance
            expect((await handleValidateTransaction(tx, SENDER)).data.valid).toBe(true)
        }
    })
})
