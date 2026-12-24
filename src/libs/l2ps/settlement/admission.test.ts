/**
 * A settlement batch enters the pool only with a proof the node's own
 * verifier accepts against the committed verification key. The statement is
 * rebuilt from the batch alone, so the verdict is the same at any tip and
 * reads no account. The committed proof (__fixtures__/settlementProof.json)
 * proves fixtureBatch(), whose signers are bare accounts with no known secret
 * key, so every transfer signature is taken as valid here;
 * src/forks/l2psSettlementAdmission.test.ts covers signed transfers.
 */
import { beforeEach, describe, expect, it, mock } from "bun:test"
import { mockLogger } from "@/utilities/testSupport/coreMocks"
import { fixtureBatch } from "./__fixtures__/batches"
import fixture from "./__fixtures__/settlementProof.json"
import { CHAIN_ID, batchTx, key, recordOf } from "./__fixtures__/settlementKit"
import { planSettlement } from "./planner"
import type { SettlementProof } from "./types"

mockLogger()
mock.module("@/libs/l2ps/settlement/ed25519", () => ({ verifyEd25519: () => true }))
let tipNonces = new Map<string, bigint>()
let tipBalances = new Map<string, bigint>()
// The signers hold, at the tip, the balances their batch was planned on.
const plannedBalances = fixtureBatch().balances as Map<string, bigint>
const tipState = await import("./tipState")
mock.module("./tipState", () => ({
    ...tipState,
    readTipAccounts: async (accounts: Iterable<string>) => new Map([...accounts].map(account =>
        [account, { balance: tipBalances.get(account) ?? plannedBalances.get(account) ?? 0n, nonce: tipNonces.get(account) ?? 0n, l2psNonces: {} }],
    )),
}))

const { getSharedState } = await import("@/utilities/sharedState")
const { __resetSettlementProofChecks, settlementAdmissionRefusal } = await import("./admission")
const { MAX_SETTLEMENT_BATCHES_PER_BLOCK: MAX } = await import("./blockCap")
const { cloneDefaultForkConfig } = await import("@/forks/forkConfig")

const NODE = key(200).account
const VALIDATORS: ReadonlySet<string> = new Set([NODE])
const SIGNATURE = "0x" + "ab".repeat(64)
const JUNK = { protocol: "plonk", curve: "bn128" }

Object.assign(getSharedState, { chainId: CHAIN_ID, networkFee: 0, rpcFee: 0, additionalFee: 0 })
;(getSharedState as any).feeDistribution = {
    burnAddress: "0x" + "00".repeat(32),
    treasuryAddress: "0x" + "f7".repeat(32),
    networkFee: { burnPct: 50, treasuryPct: 50 },
    additionalFee: { burnPct: 50, treasuryPct: 50 },
    specialOps: { burnPct: 50, rpcPct: 25, treasuryPct: 25 },
}

/** fixtureBatch() carrying `proof`, as a staked validator submits it. */
function fixtureBatchTx(proof: unknown, edit: (record: ReturnType<typeof recordOf>) => void = () => {}) {
    const { transfers, balances, nonces } = fixtureBatch()
    const plan = planSettlement(transfers, balances, nonces)
    const record = recordOf(plan.transfers, plan.changes)
    for (const t of record.transfers) t.signature = SIGNATURE
    record.proof = structuredClone(proof) as SettlementProof
    edit(record)
    return batchTx(record, { from: NODE })
}

/** Admission at `tip`, the node's live tip (Chain.getLastBlockNumber reads it), for which a proof-check table is kept. */
const admit = (tx: ReturnType<typeof fixtureBatchTx>, tip = 100, lockedCandidate = false) => {
    getSharedState.lastBlockNumber = tip
    return settlementAdmissionRefusal(tx, VALIDATORS, { tip, lockedCandidate })
}

