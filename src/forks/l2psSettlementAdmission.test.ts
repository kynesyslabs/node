/**
 * Under `l2psSettlement` a settlement batch enters the pool, on the producer
 * and in the merge alike, only from a validator staked at the tip, ordered
 * under its own key, and with the checks apply makes before it reads state:
 * record shape, fee, fee credits and every transfer's signature. Its
 * settlement proof is then checked, on the batch alone, before it is pooled,
 * except in a locked candidate's rebuild, which leaves it to block apply. At
 * intake and in the node's own merge a sender's batches start at most
 * MAX_SETTLEMENT_BATCHES_PER_BLOCK proof checks per height, and so do the
 * batches fetched for one released list; a peer's merge request takes its
 * checks from the peer buckets. A merge checks the first
 * MAX_SETTLEMENT_BATCHES_PER_BLOCK batches of each sender it carries, by
 * nonce and hash. The proofs of the
 * pooled batches are checked once per process, the first time the fork is
 * active at the tip, and again after a call on a tip below its activation or a
 * batch pooled there, and those of a batch kept for a lock once no lock binds it.
 * That check applies admission's other checks first and checks the proof only
 * of a batch that passes them, with no lock held; it deletes, keeping what a
 * lock binds by then, only while the tip it judged is still the tip, under the
 * block-apply lock (syncLock) when there is something to delete. The verifier is replaced by one that accepts a
 * proof marked as verifying and counts its calls.
 */

import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from "bun:test"
import { createHash } from "node:crypto"

import {
    chainTip,
    mainnetForks,
    mockChainAndLogger,
    restoreForkConfigAfterEach,
    stubBlockApply,
    stubValidatorSet,
} from "@/libs/blockchain/testSupport/forkGates"
import { BATCH_SIGNATURE_DOMAIN } from "@/libs/l2ps/constants"
import { MAX_SETTLEMENT_BATCHES_PER_BLOCK as MAX } from "@/libs/l2ps/settlement/blockCap"
import { mockLogger } from "@/utilities/testSupport/coreMocks"

mockChainAndLogger()
mockLogger()

/**
 * The replaced verifier: `calls` proofs judged; `throws`, or a proof marked
 * `fault`, makes it unable to judge. With `held` set, each check waits until
 * the test calls its release, and `ahead` records, for each check, how many
 * checks were still waiting when it was asked for: the real verifier runs them
 * one at a time, in the order they are asked for (prover.ts `verifying`).
 */
const verifier = { calls: 0, throws: false, held: null as (() => void)[] | null, ahead: [] as number[] }
mock.module("@/libs/l2ps/settlement/prover", () => ({
    proveSettlement: async () => {
        throw new Error("not used at admission")
    },
    closeSettlementProverPool: async () => {},
    verifySettlementProof: async (_signals: bigint[], proof: { verifies?: unknown; fault?: unknown }) => {
        verifier.calls++
        const held = verifier.held
        if (held) {
            verifier.ahead.push(held.length)
            await new Promise<void>(release => held.push(release))
        }
        if (verifier.throws || proof?.fault === true) throw new Error("bn128 curve unavailable")
        return proof?.verifies === true
    },
}))

// The L2PS nonces and balances at the tip, when a test sets them; else the real read
let tipL2psNonces: Record<string, number> | null = null
let tipAccountBalance = 0n
let tipBalances: Record<string, bigint> | null = null
let tipAccountReads: { accounts: string[]; uid: string }[] = []
const tipState = await import("@/libs/l2ps/settlement/tipState")
mock.module("@/libs/l2ps/settlement/tipState", () => ({
    ...tipState,
    readTipAccounts: async (accounts: Iterable<string>, uid: string) => {
        const list = [...accounts]
        tipAccountReads.push({ accounts: list, uid })
        return tipL2psNonces === null && tipBalances === null
            ? tipState.readTipAccounts(list, uid)
            : new Map(
                  list.map(k => [
                      k,
                      {
                          balance: tipBalances?.[k] ?? tipAccountBalance,
                          nonce: BigInt(tipL2psNonces?.[k] ?? 0),
                          l2psNonces: {},
                      },
                  ]),
              )
    },
}))

const { WORK_DORMANT_REFUSAL } = await import("@/libs/atomic-work/atomicApply")
const { admissionReads, loadAdmissionReads, settlementBatchRefusal, verifyAdmissionEdits } = await import(
    "@/libs/blockchain/validation/editBinding"
)
const { default: GCR } = await import("@/libs/blockchain/gcr/gcr")
const { default: HandleGCR } = await import("@/libs/blockchain/gcr/handleGCR")
const { StateReadError } = await import("@/libs/blockchain/gcr/stateReadError")
const { default: Mempool } = await import("@/libs/blockchain/mempool")
const { default: TxValidatorPool } = await import("@/libs/blockchain/validation/txValidatorPool")
const { verifySystemRelayTx } = await import("@/libs/blockchain/validation/systemRelayTx")
TxValidatorPool.getInstance().verifyRelayTx = (tx, refuseSmallOrderEd25519) =>
    verifySystemRelayTx(tx, refuseSmallOrderEd25519)
// An empty pool by usage: merges here are not held to the ceiling
Mempool.getUsage = async () => ({ count: 0, bytes: 0 })
const { default: Chain } = (await import("src/libs/blockchain/chain")) as { default: Record<string, unknown> }
const { getSharedState } = await import("@/utilities/sharedState")
const { CHAIN_ID, batchTx, key, recordOf, signedTransfer } = await import(
    "@/libs/l2ps/settlement/__fixtures__/settlementKit"
)
const admission = await import("@/libs/l2ps/settlement/admission")
// The block-apply lock the sweep of pooled batches deletes under.
const { syncLock } = await import("@/libs/blockchain/routines/Sync")
// The commit-lock mutex, which the round holds with the pool lock while it deletes pooled batches.
const roundState = await import("@/libs/consensus/v2/commitLock/roundState")
const { default: log } = (await import("@/utilities/logger")) as unknown as {
    default: { error: { mock: { calls: unknown[][] } }; warning: { mock: { calls: unknown[][] } } }
}

const validators = stubValidatorSet(GCR)
restoreForkConfigAfterEach()
beforeEach(() => admission.__resetSettlementProofChecks())

/** What the stubbed pool holds for any sender asked about, and how often it was read. */
const pool = { rows: [] as { type: string }[], reads: 0 }
const listPendingBySenders = Mempool.listPendingBySenders
beforeEach(() => {
    pool.rows = []
    pool.reads = 0
    Mempool.listPendingBySenders = (async () => {
        pool.reads++
        return pool.rows
    }) as unknown as typeof Mempool.listPendingBySenders
})
afterEach(() => {
    Mempool.listPendingBySenders = listPendingBySenders
})

const OS = 1_000_000_000n
const FEE = 3n * OS
const ALICE = key(1)
const BOB = key(2)
const NODE = key(200)
const PEER = key(201)
const LOW = "0x" + "00".repeat(31) + "01"

const saved = {
    chainId: getSharedState.chainId,
    networkFee: getSharedState.networkFee,
    rpcFee: getSharedState.rpcFee,
    additionalFee: getSharedState.additionalFee,
    feeDistribution: (getSharedState as any).feeDistribution,
}

beforeEach(() => {
    getSharedState.chainId = CHAIN_ID
    getSharedState.networkFee = 1
    getSharedState.rpcFee = 1
    getSharedState.additionalFee = 1
    ;(getSharedState as any).feeDistribution = {
        burnAddress: "0x" + "00".repeat(32),
        treasuryAddress: "0x" + "f7".repeat(32),
        networkFee: { burnPct: 50, treasuryPct: 50 },
        additionalFee: { burnPct: 50, treasuryPct: 50 },
        specialOps: { burnPct: 50, rpcPct: 25, treasuryPct: 25 },
    }
    validators.keys = [NODE.account]
    verifier.calls = 0
    verifier.throws = false
    verifier.held = null
    verifier.ahead = []
    tipAccountBalance = 0n
    tipAccountReads = []
})

afterEach(() => {
    Object.assign(getSharedState, {
        chainId: saved.chainId,
        networkFee: saved.networkFee,
        rpcFee: saved.rpcFee,
        additionalFee: saved.additionalFee,
    })
    ;(getSharedState as any).feeDistribution = saved.feeDistribution
    delete Chain.checkTxExists
})

const forks = (settlement: number | null) => mainnetForks({ l2psSettlement: settlement })

/** A proof the replaced verifier accepts, one it refuses, and one it cannot judge. */
const PROVEN = { verifies: true }
const JUNK = { protocol: "plonk", test: true }
const FAULT = { fault: true }

interface BatchOptions {
    from?: string
    fee?: bigint
    chainId?: number
    /** Alice's L2PS nonce: each one gives another statement. */
    nonce?: bigint
    proof?: object
}

const transfer = (opts: BatchOptions = {}) =>
    signedTransfer({
        from: ALICE,
        to: BOB.account,
        amount: 5n * OS,
        fee: opts.fee ?? FEE,
        nonce: opts.nonce ?? 1n,
        chainId: opts.chainId,
    })

/** A batch as the aggregator of `from` builds it. */
const batch = (opts: BatchOptions = {}) => {
    const record = recordOf([transfer(opts)])
    record.proof = { ...(opts.proof ?? PROVEN) }
    return batchTx(record, { from: opts.from ?? NODE.account })
}

describe("a peer's settlement batch in the merge", () => {
    it("is admitted from a validator staked at the tip", async () => {
        forks(0)
        expect(await verifyAdmissionEdits(batch())).toEqual({ ok: true })
        expect(validators.reads).toEqual([100])
    })

    it("is refused when a key outside the validator set signed it", async () => {
        forks(0)
        const verdict = await verifyAdmissionEdits(batch({ from: key(9).account }))
        expect(verdict).toEqual({
            ok: false,
            reason: "settlement batch is not signed by a validator staked at the tip",
        })
    })

    it("is refused when ordered under a key other than its signer's", async () => {
        forks(0)
        const tx = batch()
        tx.content.from_ed25519_address = LOW
        const verdict = await verifyAdmissionEdits(tx)
        expect(verdict).toEqual({
            ok: false,
            reason: "settlement batch is ordered under a key other than its signer's",
        })
    })

    it("is refused, not thrown on, when it has no address to order it by", async () => {
        forks(0)
        const tx = batch()
        delete tx.content.from_ed25519_address
        const verdict = await verifyAdmissionEdits(tx)
        expect(verdict).toEqual({
            ok: false,
            reason: "settlement batch has no sender address to order it by",
        })
    })

    it("is refused when a transfer's signature is bound to another chain", async () => {
        forks(0)
        const verdict = await verifyAdmissionEdits(batch({ chainId: CHAIN_ID + 1 }))
        expect(verdict.ok).toBe(false)
        expect(verdict.reason).toContain("signature does not verify")
    })

    it("is refused when a transfer pays less than the native transfer fee", async () => {
        forks(0)
        const verdict = await verifyAdmissionEdits(batch({ fee: FEE - 1n }))
        expect(verdict.ok).toBe(false)
        expect(verdict.reason).toContain("fee")
    })

    it("is refused when it carries no settlement record", async () => {
        forks(0)
        const verdict = await verifyAdmissionEdits(batchTx(undefined, { from: NODE.account }))
        expect(verdict).toEqual({ ok: false, reason: "l2psBatch carries no settlement record (old format)" })
    })

    it("is refused when its proof does not verify, its shape, fee and signatures notwithstanding", async () => {
        forks(0)
        const verdict = await verifyAdmissionEdits(batch({ proof: JUNK }))
        expect(verdict).toEqual({ ok: false, reason: "settlement proof does not verify" })
        expect(verifier.calls).toBe(1)
    })

    it("refuses, rather than admits, when the validator set cannot be read", async () => {
        forks(0)
        validators.fails = true
        const verdict = await verifyAdmissionEdits(batch())
        expect(verdict.ok).toBe(false)
        expect(verdict.reason).toContain("validator set")
    })

    it("has the validator set read once for the whole merge", async () => {
        forks(0)
        const reads = admissionReads()
        const txs = [batch(), batch(), batch()]
        await loadAdmissionReads(txs, reads)
        for (const tx of txs) expect(await verifyAdmissionEdits(tx, reads)).toEqual({ ok: true })
        expect(validators.reads).toEqual([100])
        expect(pool.reads).toBe(0)
    })

    describe("under l2psBatchSeats", () => {
        afterEach(() => {
            tipL2psNonces = null
            tipBalances = null
        })

        it("is refused when the tip already settled one of its transfers", async () => {
            mainnetForks({ l2psSettlement: 0, l2psBatchSeats: 0 })
            tipL2psNonces = { [ALICE.account]: 1 }
            const verdict = await verifyAdmissionEdits(batch({ nonce: 1n }))
            expect(verdict.ok).toBe(false)
            expect(verdict.reason).toContain("already settled")
            // Refused before its proof is checked
            expect(verifier.calls).toBe(0)
        })

        it("is admitted when its transfers are the signers' next ones", async () => {
            mainnetForks({ l2psSettlement: 0, l2psBatchSeats: 0 })
            tipL2psNonces = { [ALICE.account]: 1 }
            tipAccountBalance = 100n * OS
            expect(await verifyAdmissionEdits(batch({ nonce: 2n }))).toEqual({ ok: true })
        })

        it("is refused before its proof is checked when a signer cannot cover the batch", async () => {
            mainnetForks({ l2psSettlement: 0, l2psBatchSeats: 0 })
            tipL2psNonces = { [ALICE.account]: 1 }
            tipAccountBalance = 0n
            const verdict = await verifyAdmissionEdits(batch({ nonce: 2n }))
            expect(verdict.ok).toBe(false)
            expect(verdict.reason).toContain(`account ${ALICE.account} balance 0 does not cover`)
            expect(verifier.calls).toBe(0)
        })

        it("is admitted settled while the fork is dormant, as before", async () => {
            mainnetForks({ l2psSettlement: 0, l2psBatchSeats: null })
            tipL2psNonces = { [ALICE.account]: 1 }
            expect(await verifyAdmissionEdits(batch({ nonce: 1n }))).toEqual({ ok: true })
        })

        it("skips unchecked merged batches before settlement reads and runs cheap refusal once per checked batch", async () => {
            mainnetForks({
                l2psSettlement: 0,
                l2psBatchSeats: 0,
                gasFeeSeparation: 0,
                feeBinding: 0,
                uniformTxFee: 0,
            })
            tipL2psNonces = { [ALICE.account]: 0 }
            tipAccountBalance = 100n * OS
            const listPending = Mempool.listPendingSettlementBatches
            Mempool.listPendingSettlementBatches = (async () => []) as typeof Mempool.listPendingSettlementBatches
            const cheapSpy = spyOn(admission, "settlementCheapRefusal")
            try {
                const count = MAX + 5
                const txs = Array.from({ length: count }, (_, i) => {
                    const l2psUid = `subnet-${i}`
                    const record = recordOf([
                        signedTransfer({
                            from: ALICE,
                            to: BOB.account,
                            amount: 5n * OS,
                            fee: FEE,
                            nonce: 1n,
                            l2psUid,
                        }),
                    ])
                    record.proof = { ...PROVEN }
                    const tx = batchTx(record, { from: NODE.account, nonce: i + 1, l2psUid })
                    tx.content.transaction_fee = {
                        network_fee: 1_000_000_000,
                        rpc_fee: 1_000_000_000,
                        additional_fee: 1_000_000_000,
                        rpc_address: null,
                    }
                    return tx
                })
                const reads = admissionReads({ merge: true })
                await loadAdmissionReads(txs, reads)
                const verdicts = []
                for (const tx of txs) {
                    const verdict = await verifyAdmissionEdits(tx, reads)
                    verdicts.push(verdict)
                    if (verdict.ok) reads.acceptedBatch?.(tx)
                }

                expect(verdicts.slice(0, MAX)).toEqual(Array(MAX).fill({ ok: true }))
                expect(verdicts.slice(MAX)).toEqual(
                    Array(5).fill({
                        ok: false,
                        reason: `settlement proof was not checked: this merge carries more than ${MAX} settlement batches of its sender`,
                    }),
                )
                // Cheap refusal ran once for each checked batch and never for unchecked batches.
                expect(cheapSpy.mock.calls).toHaveLength(MAX)
                // L2PS nonce reads ran only for checked batches' subnets.
                const nonceSubnets = new Set(tipAccountReads.filter(r => r.uid !== "").map(r => r.uid))
                for (let i = 0; i < MAX; i++) expect(nonceSubnets.has(`subnet-${i}`)).toBe(true)
                for (let i = MAX; i < count; i++) expect(nonceSubnets.has(`subnet-${i}`)).toBe(false)
                // Tip fee balance read was cached per account across the merge.
                const feeReads = tipAccountReads.filter(r => r.uid === "" && r.accounts.includes(NODE.account))
                expect(feeReads).toHaveLength(1)
            } finally {
                cheapSpy.mockRestore()
                Mempool.listPendingSettlementBatches = listPending
            }
        })

        it("refuses a missing or zero batch fee before proof verification under fee forks and admits a paying batch", async () => {
            mainnetForks({
                l2psSettlement: 0,
                l2psBatchSeats: 0,
                gasFeeSeparation: 0,
                feeBinding: 0,
                uniformTxFee: 0,
            })
            tipL2psNonces = {}
            tipBalances = { [NODE.account]: 10n * OS, [ALICE.account]: 100n * OS }

            const omitted = batch({ nonce: 1n, proof: JUNK })
            delete omitted.content.transaction_fee
            const omittedVerdict = await verifyAdmissionEdits(omitted)
            expect(omittedVerdict.ok).toBe(false)
            expect(omittedVerdict.reason).toContain("transaction_fee")
            expect(verifier.calls).toBe(0)

            const zero = batch({ nonce: 2n, proof: JUNK })
            zero.content.transaction_fee = {
                network_fee: "0",
                rpc_fee: "0",
                additional_fee: "0",
                rpc_address: null,
            }
            const zeroVerdict = await verifyAdmissionEdits(zero)
            expect(zeroVerdict.ok).toBe(false)
            expect(zeroVerdict.reason).toContain("transaction_fee")
            expect(verifier.calls).toBe(0)

            const paying = batch({ nonce: 1n })
            paying.content.transaction_fee = {
                network_fee: String(1n * OS),
                rpc_fee: String(1n * OS),
                additional_fee: String(1n * OS),
                rpc_address: null,
            }
            expect(await verifyAdmissionEdits(paying)).toEqual({ ok: true })
            expect(verifier.calls).toBe(1)
        })

        it("charges nothing to merge peer buckets for zero-fee batches", async () => {
            mainnetForks({
                l2psSettlement: 0,
                l2psBatchSeats: 0,
                releasedTxSet: 0,
                blockCaps: 0,
                gasFeeSeparation: 0,
                feeBinding: 0,
                uniformTxFee: 0,
            })
            tipL2psNonces = {}
            tipBalances = { [NODE.account]: 100n * OS, [ALICE.account]: 100n * OS }
            const peerA = "0x" + "a1".repeat(32)
            const freeBatches = Array.from({ length: MAX }, (_, i) => {
                const tx = batch({ nonce: BigInt(i + 1), proof: JUNK })
                delete tx.content.transaction_fee
                return tx
            })
            const readsA = admissionReads({ merge: true, mergePeer: peerA })
            await loadAdmissionReads(freeBatches, readsA)
            for (const tx of freeBatches) {
                const verdict = await verifyAdmissionEdits(tx, readsA)
                expect(verdict.ok).toBe(false)
                expect(verdict.reason).toContain("transaction_fee")
            }
            expect(verifier.calls).toBe(0)

            const paying = batch({ nonce: 1n })
            paying.content.transaction_fee = {
                network_fee: String(1n * OS),
                rpc_fee: String(1n * OS),
                additional_fee: String(1n * OS),
                rpc_address: null,
            }
            const listPendingBatches = Mempool.listPendingSettlementBatches
            Mempool.listPendingSettlementBatches = async () => []
            try {
                const readsPay = admissionReads({ merge: true, mergePeer: peerA })
                await loadAdmissionReads([paying], readsPay)
                expect(await verifyAdmissionEdits(paying, readsPay)).toEqual({ ok: true })
                expect(verifier.calls).toBe(1)
            } finally {
                Mempool.listPendingSettlementBatches = listPendingBatches
            }
        })

        describe("with a batch that carries gcr_edits, under the fee forks", () => {
            const NO_EDITS = "l2psBatch transactions carry no gcr_edits"
            const PAID = {
                network_fee: String(1n * OS),
                rpc_fee: String(1n * OS),
                additional_fee: String(1n * OS),
                rpc_address: null,
            }
            const ZERO = { network_fee: "0", rpc_fee: "0", additional_fee: "0", rpc_address: null }
            const peerA = "0x" + "a1".repeat(32)
            /** A batch whose proof does not verify, with `edits` and `fee` (none when undefined). */
            const carrying = (nonce: bigint, edits: unknown, fee?: object) => {
                const tx = batch({ nonce, proof: JUNK })
                if (fee) tx.content.transaction_fee = fee
                else delete tx.content.transaction_fee
                tx.content.gcr_edits = edits
                return tx
            }
            let listPendingBatches: typeof Mempool.listPendingSettlementBatches
            beforeEach(() => {
                mainnetForks({
                    l2psSettlement: 0,
                    l2psBatchSeats: 0,
                    releasedTxSet: 0,
                    blockCaps: 0,
                    gasFeeSeparation: 0,
                    feeBinding: 0,
                    uniformTxFee: 0,
                })
                tipL2psNonces = {}
                tipBalances = { [NODE.account]: 10n * OS, [ALICE.account]: 100n * OS }
                listPendingBatches = Mempool.listPendingSettlementBatches
                Mempool.listPendingSettlementBatches = async () => []
            })
            afterEach(() => {
                Mempool.listPendingSettlementBatches = listPendingBatches
            })

            it("refuses it before its fee or proof is read, at intake, in a peer's merge, at the producer's insert and in the re-judge of pooled batches", async () => {
                const replay = [{ type: "work-attempt", attemptClass: "replay" }]
                // Pool admission refuses a Work edit while atomicWork is dormant, before the batch rules
                const DORMANT = { ok: false, reason: WORK_DORMANT_REFUSAL }
                for (const fee of [undefined, ZERO]) {
                    expect(await verifyAdmissionEdits(carrying(1n, replay, fee))).toEqual(DORMANT)
                    const merged = [carrying(2n, replay, fee), carrying(3n, replay, fee)]
                    const reads = admissionReads({ merge: true, mergePeer: peerA })
                    await loadAdmissionReads(merged, reads)
                    for (const tx of merged) {
                        expect(await verifyAdmissionEdits(tx, reads)).toEqual(DORMANT)
                    }
                    expect(await settlementBatchRefusal(carrying(4n, replay, fee))).toBe(NO_EDITS)
                    expect(
                        await settlementBatchRefusal(carrying(5n, replay, fee), admissionReads({ lockedCandidate: true })),
                    ).toBe(NO_EDITS)
                }
                expect(verifier.calls).toBe(0)
            })

            it("refuses it alone, without ending the merge, when its gcr_edits are not a list of edits", async () => {
                const paying = batch({ nonce: 1n })
                paying.content.transaction_fee = PAID
                const malformed = [{}, "x", 5, [null]].map((edits, i) => carrying(BigInt(2 + i), edits, PAID))
                const reads = admissionReads({ merge: true, mergePeer: peerA })
                await loadAdmissionReads([paying, ...malformed], reads)
                expect(await verifyAdmissionEdits(paying, reads)).toEqual({ ok: true })
                for (const tx of malformed) {
                    expect((await verifyAdmissionEdits(tx, reads)).ok).toBe(false)
                    expect(await settlementBatchRefusal(tx, admissionReads({ lockedCandidate: true }))).toBe(NO_EDITS)
                }
                expect(verifier.calls).toBe(1)
            })

            it("is refused before any proof check by settlement admission and the check of a pooled batch called directly, with l2psBatchSeats dormant", async () => {
                mainnetForks({ l2psSettlement: 0, releasedTxSet: 0, blockCaps: 0, gasFeeSeparation: 0, feeBinding: 0, uniformTxFee: 0 })
                const replay = [{ type: "work-attempt", attemptClass: "replay" }]
                const staked = new Set([NODE.account])
                const cases: [ReturnType<typeof carrying>, string][] = [
                    [carrying(1n, undefined), "l2psBatch transaction carries no transaction_fee"],
                    [carrying(2n, undefined, ZERO), "transaction_fee.network_fee mismatch"],
                    [carrying(3n, replay), NO_EDITS],
                    [carrying(4n, replay, ZERO), NO_EDITS],
                ]
                for (const [tx, reason] of cases) {
                    for (const context of [{ tip: 100 }, { tip: 100, mergeUnchecked: new Set<string>(), mergePeer: peerA }]) {
                        expect(await admission.settlementAdmissionRefusal(tx, staked, context)).toContain(reason)
                    }
                    expect(await admission.pooledProofRefusal(tx, 100)).toContain(reason)
                }
                expect(verifier.calls).toBe(0)
                // A batch that pays the network's fee goes on to its proof check.
                const paying = carrying(5n, undefined, PAID)
                expect(await admission.settlementAdmissionRefusal(paying, staked, { tip: 100 })).toBe("settlement proof does not verify")
                expect(await admission.pooledProofRefusal(carrying(6n, undefined, PAID), 100)).toBe("settlement proof does not verify")
                expect(verifier.calls).toBe(2)
            })
        })
    })

    it("is admitted from any key, without a validator read, while the fork is dormant", async () => {
        forks(null)
        expect(await verifyAdmissionEdits(batch({ from: key(9).account }))).toEqual({ ok: true })
        expect(validators.reads).toEqual([])
    })
})