describe("settlement admission with the node's verifier", () => {
    // A test's failed proofs fence their sender at its height: each test starts from an empty table.
    beforeEach(() => __resetSettlementProofChecks())

    it("requires the producer to cover the shipped batch fee", async () => {
        const { producerFeeRefusal } = await import("./batchSeats")
        const saved = getSharedState.forkConfig
        getSharedState.forkConfig = cloneDefaultForkConfig()
        for (const name of ["l2psBatchSeats", "gasFeeSeparation", "feeBinding", "uniformTxFee"]) {
            ;(getSharedState.forkConfig as any)[name].activationHeight = 0
        }
        tipNonces = fixtureBatch().nonces
        try {
            const tx = fixtureBatchTx(fixture.proof)
            tx.content.transaction_fee = { network_fee: 3_000_000_000, rpc_fee: 0, additional_fee: 0, rpc_address: null }
            // Admission holds the shipped fee to the network's first: none here, as the fixture's transfers pay none.
            expect(await admit(tx)).toContain("transaction_fee.network_fee mismatch")
            expect(await producerFeeRefusal(tx)).toContain("cannot cover the batch fee")
        } finally {
            getSharedState.forkConfig = saved
            tipNonces = new Map()
        }
    })
    it("refuses a missing or zero batch fee under fee forks and admits a paying batch with coverage", async () => {
        const { producerFeeRefusal } = await import("./batchSeats")
        const saved = getSharedState.forkConfig
        const savedFees = {
            networkFee: getSharedState.networkFee,
            rpcFee: getSharedState.rpcFee,
            additionalFee: getSharedState.additionalFee,
        }
        const savedDist = (getSharedState as any).feeDistribution
        getSharedState.forkConfig = cloneDefaultForkConfig()
        for (const name of ["l2psBatchSeats", "gasFeeSeparation", "feeBinding", "uniformTxFee", "osDenomination"]) {
            ;(getSharedState.forkConfig as any)[name].activationHeight = 0
        }
        tipNonces = fixtureBatch().nonces
        tipBalances = new Map([[NODE, 10_000_000_000n]])
        try {
            // Settlement admission refuses a missing transaction_fee before proof verification
            const omitted = fixtureBatchTx(JUNK)
            delete omitted.content.transaction_fee
            expect(await admit(omitted)).toContain("transaction_fee")

            // Direct producerFeeRefusal checks with positive network fees
            Object.assign(getSharedState, { networkFee: 1, rpcFee: 1, additionalFee: 0 })
            getSharedState.lastBlockNumber = 100
            const zero = fixtureBatchTx(JUNK)
            zero.content.transaction_fee = { network_fee: "0", rpc_fee: "0", additional_fee: "0", rpc_address: null }
            expect(await producerFeeRefusal(zero)).toContain("transaction_fee")

            const paying = fixtureBatchTx(fixture.proof)
            paying.content.transaction_fee = {
                network_fee: "1000000000",
                rpc_fee: "1000000000",
                additional_fee: "0",
                rpc_address: null,
            }
            ;(getSharedState as any).feeDistribution = null
            expect(await producerFeeRefusal(paying)).toContain("no chargeable fee")
            ;(getSharedState as any).feeDistribution = savedDist
            expect(await producerFeeRefusal(paying)).toBeNull()

            // Normal paying batch passes full settlement admission with the real verifier. The fixture's
            // transfers are proven at no network fee, which feeBinding would hold the batch's fee to too.
            Object.assign(getSharedState, savedFees)
            ;(getSharedState.forkConfig as any).feeBinding.activationHeight = 1_000
            expect(await admit(paying)).toBeNull()
        } finally {
            getSharedState.forkConfig = saved
            Object.assign(getSharedState, savedFees)
            ;(getSharedState as any).feeDistribution = savedDist
            tipNonces = new Map()
            tipBalances = new Map()
        }
    })
    it("checks the next nonce after contiguous pending batches", async () => {
        const saved = getSharedState.forkConfig
        getSharedState.forkConfig = cloneDefaultForkConfig()
        getSharedState.forkConfig.l2psBatchSeats.activationHeight = 0
        getSharedState.lastBlockNumber = 100
        tipNonces = fixtureBatch().nonces
        try {
            const pending = fixtureBatchTx(JUNK)
            const next = fixtureBatchTx(JUNK, record => {
                for (const t of record.transfers) t.nonce = String(BigInt(t.nonce) + 1n)
            })
            const context = { tip: 100, pendingBatches: async () => [pending] }
            expect(await settlementAdmissionRefusal(next, VALIDATORS, { tip: 100 })).toContain("next L2PS nonce")
            expect(await settlementAdmissionRefusal(next, VALIDATORS, { tip: 100, listChecks: { started: 0 } })).toBe("settlement proof does not verify")
            expect(await settlementAdmissionRefusal(next, VALIDATORS, context)).toBe("settlement proof does not verify")
        } finally {
            getSharedState.forkConfig = saved
            tipNonces = new Map()
        }
    })
    it("checks a released list in either served order without using local pending nonces", async () => {
        const saved = getSharedState.forkConfig
        tipNonces = fixtureBatch().nonces
        try {
            for (const active of [false, true]) {
                getSharedState.forkConfig = cloneDefaultForkConfig()
                getSharedState.forkConfig.l2psBatchSeats.activationHeight = active ? 0 : 1_000
                const first = fixtureBatchTx(JUNK)
                const second = fixtureBatchTx(JUNK, record => {
                    for (const t of record.transfers) t.nonce = String(BigInt(t.nonce) + 1n)
                })
                const checks = { started: 0 }
                for (const tx of [second, first]) {
                    expect(await settlementAdmissionRefusal(tx, VALIDATORS, {
                        tip: 100,
                        listChecks: checks,
                        pendingBatches: async () => { throw new Error("local pool must not affect a released list") },
                    })).toBe("settlement proof does not verify")
                }
            }
        } finally {
            getSharedState.forkConfig = saved
            tipNonces = new Map()
        }
    })
    it("admits the batch the committed proof was made for", async () => {
        expect(await admit(fixtureBatchTx(fixture.proof))).toBeNull()
    })

    it("refuses a batch whose proof does not verify, with the same verdict at any tip", async () => {
        for (const tip of [1, 100, 5_000]) {
            expect(await admit(fixtureBatchTx(JUNK), tip)).toBe("settlement proof does not verify")
        }
    })

    it("refuses the committed proof carried for a statement it was not made for", async () => {
        const moved = fixtureBatchTx(fixture.proof, record => {
            record.transfers[0].nonce = "2"
        })
        expect(await admit(moved)).toBe("settlement proof does not verify")
    })

    it("leaves the proof of a locked candidate's batch to block apply", async () => {
        expect(await admit(fixtureBatchTx(JUNK), 100, true)).toBeNull()
    })

    it("refuses a sender's new statements unchecked at a height once one of its proofs failed there, and checks a released list's batch apart", async () => {
        const junk = (nonce: number) => fixtureBatchTx(JUNK, record => {
            record.transfers[0].nonce = String(nonce)
        })
        expect(await admit(junk(100))).toBe("settlement proof does not verify")
        const fenced = "settlement proof was not checked: a proof of this sender's failed at this height"
        for (let i = 1; i < MAX; i++) expect(await admit(junk(100 + i))).toBe(fenced)
        const tx = fixtureBatchTx(fixture.proof)
        expect(await admit(tx)).toBe(fenced)
        // The failed check is kept as its statement's verdict.
        expect(await admit(junk(100))).toBe("settlement proof does not verify")
        expect(await settlementAdmissionRefusal(tx, VALIDATORS, { tip: 100, listChecks: { started: 0 } })).toBeNull()
        expect(await admit(tx, 101)).toBeNull()
        expect(await admit(junk(101), 101)).toBe("settlement proof does not verify")
    })

    it("refuses a batch in mergeUnchecked before cheap checks and settlement reads, while admitting valid batches", async () => {
        __resetSettlementProofChecks()
        const saved = getSharedState.forkConfig
        getSharedState.forkConfig = cloneDefaultForkConfig()
        getSharedState.forkConfig.l2psBatchSeats.activationHeight = 0
        getSharedState.lastBlockNumber = 100
        tipNonces = fixtureBatch().nonces
        try {
            const unchecked = fixtureBatchTx(fixture.proof)
            const expected = `settlement proof was not checked: this merge carries more than ${MAX} settlement batches of its sender`
            // Empty validator set would trigger a cheap refusal if cheap checks ran first.
            expect(
                await settlementAdmissionRefusal(unchecked, new Set(), {
                    tip: 100,
                    mergeUnchecked: new Set([unchecked.hash]),
                    producerFeeRefusal: async () => {
                        throw new Error("producerFeeRefusal must not run for mergeUnchecked")
                    },
                    tipNonces: async () => {
                        throw new Error("tipNonces must not run for mergeUnchecked")
                    },
                    pendingBatches: async () => {
                        throw new Error("pendingBatches must not run for mergeUnchecked")
                    },
                }),
            ).toBe(expected)

            // Normal path: a valid batch not in mergeUnchecked still passes.
            const valid = fixtureBatchTx(fixture.proof)
            expect(
                await settlementAdmissionRefusal(valid, VALIDATORS, {
                    tip: 100,
                    mergeUnchecked: new Set([unchecked.hash]),
                }),
            ).toBeNull()
        } finally {
            getSharedState.forkConfig = saved
            tipNonces = new Map()
        }
    })
})