describe("the producer's own settlement batch", () => {
    const pooled = "the batch reached the duplicate lookup"

    beforeEach(() => {
        Chain.checkTxExists = async () => {
            throw new Error(pooled)
        }
    })

    it("is refused by the verdict a peer's merge would give it", async () => {
        forks(0)
        const out = await Mempool.addTransaction({ ...batch({ from: key(9).account }), reference_block: 100 })
        expect(out).toEqual({
            confirmationBlock: null,
            error: "settlement batch is not signed by a validator staked at the tip",
        })
    })

    it("is refused when the validator set cannot be read", async () => {
        forks(0)
        validators.fails = true
        const out = await Mempool.addTransaction({ ...batch(), reference_block: 100 })
        expect(out.confirmationBlock).toBeNull()
        expect(out.error).toContain("settlement batch could not be checked")
    })

    it("is refused before the pool when its proof does not verify", async () => {
        forks(0)
        const out = await Mempool.addTransaction({ ...batch({ proof: JUNK }), reference_block: 100 })
        expect(out).toEqual({ confirmationBlock: null, error: "settlement proof does not verify" })
        expect(verifier.calls).toBe(1)
    })

    it("goes on to the pool when a peer's merge would admit it", async () => {
        forks(0)
        await expect(Mempool.addTransaction({ ...batch(), reference_block: 100 })).rejects.toThrow(pooled)
    })

    it("goes on to the pool from any key while the fork is dormant", async () => {
        forks(null)
        await expect(
            Mempool.addTransaction({ ...batch({ from: key(9).account }), reference_block: 100 }),
        ).rejects.toThrow(pooled)
        expect(validators.reads).toEqual([])
    })
})

describe("the proof check of a settlement batch", () => {
    const UNVERIFIED = { ok: false, reason: "settlement proof does not verify" }
    const SENDER_SPENT = {
        ok: false,
        reason: `settlement proof was not checked: this sender's batches started ${MAX} proof checks at this height`,
    }
    const LIST_FULL = {
        ok: false,
        reason: `settlement proof was not checked: the released list holds more settlement batches than a block takes (${MAX})`,
    }

    /** `count` batches of NODE, each with another statement, from Alice's nonce `first` on. */
    const distinct = (count: number, first: bigint, opts: BatchOptions = {}) =>
        Array.from({ length: count }, (_, i) => batch({ ...opts, nonce: first + BigInt(i) }))

    /** A member's merge of `txs` from an empty verdict table: the hashes it admits, sorted. */
    const merge = async (txs: ReturnType<typeof batch>[], reads = admissionReads()) => {
        admission.__resetSettlementProofChecks()
        await loadAdmissionReads(txs, reads)
        const admitted: string[] = []
        for (const tx of txs) if ((await verifyAdmissionEdits(tx, reads)).ok) admitted.push(tx.hash)
        return admitted.sort()
    }

    it("refuses on this node only, without throwing, when the verifier cannot judge, and judges again later", async () => {
        forks(0)
        verifier.throws = true
        const tx = batch()
        const fault = "settlement proof could not be checked on this node: bn128 curve unavailable"
        expect(await verifyAdmissionEdits(tx)).toEqual({ ok: false, reason: fault })
        expect(log.error.mock.calls.flat().join("\n")).toContain("bn128 curve unavailable")
        const own = await Mempool.addTransaction({ ...batch({ nonce: 2n }), reference_block: 100 })
        expect(own).toEqual({ confirmationBlock: null, error: fault })
        verifier.throws = false
        expect(await verifyAdmissionEdits(tx)).toEqual({ ok: true })
        expect(verifier.calls).toBe(3)
    })

    /** The reads of this node's own merge of its peers' replies, as Mempool.receive makes them. */
    const ownMerge = () => admissionReads({ merge: true })
    /** The reads of a merge request handleMempool took from PEER. */
    const peerRequest = () => admissionReads({ merge: true, mergePeer: PEER.account })
    /** `judge`'s result with a clock that moves a second at each read, so the peer buckets hold a check for every batch ranked. */
    const refilling = async <T>(judge: () => Promise<T>): Promise<T> => {
        let now = 0
        const clock = spyOn(performance, "now").mockImplementation(() => (now += 1_000))
        try {
            return await judge()
        } finally {
            clock.mockRestore()
        }
    }
    const MERGE_PAST = {
        ok: false,
        reason: `settlement proof was not checked: this merge carries more than ${MAX} settlement batches of its sender`,
    }

    it(`gives two members the same batches when a merge carries ${MAX + 1} valid batches of one sender in opposite orders`, async () => {
        forks(0)
        const txs = distinct(MAX + 1, 1n)
        const first = await merge(txs, ownMerge())
        const second = await merge([...txs].reverse(), ownMerge())
        expect(first).toEqual(txs.slice(0, MAX).map(tx => tx.hash).sort())
        expect(second).toEqual(first)
        expect(verifier.calls).toBe(2 * MAX)
        // The node's own merge counts its checks for the sender at this height, as intake does.
        expect(await verifyAdmissionEdits(batch({ nonce: 500n }))).toEqual(SENDER_SPENT)
        // A peer's merge request takes its checks from the peer buckets instead.
        expect(await refilling(() => merge(txs, peerRequest()))).toEqual(first)
        expect(await verifyAdmissionEdits(batch({ nonce: 500n }))).toEqual({ ok: true })
    })

    it("gives two members the same batches when a merge carries one sender's failing batches and another sender's batch in opposite orders", async () => {
        forks(0)
        validators.keys = [NODE.account, PEER.account]
        const txs = [...distinct(MAX + 5, 1n, { proof: JUNK }), batch({ from: PEER.account, nonce: 1000n })]
        const first = await merge(txs, ownMerge())
        const second = await merge([...txs].reverse(), ownMerge())
        expect(first).toEqual([txs[MAX + 5].hash])
        expect(second).toEqual(first)
        // Each merge checks one of the failing sender's batches: the rest are refused unchecked once it fails.
        expect(verifier.calls).toBe(2 * 2)
    })

    it(`checks in a peer's merge request the first ${MAX} batches of a sender by nonce and hash, whatever the sender's checks or verdicts at this height`, async () => {
        forks(0)
        const txs = distinct(MAX + 1, 1n)
        // At intake the sender's checks are spent, and the last batch is judged valid.
        expect(await verifyAdmissionEdits(txs[MAX])).toEqual({ ok: true })
        for (const tx of distinct(MAX - 1, 100n)) await verifyAdmissionEdits(tx)
        expect(await verifyAdmissionEdits(batch({ nonce: 500n }))).toEqual(SENDER_SPENT)
        const reads = peerRequest()
        const merged = [...txs].reverse()
        await loadAdmissionReads(merged, reads)
        const verdicts = new Map<string, unknown>()
        await refilling(async () => {
            for (const tx of merged) verdicts.set(tx.hash, await verifyAdmissionEdits(tx, reads))
        })
        expect(txs.slice(0, MAX).map(tx => verdicts.get(tx.hash))).toEqual(Array(MAX).fill({ ok: true }))
        expect(verdicts.get(txs[MAX].hash)).toEqual(MERGE_PAST)
        expect(verifier.calls).toBe(2 * MAX)
    })

    it("ranks a sender's batches as one sender whether its key is written with 0x or not", async () => {
        forks(0)
        const txs = distinct(MAX, 1n)
        // Arrives first, ranks last: a later transaction nonce, under the key without 0x.
        const unprefixed = batch({ from: NODE.account.slice(2), nonce: 100n })
        expect(await merge([unprefixed, ...txs], ownMerge())).toEqual(txs.map(tx => tx.hash).sort())
        expect(verifier.calls).toBe(MAX)
    })

    it("gives a member that merges what another admitted at intake the same batches", async () => {
        forks(0)
        const txs = distinct(MAX + 1, 1n)
        const intake: string[] = []
        for (const tx of txs) if ((await verifyAdmissionEdits(tx)).ok) intake.push(tx.hash)
        expect(intake).toHaveLength(MAX)
        const pooled = txs.filter(tx => intake.includes(tx.hash))
        expect(await merge(pooled, ownMerge())).toEqual([...intake].sort())
    })

    it(`starts at most ${MAX} proof checks for one sender's batches at a height, and keeps no verdict past them`, async () => {
        forks(0)
        const txs = distinct(MAX + 5, 1n)
        const verdicts = []
        for (const tx of txs) verdicts.push(await verifyAdmissionEdits(tx))
        expect(verifier.calls).toBe(MAX)
        expect(verdicts.slice(0, MAX)).toEqual(Array(MAX).fill({ ok: true }))
        expect(verdicts.slice(MAX)).toEqual(Array(5).fill(SENDER_SPENT))
        chainTip.height = 101
        for (const tx of txs.slice(MAX)) expect(await verifyAdmissionEdits(tx)).toEqual({ ok: true })
        expect(verifier.calls).toBe(MAX + 5)
    })

    it("counts a proof check that cannot judge like one that does", async () => {
        forks(0)
        const txs = distinct(MAX + 1, 1n, { proof: FAULT })
        for (const tx of txs.slice(0, MAX)) {
            expect((await verifyAdmissionEdits(tx)).reason).toContain("could not be checked on this node")
        }
        expect(await verifyAdmissionEdits(batch({ nonce: 500n }))).toEqual(SENDER_SPENT)
        expect(verifier.calls).toBe(MAX)
    })

    it(`checks a released list's batches whatever their sender's checks, up to ${MAX} new checks per list`, async () => {
        forks(0)
        for (const tx of distinct(MAX, 1n)) await verifyAdmissionEdits(tx)
        const listed = distinct(MAX + 1, 100n)
        expect(await verifyAdmissionEdits(listed[0])).toEqual(SENDER_SPENT)
        const reads = admissionReads({ listChecks: { started: 0 } })
        await loadAdmissionReads(listed, reads)
        const verdicts = []
        for (const tx of listed) verdicts.push(await verifyAdmissionEdits(tx, reads))
        expect(verdicts.slice(0, MAX)).toEqual(Array(MAX).fill({ ok: true }))
        expect(verdicts[MAX]).toEqual(LIST_FULL)
        expect(verifier.calls).toBe(2 * MAX)
        // Another list has its own checks; a verdict made at this height costs it none.
        expect(await verifyAdmissionEdits(listed[MAX], admissionReads({ listChecks: { started: 0 } }))).toEqual({
            ok: true,
        })
        expect(await verifyAdmissionEdits(listed[0], admissionReads({ listChecks: { started: MAX } }))).toEqual({
            ok: true,
        })
        expect(verifier.calls).toBe(2 * MAX + 1)
    })

    it("is made, and the pool is not read, whatever the sender already holds pooled", async () => {
        forks(0)
        pool.rows = Array(40).fill({ type: "l2psBatch" })
        const txs = [...distinct(2, 1n), batch({ nonce: 3n, proof: JUNK })]
        expect(await merge(txs)).toEqual([txs[0].hash, txs[1].hash].sort())
        expect(verifier.calls).toBe(3)
        expect(pool.reads).toBe(0)
    })

    it("keeps a verdict for the height it was made at", async () => {
        forks(0)
        const tx = batch({ proof: JUNK })
        expect(await verifyAdmissionEdits(tx)).toEqual(UNVERIFIED)
        expect(await verifyAdmissionEdits(tx)).toEqual(UNVERIFIED)
        expect(verifier.calls).toBe(1)
        chainTip.height = 101
        expect(await verifyAdmissionEdits(tx)).toEqual(UNVERIFIED)
        expect(verifier.calls).toBe(2)
    })

    it(`checks a sender's new batch at the tip a rollback returns to, whatever its ${MAX} checks at the higher tip`, async () => {
        forks(0)
        chainTip.height = 101
        for (const tx of distinct(MAX, 1n)) expect(await verifyAdmissionEdits(tx)).toEqual({ ok: true })
        expect(await verifyAdmissionEdits(batch({ nonce: 500n }))).toEqual(SENDER_SPENT)
        chainTip.height = 100
        expect(await verifyAdmissionEdits(batch({ nonce: 501n }))).toEqual({ ok: true })
        expect(verifier.calls).toBe(MAX + 1)
    })

    describe("across a tip change", () => {
        const STALE = {
            ok: false,
            reason: "settlement proof was not checked: the tip moved while the batch was judged; send it again",
        }
        /** Reads that took the tip while it was `height`, as a merge or check that started then holds them. */
        const readsAt = async (height: number) => {
            const live = chainTip.height
            chainTip.height = height
            const reads = admissionReads()
            await reads.state()
            chainTip.height = live
            return reads
        }

        it(`(a) refuses unchecked a batch judged at a tip below the live one, and leaves the sender's ${MAX} checks and the verdicts at the live tip as they were`, async () => {
            forks(0)
            const judged = distinct(MAX, 1n)
            for (const tx of judged) expect(await verifyAdmissionEdits(tx)).toEqual({ ok: true })
            expect(await verifyAdmissionEdits(batch({ nonce: 500n }), await readsAt(99))).toEqual(STALE)
            expect(verifier.calls).toBe(MAX)
            expect(await verifyAdmissionEdits(batch({ nonce: 501n }))).toEqual(SENDER_SPENT)
            expect(await verifyAdmissionEdits(judged[0])).toEqual({ ok: true })
            expect(verifier.calls).toBe(MAX)
        })

        it("(b) starts a new table for the tip a rollback lowers the live tip to: the sender's checks start from 0", async () => {
            forks(0)
            for (const tx of distinct(MAX, 1n)) await verifyAdmissionEdits(tx)
            expect(await verifyAdmissionEdits(batch({ nonce: 500n }))).toEqual(SENDER_SPENT)
            chainTip.height = 99
            const verdicts = []
            for (const tx of distinct(MAX + 1, 600n)) verdicts.push(await verifyAdmissionEdits(tx))
            expect(verdicts.slice(0, MAX)).toEqual(Array(MAX).fill({ ok: true }))
            expect(verdicts[MAX]).toEqual(SENDER_SPENT)
            expect(verifier.calls).toBe(2 * MAX)
        })

        it("(c) refuses unchecked a batch judged at the higher tip a rollback left, and leaves the table at the live tip as it was", async () => {
            forks(0)
            const stale = await readsAt(100)
            chainTip.height = 99
            const judged = distinct(MAX, 1n)
            for (const tx of judged) expect(await verifyAdmissionEdits(tx)).toEqual({ ok: true })
            expect(await verifyAdmissionEdits(batch({ nonce: 500n }), stale)).toEqual(STALE)
            expect(verifier.calls).toBe(MAX)
            expect(await verifyAdmissionEdits(batch({ nonce: 501n }))).toEqual(SENDER_SPENT)
            expect(await verifyAdmissionEdits(judged[0])).toEqual({ ok: true })
            expect(verifier.calls).toBe(MAX)
        })

        it("(d) starts a new table when the live tip moves to a new height", async () => {
            forks(0)
            const judged = distinct(MAX, 1n)
            for (const tx of judged) await verifyAdmissionEdits(tx)
            chainTip.height = 101
            expect(await verifyAdmissionEdits(batch({ nonce: 500n }))).toEqual({ ok: true })
            expect(await verifyAdmissionEdits(judged[0])).toEqual({ ok: true })
            expect(verifier.calls).toBe(MAX + 2)
        })

        describe("in a block sync applies", () => {
            const block = stubBlockApply(HandleGCR)

            it("(f) applies a valid batch of block 51 on its own proof check while the live tip is 100, and leaves admission's table as it was", async () => {
                forks(0)
                const judged = distinct(MAX, 100n)
                for (const tx of judged) await verifyAdmissionEdits(tx)
                // The batch's accounts, and the burn and treasury accounts its fees are shared to.
                for (const account of [ALICE.account, BOB.account, NODE.account, "0x" + "00".repeat(32), "0x" + "f7".repeat(32)]) {
                    block.caches.accounts.set(account, { pubkey: account, balance: 100n * OS, nonce: 0 } as any)
                }
                const tx = { ...batch(), blockNumber: 51 }
                // As Sync applies a block (applyVerifiedBlock, applyBlockEdits): the block's clock, deferred.
                const out = await HandleGCR.applyTransactions([tx as any], false, { height: 51, timestampSec: 1 }, { defer: true })
                expect(out.failedTxs).toEqual([])
                expect(out.successfulTxs).toEqual([tx.hash])
                expect(verifier.calls).toBe(MAX + 1)
                expect(await verifyAdmissionEdits(batch({ nonce: 500n }))).toEqual(SENDER_SPENT)
                expect(await verifyAdmissionEdits(judged[0])).toEqual({ ok: true })
                expect(verifier.calls).toBe(MAX + 1)
            })
        })
    })

    describe("in the merge requests of one peer", () => {
        /** The bucket of all peers. */
        const PER_SECOND = admission.MERGE_PEER_CHECKS_PER_SECOND
        const BURST = admission.MERGE_PEER_CHECKS_BURST
        /** Each peer's own bucket: a quarter of the bucket of all peers. */
        const PEER_PER_SECOND = PER_SECOND / admission.MERGE_PEER_SHARE
        const PEER_BURST = BURST / admission.MERGE_PEER_SHARE
        const PEER_SPENT = {
            ok: false,
            reason: `settlement proof was not checked: merges start at most ${PEER_PER_SECOND} proof checks a second for each peer and ${PER_SECOND} for all peers; retry later`,
        }
        const A = "0x" + "a1".repeat(32)
        const B = "0x" + "b2".repeat(32)
        const C = "0x" + "c3".repeat(32)
        const D = "0x" + "d4".repeat(32)
        const E = "0x" + "e5".repeat(32)
        const F = "0x" + "f6".repeat(32)
        const G = "0x" + "17".repeat(32)
        const H = "0x" + "28".repeat(32)
        const I = "0x" + "39".repeat(32)
        const RESERVED = admission.MERGE_PEER_RESERVED
        const SHARED = BURST - RESERVED
        /**
         * The schedule settlement admission runs on: `releasedTxSet` active with
         * it, so members forge from the secretary's released list.
         */
        const released = () => mainnetForks({ l2psSettlement: 0, releasedTxSet: 0, blockCaps: 0 })
        /** The monotonic clock admission reads, in milliseconds. */
        let clock: ReturnType<typeof spyOn>
        let now = 0
        beforeEach(() => {
            now = 5_000
            clock = spyOn(performance, "now").mockImplementation(() => now)
        })
        afterEach(() => clock.mockRestore())

        /** One merge request handleMempool took from `peer`: each tx's verdict. */
        const request = async (peer: string, txs: ReturnType<typeof batch>[]) => {
            const reads = admissionReads({ merge: true, mergePeer: peer })
            await loadAdmissionReads(txs, reads)
            const verdicts = []
            for (const tx of txs) verdicts.push(await verifyAdmissionEdits(tx, reads))
            return verdicts
        }
        /** `peer`'s merge requests of MAX of `txs` each: every tx's verdict. */
        const requests = async (peer: string, txs: ReturnType<typeof batch>[]) => {
            const verdicts = []
            for (let i = 0; i < txs.length; i += MAX) verdicts.push(...(await request(peer, txs.slice(i, i + MAX))))
            return verdicts
        }
        /** `peer`'s requests start `count` checks of new batches whose proofs verify, from Alice's nonce `first` on. */
        const spend = async (peer: string, count: number, first: bigint) =>
            expect(await requests(peer, distinct(count, first))).toEqual(Array(count).fill({ ok: true }))

        it(`holds ${MAX} checks in the bucket of all peers, refilled at ${MAX} a second, and a quarter of that in a peer's`, () => {
            expect(PER_SECOND).toBe(MAX)
            expect(BURST).toBe(MAX)
            expect(PEER_PER_SECOND).toBe(5)
            expect(PEER_BURST).toBe(5)
        })

        it("refuses a peer's further new checks, retryably, past its own bucket, which refills per second", async () => {
            released()
            await spend(A, PEER_BURST, 1n)
            expect(verifier.calls).toBe(PEER_BURST)
            const [next] = distinct(1, 1000n)
            expect(await request(A, [next])).toEqual([PEER_SPENT])
            // The refusal is not kept: the batch is judged again when it comes back.
            expect(await request(A, [next])).toEqual([PEER_SPENT])
            expect(verifier.calls).toBe(PEER_BURST)
            // A second later the peer's bucket holds PEER_PER_SECOND checks again.
            now += 1_000
            const refilled = distinct(PEER_PER_SECOND + 1, 2000n)
            for (const tx of refilled.slice(0, PEER_PER_SECOND)) expect(await request(A, [tx])).toEqual([{ ok: true }])
            expect(await request(A, [refilled[PEER_PER_SECOND]])).toEqual([PEER_SPENT])
            expect(verifier.calls).toBe(PEER_BURST + PEER_PER_SECOND)
        })

        it("leaves a second peer its full bucket, and the bucket of all peers checks to spare, once one peer has spent its own", async () => {
            released()
            await spend(A, PEER_BURST, 1n)
            expect(await request(A, distinct(1, 1000n))).toEqual([PEER_SPENT])
            await spend(B, PEER_BURST, 2000n)
            expect(await request(B, distinct(1, 3000n))).toEqual([PEER_SPENT])
            expect(verifier.calls).toBe(2 * PEER_BURST)
            // The bucket of all peers still holds checks for a third peer.
            expect(await request(C, distinct(1, 4000n))).toEqual([{ ok: true }])
            expect(verifier.calls).toBe(2 * PEER_BURST + 1)
        })

        it("keeps a reserved per-peer share of the all-peers bucket when other peers spend the shared slice", async () => {
            released()
            // Three peers spend the shared slice (15 checks), leaving RESERVED (5) for peers with an unused reserved check.
            for (const [p, peer] of [A, B, C].entries()) await spend(peer, PEER_BURST, BigInt(1 + 100 * p))
            expect(verifier.calls).toBe(SHARED)
            // D gets its reserved check, then is refused past it while the remaining reserved tokens stay for other peers.
            expect(await request(D, distinct(2, 1000n))).toEqual([{ ok: true }, PEER_SPENT])
            // Fresh peers E, F, G, H each get their reserved check from the remaining reserved tokens.
            for (const [p, peer] of [E, F, G, H].entries()) {
                expect(await request(peer, distinct(1, BigInt(2000 + 100 * p)))).toEqual([{ ok: true }])
            }
            expect(verifier.calls).toBe(BURST)
            // Once all BURST checks are spent, a further peer is refused.
            expect(await request(I, distinct(1, 3000n))).toEqual([PEER_SPENT])
            expect(verifier.calls).toBe(BURST)
            // A second later the bucket of all peers holds PER_SECOND checks, which peers take within their own.
            now += 1_000
            const refilled = distinct(SHARED + RESERVED + 1, 4000n)
            for (const [i, tx] of refilled.slice(0, SHARED).entries()) {
                expect(await request([A, B, C][i % 3], [tx])).toEqual([{ ok: true }])
            }
            for (const [i, tx] of refilled.slice(SHARED, BURST).entries()) {
                expect(await request([D, E, F, G, H][i], [tx])).toEqual([{ ok: true }])
            }
            expect(await request(I, [refilled[BURST]])).toEqual([PEER_SPENT])
            expect(verifier.calls).toBe(BURST + PER_SECOND)
        })

        it("keeps a peer's reserved check only while fewer than the all-peers rate over the per-peer reserved rate of peers spend theirs every second", async () => {
            released()
            const LIMIT = PER_SECOND / admission.MERGE_PEER_RESERVED_PER_PEER
            const peers = Array.from({ length: LIMIT }, (_, i) => "0x" + (i + 1).toString(16).padStart(2, "0").repeat(32))
            const other = "0x" + "ee".repeat(32)
            let nonce = 1n
            for (const spending of [LIMIT - 1, LIMIT]) {
                admission.__resetSettlementProofChecks()
                const verdicts = []
                for (let second = 0; second < 3; second++) {
                    for (const peer of peers.slice(0, spending)) expect(await request(peer, distinct(1, nonce++))).toEqual([{ ok: true }])
                    verdicts.push(...(await request(other, distinct(1, nonce++))))
                    now += 1_000
                }
                expect(verdicts).toEqual(Array(3).fill(spending < LIMIT ? { ok: true } : PEER_SPENT))
            }
        })

        it("takes nothing from a peer's own bucket for a check refused because the bucket of all peers is spent", async () => {
            released()
            // Three peers spend the shared slice and five peers spend the reserved tokens.
            for (const [p, peer] of [A, B, C].entries()) await spend(peer, PEER_BURST, BigInt(1 + 100 * p))
            for (const [p, peer] of [D, E, F, G, H].entries()) await spend(peer, 1, BigInt(500 + 100 * p))
            // A fresh peer's request of 13 new valid batches starts no check.
            expect(await request(I, distinct(13, 1000n))).toEqual(Array(13).fill(PEER_SPENT))
            expect(verifier.calls).toBe(BURST)
            // Once the bucket of all peers holds one check, the peer's next new batch is checked on its reserved check.
            now += 1_000 / PER_SECOND
            expect(await request(I, distinct(1, 2000n))).toEqual([{ ok: true }])
            expect(verifier.calls).toBe(BURST + 1)
            // Its own bucket is still full once refilled: when the shared slice holds a peer's bucket of
            // checks above the reserve, the peer starts that many, and is refused past them.
            now += (1_000 * (RESERVED + PEER_BURST)) / PER_SECOND
            const later = distinct(PEER_BURST + 1, 3000n)
            expect(await requests(I, later)).toEqual([...Array(PEER_BURST).fill({ ok: true }), PEER_SPENT])
            expect(verifier.calls).toBe(BURST + 1 + PEER_BURST)
        })

        it("takes nothing from the bucket of all peers for a check refused because the peer's own bucket is spent", async () => {
            released()
            await spend(A, PEER_BURST, 1n)
            // The peer's requests of new batches past its own bucket are refused, however often it sends them.
            const refused = distinct(MAX, 1000n)
            for (let attempt = 0; attempt < BURST / MAX; attempt++) {
                expect(await request(A, refused)).toEqual(Array(MAX).fill(PEER_SPENT))
            }
            expect(verifier.calls).toBe(PEER_BURST)
            // The other peers take every check the bucket of all peers still holds, and no more.
            for (const [p, peer] of [B, C].entries()) await spend(peer, PEER_BURST, BigInt(2000 + 100 * p))
            for (const [p, peer] of [D, E, F, G, H].entries()) await spend(peer, 1, BigInt(2500 + 100 * p))
            expect(verifier.calls).toBe(BURST)
            expect(await request(I, distinct(1, 3500n))).toEqual([PEER_SPENT])
        })

        it("refuses a peer past its own bucket while the bucket of all peers holds checks, whichever case its key is written in", async () => {
            released()
            await spend(A, PEER_BURST, 1n)
            // A tenth of a second later A's own bucket holds half a check.
            now += 100
            const [next, other] = distinct(2, 3000n)
            // Written in another case, the same peer has the same bucket.
            expect(await request(A.toUpperCase().replace("0X", "0x"), [next])).toEqual([PEER_SPENT])
            expect(await request(A, [next])).toEqual([PEER_SPENT])
            expect(verifier.calls).toBe(PEER_BURST)
            expect(await request(B, [other])).toEqual([{ ok: true }])
            expect(verifier.calls).toBe(PEER_BURST + 1)
            // Another tenth of a second later it holds one.
            now += 100
            expect(await request(A, [next])).toEqual([{ ok: true }])
            expect(verifier.calls).toBe(PEER_BURST + 2)
        })

        it("costs the bucket nothing for a batch already judged at this tip, or left unchecked as not ranked", async () => {
            released()
            // The failing proof is another sender's: a sender's failed proof fences its own new batches.
            validators.keys = [NODE.account, PEER.account]
            const judged = [...distinct(MAX - 1, 1n), batch({ from: PEER.account, nonce: 100n, proof: JUNK })]
            // Judged at intake, on the senders' checks at this tip.
            const verdicts = []
            for (const tx of judged) verdicts.push(await verifyAdmissionEdits(tx))
            expect(verifier.calls).toBe(MAX)
            // Re-sent many times, by the peer whose bucket is then spent in full.
            for (let attempt = 0; attempt < 3; attempt++) expect(await request(A, judged)).toEqual(verdicts)
            const past = await request(A, distinct(MAX + 1, 300n))
            expect(past).toEqual([
                ...Array(PEER_BURST).fill({ ok: true }),
                ...Array(MAX - PEER_BURST).fill(PEER_SPENT),
                {
                    ok: false,
                    reason: `settlement proof was not checked: this merge carries more than ${MAX} settlement batches of its sender`,
                },
            ])
            expect(verifier.calls).toBe(MAX + PEER_BURST)
        })

        it("starts one failing proof check of a sender at a height, however many requests carry its batches at once, and takes nothing from the buckets past it", async () => {
            released()
            const SENDER_FAILED = {
                ok: false,
                reason: "settlement proof was not checked: a proof of this sender's failed at this height",
            }
            const held: (() => void)[] = []
            verifier.held = held
            const failing = (first: bigint) => distinct(PEER_BURST, first, { proof: JUNK })
            const first = request(A, failing(100n))
            while (held.length === 0) await new Promise(resolve => setTimeout(resolve, 1))
            // While that check runs, three more peers send new batches of the same sender at once.
            const more = [B, C, D].map((peer, p) => request(peer, failing(BigInt(200 + 100 * p))))
            await new Promise(resolve => setTimeout(resolve, 50))
            expect(held).toHaveLength(1)
            held[0]()
            const verdicts = [...(await first), ...(await Promise.all(more)).flat()]
            expect(verdicts[0]).toEqual(UNVERIFIED)
            expect(verdicts.slice(1)).toEqual(Array(4 * PEER_BURST - 1).fill(SENDER_FAILED))
            expect(verifier.calls).toBe(1)
            // At the next height the sender's new batches are checked again: A's bucket gave one check, B's none.
            verifier.held = null
            chainTip.height = 101
            const next = distinct(PEER_BURST, 1000n)
            expect(await request(A, next)).toEqual([...Array(PEER_BURST - 1).fill({ ok: true }), PEER_SPENT])
            await spend(B, PEER_BURST, 2000n)
            expect(verifier.calls).toBe(1 + (PEER_BURST - 1) + PEER_BURST)
        })

        it("never refuses a peer within its own rate: the same batches over quick failed attempts at a tip, then its bucket's worth of new ones every second", async () => {
            released()
            const first = distinct(PEER_BURST, 1n)
            for (let attempt = 0; attempt < 50; attempt++) {
                expect(await request(A, first)).toEqual(Array(PEER_BURST).fill({ ok: true }))
                now += 10
            }
            expect(verifier.calls).toBe(PEER_BURST)
            const seconds = 2 * MAX
            for (let second = 1; second <= seconds; second++) {
                now += (1_000 * PEER_BURST) / PEER_PER_SECOND
                const merged = distinct(PEER_BURST, BigInt(second * 1000))
                expect(await request(A, merged)).toEqual(Array(PEER_BURST).fill({ ok: true }))
            }
            expect(verifier.calls).toBe(PEER_BURST * (1 + seconds))
        })

        it("leaves a batch a peer's request refused to be checked in the released list's fetch, and at intake", async () => {
            released()
            await spend(A, PEER_BURST, 1n)
            const [listed, submitted] = distinct(2, 1000n)
            expect(await request(A, [listed, submitted])).toEqual([PEER_SPENT, PEER_SPENT])
            const list = admissionReads({ listChecks: { started: 0 } })
            await loadAdmissionReads([listed], list)
            expect(await verifyAdmissionEdits(listed, list)).toEqual({ ok: true })
            expect(await verifyAdmissionEdits(submitted)).toEqual({ ok: true })
            expect(verifier.calls).toBe(PEER_BURST + 2)
        })

        describe("beside block apply", () => {
            const block = stubBlockApply(HandleGCR)

            it(`queues a block apply's proof check behind at most ${MAX} checks of merge requests once the bucket of all peers is spent`, async () => {
                released()
                for (const account of [ALICE.account, BOB.account, NODE.account, "0x" + "00".repeat(32), "0x" + "f7".repeat(32)]) {
                    block.caches.accounts.set(account, { pubkey: account, balance: 100n * OS, nonce: 0 } as any)
                }
                // No check finishes until the test releases it.
                const held: (() => void)[] = []
                verifier.held = held
                // Eight peers each send twice their bucket of requests at once, one new batch in each, each
                // batch another sender's: one sender's new checks start in turn.
                const senders = Array.from({ length: 8 * 2 * PEER_BURST }, (_, n) => key(300 + n).account)
                validators.keys = [NODE.account, ...senders]
                const sent = [A, B, C, D, E, F, G, H].flatMap((peer, p) =>
                    Array.from({ length: 2 * PEER_BURST }, (_, i) => {
                        const n = 2 * PEER_BURST * p + i
                        return request(peer, [batch({ from: senders[n], nonce: BigInt(100 + n) })])
                    }),
                )
                const refused: unknown[] = []
                for (const reply of sent) void reply.then(verdicts => refused.push(...verdicts))
                // Every request has either started its check or been refused.
                while (held.length + refused.length < sent.length) await new Promise(resolve => setTimeout(resolve, 1))
                expect(held).toHaveLength(MAX)
                expect(refused).toEqual(Array(sent.length - MAX).fill(PEER_SPENT))
                // A block's batch applied now: its proof check is asked for behind the merge checks still waiting.
                const tx = { ...batch(), blockNumber: 101 }
                let returned = false
                const applied = HandleGCR.applyTransactions([tx as any], false, { height: 101, timestampSec: 1 }, { defer: true })
                void applied.finally(() => (returned = true))
                const queued = held.length
                while (held.length === queued && !returned) await new Promise(resolve => setTimeout(resolve, 1))
                expect(verifier.ahead).toEqual([...Array(MAX).keys(), MAX])
                for (const release of held) release()
                const out = await applied
                expect(out.failedTxs).toEqual([])
                expect(out.successfulTxs).toEqual([tx.hash])
                expect(await Promise.all(sent)).toHaveLength(sent.length)
                expect(verifier.calls).toBe(MAX + 1)
            })
        })
    })

    it(`keeps at most ${admission.MAX_KEPT_PROOF_VERDICTS} verdicts at a tip, the oldest dropped first, and checks a dropped statement again`, async () => {
        const CAP = admission.MAX_KEPT_PROOF_VERDICTS
        const TIP = 7
        // The live tip: a table is started only for it.
        chainTip.height = TIP
        // The first and the last proofs fail, so a kept refusal is covered too.
        const judged = [
            batch({ nonce: 1n, proof: JUNK }),
            ...distinct(CAP - 1, 2n),
            batch({ nonce: BigInt(CAP + 1), proof: JUNK }),
        ]
        expect(new Set(judged.map(tx => tx.hash)).size).toBe(CAP + 1)
        // The check of pooled batches, which no bucket or count limits.
        for (const tx of judged) await admission.pooledProofRefusal(tx, TIP)
        expect(verifier.calls).toBe(CAP + 1)
        // The last CAP statements are kept: judged again, none is checked again.
        for (const tx of judged.slice(1)) await admission.pooledProofRefusal(tx, TIP)
        expect(verifier.calls).toBe(CAP + 1)
        // The first was dropped: it is checked again, and its verdict is the same.
        expect(await admission.pooledProofRefusal(judged[0], TIP)).toBe(UNVERIFIED.reason)
        expect(verifier.calls).toBe(CAP + 2)
        // The last one's refusal is kept: it is not checked again.
        expect(await admission.pooledProofRefusal(judged[CAP], TIP)).toBe(UNVERIFIED.reason)
        expect(verifier.calls).toBe(CAP + 2)
        // Keeping the first again dropped the second, the oldest one kept by then.
        expect(await admission.pooledProofRefusal(judged[1], TIP)).toBeNull()
        expect(verifier.calls).toBe(CAP + 3)
    }, 120_000)

    it("runs once per statement at a height, whichever transactions carry it", async () => {
        forks(0)
        const record = recordOf([transfer()])
        record.proof = { ...PROVEN }
        const txs = [1, 2, 3].map(() => batchTx(record, { from: NODE.account }))
        expect(new Set(txs.map(tx => tx.hash)).size).toBe(3)
        const verdicts = await Promise.all(txs.map(tx => verifyAdmissionEdits(tx)))
        expect(verdicts).toEqual([{ ok: true }, { ok: true }, { ok: true }])
        expect(verifier.calls).toBe(1)
    })

    it("is left to block apply for the batches of a locked candidate, which keep the other checks", async () => {
        forks(0)
        const listed = [batch({ nonce: 100n }), ...distinct(25, 1n, { proof: JUNK })]
        expect(await merge(listed)).toEqual([listed[0].hash])
        const verified = verifier.calls
        const locked = () => admissionReads({ lockedCandidate: true })
        expect(await merge(listed, locked())).toEqual(listed.map(tx => tx.hash).sort())
        expect(verifier.calls).toBe(verified)
        expect((await verifyAdmissionEdits(batch({ proof: JUNK, fee: FEE - 1n }), locked())).reason).toContain("fee")
        validators.keys = []
        expect(await verifyAdmissionEdits(batch({ proof: JUNK }), locked())).toEqual({
            ok: false,
            reason: "settlement batch is not signed by a validator staked at the tip",
        })
    })
})

describe("the check of pooled settlement batches", () => {
    type Row = ReturnType<typeof batch>
    const saved = { repo: Mempool.repo, lockedHashes: Mempool.lockedHashes, checkAdmission: Mempool.checkAdmission }
    const savedTip = getSharedState.lastBlockNumber
    const stored = { rows: [] as Row[], filter: "", lockedAt: 0, found: [] as string[][] }
    /** The process's marks, cleared so each test is a fresh process. */
    const sweep = Mempool as unknown as { pooledBatchesChecked: boolean; unprovenLocked: Set<string> }

    beforeEach(() => {
        sweep.pooledBatchesChecked = false
        sweep.unprovenLocked = new Set()
        stored.rows = []
        stored.filter = ""
        stored.found = []
        Mempool.repo = {
            createQueryBuilder: () => ({
                where: (filter: string, params: { type: string }) => {
                    stored.filter = `${filter} ${params.type}`
                    return { getMany: async () => stored.rows.filter(tx => tx.content.type === params.type) }
                },
            }),
            find: async ({ where }: { where: { hash: { value: string[] } } }) => {
                stored.found.push([...where.hash.value])
                return stored.rows.filter(tx => where.hash.value.includes(tx.hash))
            },
            delete: async ({ hash }: { hash: { value: string[] } }) => {
                const before = stored.rows.length
                stored.rows = stored.rows.filter(tx => !hash.value.includes(tx.hash))
                return { affected: before - stored.rows.length }
            },
        } as unknown as typeof Mempool.repo
    })
    afterEach(() => {
        Object.assign(Mempool, saved)
        getSharedState.lastBlockNumber = savedTip
        sweep.pooledBatchesChecked = false
        sweep.unprovenLocked = new Set()
    })

    /** Moves the tip the chain and the node's state report, as applying or rolling back blocks does. */
    const tipAt = (height: number) => {
        chainTip.height = height
        getSharedState.lastBlockNumber = height
    }

    /** Lets addTransaction and Mempool.receive write rows to the stubbed pool. */
    const insertable = () => {
        const repo = Mempool.repo as unknown as Record<string, unknown>
        const find = repo.find as (query: { where: { hash?: unknown } }) => Promise<Row[]>
        const query = repo.createQueryBuilder as () => object
        const values = (rows: Row[]) => ({
            orUpdate: () => {},
            execute: async () => {
                stored.rows.push(...rows)
                return { identifiers: rows.map(row => ({ hash: row.hash })) }
            },
        })
        Object.assign(repo, {
            exists: async () => false,
            save: async (row: Row) => {
                stored.rows.push(row)
                return row
            },
            // receive first reads the hashes already pooled.
            find: async (q: { where: { hash?: unknown } }) => (q.where.hash ? find(q) : [...stored.rows]),
            manager: { connection: { getMetadata: () => ({ columns: [{}] }) } },
            createQueryBuilder: () => ({ ...query(), insert: () => ({ into: () => ({ values }) }) }),
        })
    }

    /** `tx` hashed and signed as its producer's aggregator does, which a peer's merge checks. */
    const relayed = (tx: Row) => {
        const text = JSON.stringify(tx.content)
        tx.hash = createHash("sha256").update(text).digest("hex")
        tx.signature = {
            type: "ed25519",
            data: NODE.sign(new TextEncoder().encode(`${BATCH_SIGNATURE_DOMAIN}:${text}`)),
            domain: BATCH_SIGNATURE_DOMAIN,
        }
        return tx
    }

    const lock = (...rows: Row[]) => {
        Mempool.lockedHashes = ((height: number) => {
            stored.lockedAt = height
            return new Set(rows.map(tx => tx.hash))
        }) as typeof Mempool.lockedHashes
    }

    it("removes the batches whose proof fails or cannot be checked, and keeps the valid ones and our locked block's", async () => {
        forks(0)
        const valid = batch({ nonce: 1n })
        const failing = batch({ nonce: 2n, proof: JUNK })
        const fault = batch({ nonce: 3n, proof: FAULT })
        const locked = batch({ nonce: 4n, proof: JUNK })
        stored.rows = [valid, failing, fault, locked]
        lock(locked)
        expect(await Mempool.dropUnprovenBatches()).toBe(2)
        expect(stored.rows).toEqual([valid, locked])
        expect(stored.filter).toContain("l2psBatch")
        expect(stored.lockedAt).toBe(101)
        expect(verifier.calls).toBe(3)
    })

    it("is not counted against a sender's proof checks at that height", async () => {
        forks(0)
        stored.rows = Array.from({ length: MAX + 1 }, (_, i) => batch({ nonce: BigInt(i + 1), proof: JUNK }))
        lock()
        expect(await Mempool.dropUnprovenBatches()).toBe(MAX + 1)
        expect(await verifyAdmissionEdits(batch({ nonce: 500n }))).toEqual({ ok: true })
    })

    it("leaves the pool as it is while the fork is dormant", async () => {
        forks(null)
        stored.rows = [batch({ proof: JUNK })]
        lock()
        expect(await Mempool.dropUnprovenBatches()).toBe(0)
        expect(stored.rows).toHaveLength(1)
        expect(verifier.calls).toBe(0)
    })

    it("runs at the first call the fork is active at the tip, after calls while it was dormant", async () => {
        forks(101)
        const failing = batch({ proof: JUNK })
        stored.rows = [failing]
        lock()
        expect(await Mempool.dropUnprovenBatches()).toBe(0)
        expect(stored.rows).toEqual([failing])
        chainTip.height = 101
        expect(await Mempool.dropUnprovenBatches(102)).toBe(1)
        expect(stored.rows).toEqual([])
        expect(stored.lockedAt).toBe(102)
    })

    it("binds from the block applied on the activation tip: a batch admitted unchecked on the tip before it is removed by the first sweep on it, where admission checks a new one", async () => {
        // Activation at 101 binds from block 102, the one applied on tip 101.
        // That block 101, applied on tip 100, settles nothing is
        // handleGCR.l2psSettlement.test.ts ("stays dormant on tip H when it
        // activates at H + 1"); that the round's sweep runs before the round
        // reads its pool is PoRBFT.releasedTxSet.test.ts ("the first round
        // l2psSettlement is active in").
        forks(101)
        lock()
        const failing = batch({ nonce: 1n, proof: JUNK })
        expect(await verifyAdmissionEdits(failing)).toEqual({ ok: true })
        expect(verifier.calls).toBe(0)
        stored.rows = [failing]
        // The round for block 101 starts on tip 100: nothing is queried.
        expect(await Mempool.dropUnprovenBatches(101)).toBe(0)
        expect(stored.filter).toBe("")
        expect(stored.rows).toEqual([failing])
        // The round for block 102 starts on tip 101 and checks every pooled batch.
        chainTip.height = 101
        expect(await Mempool.dropUnprovenBatches(102)).toBe(1)
        expect(stored.filter).toContain("l2psBatch")
        expect(stored.rows).toEqual([])
        expect(verifier.calls).toBe(1)
        expect(await verifyAdmissionEdits(batch({ nonce: 2n, proof: JUNK }))).toEqual({
            ok: false,
            reason: "settlement proof does not verify",
        })
        expect(verifier.calls).toBe(2)
    })

    it("checks every pooled batch again at the first call the fork is active after a call on a tip below its activation", async () => {
        forks(101)
        lock()
        chainTip.height = 101
        expect(await Mempool.dropUnprovenBatches(102)).toBe(0)
        expect(stored.filter).toContain("l2psBatch")
        // A rollback takes the tip below activation; a round starts there.
        chainTip.height = 100
        expect(await Mempool.dropUnprovenBatches(101)).toBe(0)
        // While the fork is dormant a batch whose proof fails is admitted unchecked and pooled.
        const failing = batch({ proof: JUNK })
        expect(await verifyAdmissionEdits(failing)).toEqual({ ok: true })
        expect(verifier.calls).toBe(0)
        stored.rows = [failing]
        stored.filter = ""
        // Back on tip 101 the next call reads the whole pool and removes it.
        chainTip.height = 101
        expect(await Mempool.dropUnprovenBatches(102)).toBe(1)
        expect(stored.filter).toContain("l2psBatch")
        expect(stored.found).toEqual([])
        expect(stored.rows).toEqual([])
        expect(verifier.calls).toBe(1)
        // Once checked, a later call with nothing kept for a lock queries nothing.
        stored.filter = ""
        expect(await Mempool.dropUnprovenBatches(102)).toBe(0)
        expect(stored.filter).toBe("")
    })

    it("checks every pooled batch again at the first call the fork is active after intake pooled a batch on a tip below its activation", async () => {
        forks(101)
        lock()
        insertable()
        Chain.checkTxExists = async () => false
        // The pool's caps are not what this test is about.
        Mempool.checkAdmission = (async () => ({ evict: [] })) as typeof Mempool.checkAdmission
        tipAt(101)
        expect(await Mempool.dropUnprovenBatches(102)).toBe(0)
        expect(stored.filter).toContain("l2psBatch")
        // A rollback takes the tip below activation, and no round starts there.
        tipAt(100)
        // While the fork is dormant addTransaction pools a batch whose proof fails, unchecked.
        const failing = batch({ proof: JUNK })
        expect(await Mempool.addTransaction({ ...failing, reference_block: 100 })).toEqual({
            confirmationBlock: 101,
            error: "",
        })
        expect(stored.rows.map(row => row.hash)).toEqual([failing.hash])
        expect(verifier.calls).toBe(0)
        stored.filter = ""
        // Back on tip 101 the next call reads the whole pool and removes it.
        tipAt(101)
        expect(await Mempool.dropUnprovenBatches(102)).toBe(1)
        expect(stored.filter).toContain("l2psBatch")
        expect(stored.found).toEqual([])
        expect(stored.rows).toEqual([])
        expect(verifier.calls).toBe(1)
    })

    it("checks every pooled batch again at the first call the fork is active after a peer's merge pooled a batch on a tip below its activation", async () => {
        forks(101)
        lock()
        insertable()
        tipAt(101)
        expect(await Mempool.dropUnprovenBatches(102)).toBe(0)
        expect(stored.filter).toContain("l2psBatch")
        // A rollback takes the tip below activation, and no round starts there.
        tipAt(100)
        // While the fork is dormant a peer's merge pools a batch whose proof fails, unchecked.
        const failing = relayed(batch({ proof: JUNK }))
        await Mempool.receive(structuredClone([failing]) as never, false)
        expect(stored.rows.map(row => row.hash)).toEqual([failing.hash])
        expect(verifier.calls).toBe(0)
        stored.filter = ""
        // Back on tip 101 the next call reads the whole pool and removes it.
        tipAt(101)
        expect(await Mempool.dropUnprovenBatches(102)).toBe(1)
        expect(stored.filter).toContain("l2psBatch")
        expect(stored.found).toEqual([])
        expect(stored.rows).toEqual([])
        expect(verifier.calls).toBe(1)
    })

    it("keeps the batches of the lock at the given height and those named in flight", async () => {
        forks(0)
        const failing = batch({ nonce: 1n, proof: JUNK })
        const locked = batch({ nonce: 2n, proof: JUNK })
        const inFlight = batch({ nonce: 3n, proof: JUNK })
        stored.rows = [failing, locked, inFlight]
        lock(locked)
        expect(await Mempool.dropUnprovenBatches(101, new Set([inFlight.hash]))).toBe(1)
        expect(stored.rows).toEqual([locked, inFlight])
        expect(stored.lockedAt).toBe(101)
        expect(verifier.calls).toBe(1)
    })

    it("checks every pooled batch once per process: a later call with nothing kept for a lock queries nothing", async () => {
        forks(0)
        lock()
        expect(await Mempool.dropUnprovenBatches()).toBe(0)
        stored.rows = [batch({ proof: JUNK })]
        stored.filter = ""
        expect(await Mempool.dropUnprovenBatches()).toBe(0)
        expect(stored.rows).toHaveLength(1)
        expect(stored.filter).toBe("")
        expect(stored.found).toEqual([])
        expect(verifier.calls).toBe(0)
    })

    it("checks a batch it kept for a lock, once, at the first call no lock binds it", async () => {
        forks(0)
        const failing = batch({ nonce: 1n, proof: JUNK })
        const valid = batch({ nonce: 2n })
        const inFlight = batch({ nonce: 3n, proof: JUNK })
        stored.rows = [failing, valid, inFlight]
        lock(failing, valid)
        expect(await Mempool.dropUnprovenBatches(101, new Set([inFlight.hash]))).toBe(0)
        expect(verifier.calls).toBe(0)
        // The prevote is no longer open; the lock still binds.
        expect(await Mempool.dropUnprovenBatches(101)).toBe(1)
        expect(stored.rows).toEqual([failing, valid])
        expect(verifier.calls).toBe(1)
        // The lock is superseded by another block's.
        lock(batch({ nonce: 4n }))
        expect(await Mempool.dropUnprovenBatches(101)).toBe(1)
        expect(stored.rows).toEqual([valid])
        expect(verifier.calls).toBe(3)
        expect(await Mempool.dropUnprovenBatches(101)).toBe(0)
        expect(stored.found).toEqual([
            [failing.hash, valid.hash, inFlight.hash],
            [failing.hash, valid.hash],
        ])
        expect(verifier.calls).toBe(3)
    })

    it("checks every pooled batch again at the next call after a call whose delete threw", async () => {
        forks(0)
        const failing = batch({ proof: JUNK })
        stored.rows = [failing]
        lock(failing)
        expect(await Mempool.dropUnprovenBatches(101)).toBe(0)
        const repo = Mempool.repo as unknown as { delete: (query: unknown) => Promise<{ affected: number }> }
        const remove = repo.delete
        let deletes = 0
        repo.delete = async query => {
            if (++deletes === 1) throw new Error("connection lost")
            return remove(query)
        }
        // The lock no longer binds the batch; removing it fails once.
        lock()
        await expect(Mempool.dropUnprovenBatches(101)).rejects.toThrow("connection lost")
        expect(stored.rows).toEqual([failing])
        stored.filter = ""
        expect(await Mempool.dropUnprovenBatches(101)).toBe(1)
        expect(stored.filter).toContain("l2psBatch")
        expect(deletes).toBe(2)
        expect(stored.rows).toEqual([])
    })

    describe("admission's other checks before the proof", () => {
        /** The sizes of the hash lists the sweep's deletes carried. */
        const deleted = (): number[] => {
            const sizes: number[] = []
            const repo = Mempool.repo as unknown as {
                delete: (query: { hash: { value: string[] } }) => Promise<{ affected: number }>
            }
            const remove = repo.delete
            repo.delete = async query => {
                sizes.push(query.hash.value.length)
                return remove(query)
            }
            return sizes
        }

        it("removes the batches of a key outside the validator set, without checking their proofs, at the first sweep the fork is active", async () => {
            forks(101)
            lock()
            const outsider = key(9).account
            stored.rows = Array.from({ length: 300 }, (_, i) =>
                batch({ from: outsider, nonce: BigInt(i + 1), proof: JUNK }),
            )
            expect(await Mempool.dropUnprovenBatches(101)).toBe(0)
            expect(stored.rows).toHaveLength(300)
            expect(verifier.calls).toBe(0)
            chainTip.height = 101
            expect(await Mempool.dropUnprovenBatches(102)).toBe(300)
            expect(stored.rows).toEqual([])
            expect(verifier.calls).toBe(0)
            // One validator-set read for the sweep, at its tip.
            expect(validators.reads).toEqual([101])
            // The warning names admission, not only the proof, since these were removed before any proof check.
            expect(log.warning.mock.calls.flat().join("\n")).toContain(
                "Removed 300 pooled settlement batch(es) that settlement admission or its proof check refuses on this node",
            )
        })

        it("removes a staked validator's batch that pays less than the native transfer fee, without checking its proof", async () => {
            forks(0)
            lock()
            stored.rows = [batch({ fee: FEE - 1n })]
            expect(await Mempool.dropUnprovenBatches(101)).toBe(1)
            expect(stored.rows).toEqual([])
            expect(verifier.calls).toBe(0)
        })

        it("removes a staked validator's batch whose transfer signature does not verify, without checking its proof", async () => {
            forks(0)
            lock()
            stored.rows = [batch({ chainId: CHAIN_ID + 1 })]
            expect(await Mempool.dropUnprovenBatches(101)).toBe(1)
            expect(stored.rows).toEqual([])
            expect(verifier.calls).toBe(0)
        })

        it("checks the proof of a staked validator's batch that passes them, and removes it when the proof does not verify", async () => {
            forks(0)
            lock()
            stored.rows = [batch({ proof: JUNK })]
            expect(await Mempool.dropUnprovenBatches(101)).toBe(1)
            expect(stored.rows).toEqual([])
            expect(verifier.calls).toBe(1)
        })

        it("keeps a staked validator's batch that passes them and whose proof verifies", async () => {
            forks(0)
            lock()
            const valid = batch()
            stored.rows = [valid]
            expect(await Mempool.dropUnprovenBatches(101)).toBe(0)
            expect(stored.rows).toEqual([valid])
            expect(verifier.calls).toBe(1)
        })

        it("deletes the refused batches at most 1000 per query, and marks the pool checked once all are deleted", async () => {
            forks(0)
            lock()
            const outsider = batch({ from: key(9).account, proof: JUNK })
            stored.rows = Array.from({ length: 2500 }, (_, i) => ({ ...outsider, hash: `${outsider.hash}-${i}` }))
            const sizes = deleted()
            expect(await Mempool.dropUnprovenBatches(101)).toBe(2500)
            expect(sizes).toEqual([1000, 1000, 500])
            expect(stored.rows).toEqual([])
            expect(sweep.pooledBatchesChecked).toBe(true)
            expect(verifier.calls).toBe(0)
        })

        it("removes nothing when the validator set cannot be read, and checks every pooled batch at the next call", async () => {
            forks(0)
            const locked = batch({ nonce: 1n, proof: JUNK })
            stored.rows = [locked]
            lock(locked)
            expect(await Mempool.dropUnprovenBatches(101)).toBe(0)
            const outsider = batch({ from: key(9).account, nonce: 2n })
            stored.rows.push(outsider)
            stored.filter = ""
            // The lock no longer binds the kept batch; the validator set cannot be read.
            lock()
            validators.fails = true
            const sizes = deleted()
            await expect(Mempool.dropUnprovenBatches(101)).rejects.toThrow("validator set")
            expect(sizes).toEqual([])
            expect(stored.rows).toEqual([locked, outsider])
            expect(sweep.pooledBatchesChecked).toBe(false)
            expect(verifier.calls).toBe(0)
            validators.fails = false
            expect(await Mempool.dropUnprovenBatches(101)).toBe(2)
            expect(stored.filter).toContain("l2psBatch")
            expect(stored.rows).toEqual([])
            expect(verifier.calls).toBe(1)
        })

        it("(e) throws a StateReadError and removes nothing when the live tip moves past the tip it read, and the next call at the live tip checks every pooled batch", async () => {
            forks(0)
            lock()
            const valid = batch({ nonce: 1n })
            const failing = batch({ nonce: 2n, proof: JUNK })
            stored.rows = [valid, failing]
            // The tip moves to 101 after the call read 100: a block is applied while it reads the validator set.
            const read = GCR.getGCRValidatorsAtBlockOrThrow
            GCR.getGCRValidatorsAtBlockOrThrow = async (height: number) => {
                tipAt(101)
                return read(height)
            }
            const sizes = deleted()
            await expect(Mempool.dropUnprovenBatches()).rejects.toBeInstanceOf(StateReadError)
            expect(sizes).toEqual([])
            expect(stored.rows).toEqual([valid, failing])
            expect(sweep.pooledBatchesChecked).toBe(false)
            expect(verifier.calls).toBe(0)
            expect(await Mempool.dropUnprovenBatches()).toBe(1)
            expect(stored.rows).toEqual([valid])
            expect(sweep.pooledBatchesChecked).toBe(true)
            expect(verifier.calls).toBe(2)
        })

        it("(i) at startup, a check a stale tip stops does not fail the boot and removes nothing, and the first round's call at the live tip reads every pooled batch and removes the unproven one", async () => {
            forks(0)
            lock()
            const valid = batch({ nonce: 1n })
            const failing = batch({ nonce: 2n, proof: JUNK })
            stored.rows = [valid, failing]
            // As in (e): the tip moves to 101 after the startup call read 100.
            const read = GCR.getGCRValidatorsAtBlockOrThrow
            GCR.getGCRValidatorsAtBlockOrThrow = async (height: number) => {
                tipAt(101)
                return read(height)
            }
            const sizes = deleted()
            const warnings = log.warning.mock.calls.length
            // The startup clean's call resolves: index.ts goes on to fastSync.
            await expect(Mempool.dropUnprovenBatchesAtStartup()).resolves.toBeUndefined()
            expect(sizes).toEqual([])
            expect(stored.rows).toEqual([valid, failing])
            expect(sweep.pooledBatchesChecked).toBe(false)
            expect(verifier.calls).toBe(0)
            expect(log.warning.mock.calls.slice(warnings).flat().join("\n")).toContain(
                "[Mempool.dropUnprovenBatches] Left to the first round: State read failed (chain tip): the tip moved from 100",
            )
            // The first round's call (PoRBFT passes blockRef, tip + 1) at the live tip 101.
            stored.filter = ""
            expect(await Mempool.dropUnprovenBatches(102, new Set())).toBe(1)
            expect(stored.filter).toContain("l2psBatch")
            expect(stored.found).toEqual([])
            expect(stored.rows).toEqual([valid])
            expect(sizes).toEqual([1])
            expect(sweep.pooledBatchesChecked).toBe(true)
            expect(verifier.calls).toBe(2)
        })

        it("(j) at startup, an error other than a StateReadError still fails the boot", async () => {
            forks(0)
            lock()
            const failing = batch({ proof: JUNK })
            stored.rows = [failing]
            const repo = Mempool.repo as unknown as { delete: (query: unknown) => Promise<{ affected: number }> }
            repo.delete = async () => {
                throw new Error("connection lost")
            }
            await expect(Mempool.dropUnprovenBatchesAtStartup()).rejects.toThrow("connection lost")
            expect(stored.rows).toEqual([failing])
            expect(sweep.pooledBatchesChecked).toBe(false)
        })

        it("(k) throws a StateReadError and removes nothing when a block applied while it judges moves the tip before its deletes, and the next call at the new tip keeps the batch", async () => {
            forks(0)
            lock()
            // At tip 100 the producer is not staked: the sweep refuses its batch before any proof check.
            validators.keys = [PEER.account]
            const valid = batch()
            stored.rows = [valid]
            // Block 101, which stakes the producer again, is applied once the sweep has read the validator set at 100.
            const read = GCR.getGCRValidatorsAtBlockOrThrow
            GCR.getGCRValidatorsAtBlockOrThrow = async (height: number) => {
                const set = await read(height)
                if (height === 100) {
                    tipAt(101)
                    validators.keys = [NODE.account]
                }
                return set
            }
            const sizes = deleted()
            await expect(Mempool.dropUnprovenBatches()).rejects.toBeInstanceOf(StateReadError)
            expect(sizes).toEqual([])
            expect(stored.rows).toEqual([valid])
            expect(sweep.pooledBatchesChecked).toBe(false)
            expect(verifier.calls).toBe(0)
            expect(syncLock.isLocked()).toBe(false)
            // The next call judges at 101, where the producer is staked, and keeps the batch on its proof.
            expect(await Mempool.dropUnprovenBatches()).toBe(0)
            expect(stored.rows).toEqual([valid])
            expect(sizes).toEqual([])
            expect(sweep.pooledBatchesChecked).toBe(true)
            expect(verifier.calls).toBe(1)
            expect(validators.reads).toEqual([100, 101])
        })

        it("(l) with the tip unchanged, deletes under syncLock as before and releases it", async () => {
            forks(0)
            lock()
            const valid = batch({ nonce: 1n })
            const failing = batch({ nonce: 2n, proof: JUNK })
            stored.rows = [valid, failing]
            const sizes = deleted()
            const asked = spyOn(syncLock, "runExclusive")
            try {
                expect(await Mempool.dropUnprovenBatches()).toBe(1)
                expect(asked).toHaveBeenCalledTimes(1)
            } finally {
                asked.mockRestore()
            }
            expect(syncLock.isLocked()).toBe(false)
            expect(sizes).toEqual([1])
            expect(stored.rows).toEqual([valid])
            expect(sweep.pooledBatchesChecked).toBe(true)
            expect(verifier.calls).toBe(2)
        })

        describe("(m) while a block apply holds syncLock", () => {
            /**
             * Holds syncLock as a block apply does and starts a sweep. `waiting` resolves once the
             * sweep has judged and asks for the lock; `release` lets the block apply end.
             */
            const sweepDuringApply = async () => {
                const asked = spyOn(syncLock, "runExclusive")
                const unlock = await syncLock.acquire()
                let held = true
                const release = () => {
                    if (held) unlock()
                    held = false
                }
                const state = { settled: false }
                const sweeping = Mempool.dropUnprovenBatches()
                sweeping.then(
                    () => (state.settled = true),
                    () => (state.settled = true),
                )
                const waiting = async () => {
                    const end = Date.now() + 3000
                    while (asked.mock.calls.length === 0 && !state.settled && Date.now() < end) {
                        await new Promise(resolve => setTimeout(resolve, 5))
                    }
                    expect(asked).toHaveBeenCalledTimes(1)
                    await new Promise(resolve => setTimeout(resolve, 20))
                    expect(state.settled).toBe(false)
                }
                const done = () => {
                    release()
                    asked.mockRestore()
                }
                return { sweeping, waiting, release, done }
            }

            it("waits at its deletes until the block apply ends, then deletes when the tip has not moved", async () => {
                forks(0)
                lock()
                const valid = batch({ nonce: 1n })
                const failing = batch({ nonce: 2n, proof: JUNK })
                stored.rows = [valid, failing]
                const sizes = deleted()
                const apply = await sweepDuringApply()
                try {
                    await apply.waiting()
                    // Both batches are judged; nothing is deleted while the block apply holds the lock.
                    expect(verifier.calls).toBe(2)
                    expect(sizes).toEqual([])
                    expect(stored.rows).toEqual([valid, failing])
                    apply.release()
                    expect(await apply.sweeping).toBe(1)
                } finally {
                    apply.done()
                }
                expect(syncLock.isLocked()).toBe(false)
                expect(sizes).toEqual([1])
                expect(stored.rows).toEqual([valid])
                expect(sweep.pooledBatchesChecked).toBe(true)
            })

            it("waits at its deletes, and throws a StateReadError and removes nothing when the block applied moved the tip; the next call judges the new tip", async () => {
                forks(0)
                lock()
                // At tip 100 the producer is not staked.
                validators.keys = [PEER.account]
                const valid = batch()
                stored.rows = [valid]
                const sizes = deleted()
                const apply = await sweepDuringApply()
                try {
                    await apply.waiting()
                    expect(verifier.calls).toBe(0)
                    expect(sizes).toEqual([])
                    // The block apply adds block 101, which stakes the producer again, then releases the lock.
                    tipAt(101)
                    validators.keys = [NODE.account]
                    apply.release()
                    await expect(apply.sweeping).rejects.toBeInstanceOf(StateReadError)
                } finally {
                    apply.done()
                }
                expect(syncLock.isLocked()).toBe(false)
                expect(sizes).toEqual([])
                expect(stored.rows).toEqual([valid])
                expect(sweep.pooledBatchesChecked).toBe(false)
                expect(await Mempool.dropUnprovenBatches()).toBe(0)
                expect(stored.rows).toEqual([valid])
                expect(verifier.calls).toBe(1)
            })
        })

        it("removes a batch it kept for a lock, without checking its proof, when its sender is no longer staked once no lock binds it", async () => {
            forks(0)
            const kept = batch()
            stored.rows = [kept]
            lock(kept)
            expect(await Mempool.dropUnprovenBatches(101)).toBe(0)
            expect(verifier.calls).toBe(0)
            // The lock moves to another block; the sender has left the validator set.
            lock(batch({ nonce: 2n }))
            validators.keys = [PEER.account]
            expect(await Mempool.dropUnprovenBatches(101)).toBe(1)
            expect(stored.found).toEqual([[kept.hash]])
            expect(stored.rows).toEqual([])
            expect(verifier.calls).toBe(0)
        })
    })

    describe("judged before the round's locks, deleted under them", () => {
        /** Waits, at most 3 s, until `done` holds. */
        const until = async (done: () => boolean) => {
            const end = Date.now() + 3000
            while (!done() && Date.now() < end) await new Promise(resolve => setTimeout(resolve, 5))
            expect(done()).toBe(true)
        }
        /** Lets the held proof checks end, and no later check wait. */
        const releaseChecks = () => {
            const held = verifier.held ?? []
            verifier.held = null
            for (const release of held) release()
        }
        /** Settles with "pending" if `work` has not settled within `ms`. */
        const within = <T>(work: Promise<T>, ms = 1000) =>
            Promise.race([work, new Promise<"pending">(resolve => setTimeout(() => resolve("pending"), ms))])
        afterEach(() => releaseChecks())

        it("(n) runs its proof checks while the commit-lock mutex and the pool lock are free, and the round's deletes then run under both", async () => {
            forks(0)
            lock()
            const failing = batch({ proof: JUNK })
            stored.rows = [failing]
            verifier.held = []
            const judging = Mempool.judgePooledBatches(101)
            await until(() => verifier.held?.length === 1)
            // While its proof check runs, a precommit's mutex section and an intake's pool section each finish.
            const order: string[] = []
            await expect(
                within(
                    Promise.all([
                        roundState.withLockMutex(async () => order.push("commit-lock mutex")),
                        Mempool.lock.runExclusive(async () => order.push("pool lock")),
                    ]),
                ),
            ).resolves.not.toBe("pending")
            expect(order.sort()).toEqual(["commit-lock mutex", "pool lock"])
            expect(verifier.held).toHaveLength(1)
            expect(stored.rows).toEqual([failing])
            releaseChecks()
            const deletes = await judging
            expect(stored.rows).toEqual([failing])
            // The round holds the commit-lock mutex. Deletion takes syncLock before the pool lock.
            const remove = Mempool.repo.delete.bind(Mempool.repo)
            const deletion = spyOn(Mempool.repo, "delete").mockImplementation(async criteria => {
                expect(syncLock.isLocked()).toBe(true)
                expect(Mempool.lock.isLocked()).toBe(true)
                return remove(criteria)
            })
            try {
                expect(await roundState.withLockMutex(() => deletes(new Set()))).toBe(1)
                expect(deletion).toHaveBeenCalled()
            } finally {
                deletion.mockRestore()
            }
            expect(stored.rows).toEqual([])
            expect(sweep.pooledBatchesChecked).toBe(true)
            expect(verifier.calls).toBe(1)
        })

        it("(o) with nothing to delete, takes no syncLock and marks the pool checked at an unchanged tip; at a tip that moved, it throws a StateReadError, leaves the pool unmarked, and the next call checks every pooled batch", async () => {
            forks(0)
            lock()
            const valid = batch({ nonce: 1n })
            const kept = batch({ nonce: 2n })
            stored.rows = [valid]
            const asked = spyOn(syncLock, "runExclusive")
            // A block apply holds syncLock throughout.
            const unlock = await syncLock.acquire()
            try {
                expect(await within(Mempool.dropUnprovenBatches(101))).toBe(0)
                expect(sweep.pooledBatchesChecked).toBe(true)
                expect(stored.rows).toEqual([valid])
                expect(verifier.calls).toBe(1)
                // A batch kept for a lock no longer bound: the next call judges it at 100, and block 101 is applied before its deletes.
                stored.rows.push(kept)
                sweep.unprovenLocked.add(kept.hash)
                const deletes = await Mempool.judgePooledBatches(101)
                expect(stored.found).toEqual([[kept.hash]])
                expect(verifier.calls).toBe(2)
                tipAt(101)
                await expect(within(deletes(new Set()))).rejects.toBeInstanceOf(StateReadError)
                expect(sweep.pooledBatchesChecked).toBe(false)
                expect(stored.rows).toEqual([valid, kept])
                expect(asked).not.toHaveBeenCalled()
            } finally {
                unlock()
                asked.mockRestore()
            }
            stored.filter = ""
            expect(await Mempool.dropUnprovenBatches(102)).toBe(0)
            expect(stored.filter).toContain("l2psBatch")
            expect(stored.rows).toEqual([valid, kept])
            expect(sweep.pooledBatchesChecked).toBe(true)
        })

        it("(p) keeps tracked a locked candidate's batch that its rebuild pools while the proofs run, and checks it at the first call no lock binds it", async () => {
            forks(0)
            insertable()
            const failing = relayed(batch({ nonce: 1n, proof: JUNK }))
            const rebuilt = relayed(batch({ nonce: 2n, proof: JUNK }))
            stored.rows = [failing]
            lock(rebuilt)
            verifier.held = []
            const sweeping = Mempool.dropUnprovenBatches(101)
            await until(() => verifier.held?.length === 1)
            // The locked candidate's rebuild pools its batch, without its proof check, while the sweep's proof check runs.
            await Mempool.receive(structuredClone([rebuilt]) as never, false, { rebuild: true, lockedCandidate: true })
            expect(stored.rows.map(row => row.hash)).toEqual([failing.hash, rebuilt.hash])
            expect(verifier.held).toHaveLength(1)
            releaseChecks()
            expect(await sweeping).toBe(1)
            expect(stored.rows.map(row => row.hash)).toEqual([rebuilt.hash])
            expect(sweep.pooledBatchesChecked).toBe(true)
            expect([...sweep.unprovenLocked]).toEqual([rebuilt.hash])
            expect(verifier.calls).toBe(1)
            // The lock still binds it: kept, unchecked.
            expect(await Mempool.dropUnprovenBatches(101)).toBe(0)
            expect(verifier.calls).toBe(1)
            // The lock moves to another block: checked once, and removed.
            lock(batch({ nonce: 3n }))
            expect(await Mempool.dropUnprovenBatches(101)).toBe(1)
            expect(stored.found).toEqual([[rebuilt.hash], [rebuilt.hash]])
            expect(stored.rows).toEqual([])
            expect(verifier.calls).toBe(2)
        })

        it("(q) checks every pooled batch at the next call when intake pools a batch on a tip below activation while the proofs run, though the tip is back when its deletes run", async () => {
            forks(101)
            insertable()
            Chain.checkTxExists = async () => false
            // The pool's caps are not what this test is about.
            Mempool.checkAdmission = (async () => ({ evict: [] })) as typeof Mempool.checkAdmission
            const kept = batch({ nonce: 1n, proof: JUNK })
            stored.rows = [kept]
            lock(kept)
            tipAt(101)
            expect(await Mempool.dropUnprovenBatches(102)).toBe(0)
            expect(sweep.pooledBatchesChecked).toBe(true)
            // The lock no longer binds the kept batch: the next call checks its proof, which is held.
            lock()
            verifier.held = []
            const sweeping = Mempool.dropUnprovenBatches(102)
            await until(() => verifier.held?.length === 1)
            // A rollback to tip 100, where the fork is dormant: addTransaction pools a batch whose proof fails, unchecked. Then the tip is 101 again.
            tipAt(100)
            const failing = batch({ nonce: 2n, proof: JUNK })
            expect((await Mempool.addTransaction({ ...failing, reference_block: 100 })).error).toBe("")
            tipAt(101)
            releaseChecks()
            expect(await sweeping).toBe(1)
            expect(stored.rows.map(row => row.hash)).toEqual([failing.hash])
            expect(sweep.pooledBatchesChecked).not.toBe(true)
            stored.filter = ""
            expect(await Mempool.dropUnprovenBatches(102)).toBe(1)
            expect(stored.filter).toContain("l2psBatch")
            expect(stored.rows).toEqual([])
            expect(sweep.pooledBatchesChecked).toBe(true)
        })

        it("(r) keeps, tracked, a refused batch that a lock or the open prevote binds only once its deletes run, and removes it at the first call neither binds it", async () => {
            forks(0)
            lock()
            const locked = batch({ nonce: 1n, proof: JUNK })
            const prevoted = batch({ nonce: 2n, proof: JUNK })
            const failing = batch({ nonce: 3n, proof: JUNK })
            stored.rows = [locked, prevoted, failing]
            const deletes = await Mempool.judgePooledBatches(101)
            expect(verifier.calls).toBe(3)
            // Before the round takes its locks a precommit locks the block with `locked` and a prevote opens on one with `prevoted`.
            lock(locked)
            expect(await deletes(new Set([prevoted.hash]))).toBe(1)
            expect(stored.rows).toEqual([locked, prevoted])
            expect(new Set(sweep.unprovenLocked)).toEqual(new Set([locked.hash, prevoted.hash]))
            expect(sweep.pooledBatchesChecked).toBe(true)
            // Neither binds any more.
            lock()
            expect(await Mempool.dropUnprovenBatches(101)).toBe(2)
            expect(stored.found).toHaveLength(1)
            expect(new Set(stored.found[0])).toEqual(new Set([locked.hash, prevoted.hash]))
            expect(stored.rows).toEqual([])
            expect(sweep.unprovenLocked.size).toBe(0)
        })

        it("(s) checks every pooled batch at the next call when the producer's insert of a batch admitted on a tip below activation ends after a call that read the pool", async () => {
            forks(101)
            lock()
            insertable()
            Chain.checkTxExists = async () => false
            Mempool.checkAdmission = (async () => ({ evict: [] })) as typeof Mempool.checkAdmission
            // The insert waits until the test lets it end.
            const repo = Mempool.repo as unknown as { save: (row: Row) => Promise<Row> }
            const save = repo.save
            let saving = false
            let endInsert = () => {}
            const inserted = new Promise<void>(resolve => (endInsert = resolve))
            repo.save = async row => {
                saving = true
                await inserted
                return save(row)
            }
            // On tip 100, where the fork is dormant, the producer's batch is admitted without its proof check.
            const failing = batch({ proof: JUNK })
            const adding = Mempool.addTransaction({ ...failing, reference_block: 100 })
            await until(() => saving)
            // Block 101 activates the fork; a call reads the pool before the insert ends.
            tipAt(101)
            expect(await Mempool.dropUnprovenBatches(102)).toBe(0)
            expect(stored.rows).toEqual([])
            endInsert()
            expect((await adding).error).toBe("")
            expect(stored.rows.map(row => row.hash)).toEqual([failing.hash])
            stored.filter = ""
            expect(await Mempool.dropUnprovenBatches(102)).toBe(1)
            expect(stored.filter).toContain("l2psBatch")
            expect(stored.rows).toEqual([])
            expect(verifier.calls).toBe(1)
        })

        it("(t) checks every pooled batch at the next call after a peer's merge that read a tip below activation pools a batch, though the fork is active at the tip once it stores it", async () => {
            mainnetForks({ l2psSettlement: 101, blockCaps: 0 })
            lock()
            insertable()
            tipAt(101)
            expect(await Mempool.dropUnprovenBatches(102)).toBe(0)
            expect(sweep.pooledBatchesChecked).toBe(true)
            // A rollback to tip 100, and no round starts there. A peer's merge reads tip 100, so it admits the
            // batch without its proof check; block 101 is applied again before the merge stores it.
            tipAt(100)
            const pool = Mempool as unknown as { enforceSenderCap: (txs: unknown[]) => Promise<{ kept: unknown[]; changed: boolean }> }
            const cap = pool.enforceSenderCap
            pool.enforceSenderCap = async txs => {
                tipAt(101)
                return { kept: [...txs], changed: false }
            }
            const failing = relayed(batch({ proof: JUNK }))
            try {
                await Mempool.receive(structuredClone([failing]) as never, false)
            } finally {
                pool.enforceSenderCap = cap
            }
            expect(stored.rows.map(row => row.hash)).toEqual([failing.hash])
            expect(verifier.calls).toBe(0)
            stored.filter = ""
            expect(await Mempool.dropUnprovenBatches(102)).toBe(1)
            expect(stored.filter).toContain("l2psBatch")
            expect(stored.rows).toEqual([])
            expect(verifier.calls).toBe(1)
        })
    })
})
