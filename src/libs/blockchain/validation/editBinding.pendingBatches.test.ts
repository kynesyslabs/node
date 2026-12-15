import { afterEach, describe, expect, it } from "bun:test"
import Mempool from "@/libs/blockchain/mempool"
import { StateReadError } from "@/libs/blockchain/gcr/stateReadError"
import { cloneDefaultForkConfig } from "@/forks/forkConfig"
import { getSharedState } from "@/utilities/sharedState"
import { admissionReads, loadAdmissionReads } from "./editBinding"
import { batchTx, key, recordOf, signedTransfer, CHAIN_ID } from "@/libs/l2ps/settlement/__fixtures__/settlementKit"
import { dataSource } from "@/model/datasource"
import { createPendingProjection, settlementAdmissionRefusal, settlementCheapRefusal } from "@/libs/l2ps/settlement/admission"
import { parseSettlement } from "@/libs/l2ps/settlement/validation"
import { settledTransferRefusal } from "@/libs/l2ps/settlement/batchSeats"

const originalRepo = (Mempool as any).repo
const originalForks = getSharedState.forkConfig
const originalTip = getSharedState.lastBlockNumber
Object.assign(getSharedState, { chainId: CHAIN_ID, networkFee: 0, rpcFee: 0, additionalFee: 0 })
const testDistribution = {
    burnAddress: "0x" + "00".repeat(32), treasuryAddress: "0x" + "f7".repeat(32),
    networkFee: { burnPct: 50, treasuryPct: 50 },
    additionalFee: { burnPct: 50, treasuryPct: 50 },
    specialOps: { burnPct: 50, rpcPct: 25, treasuryPct: 25 },
}
getSharedState.feeDistribution = testDistribution

afterEach(() => {
    ;(Mempool as any).repo = originalRepo
    getSharedState.forkConfig = originalForks
    getSharedState.lastBlockNumber = originalTip
    Object.assign(getSharedState, { chainId: CHAIN_ID, networkFee: 0, rpcFee: 0, additionalFee: 0 })
    getSharedState.feeDistribution = testDistribution
})

describe("settlement pending reads", () => {
    it("selects only settlement rows instead of loading the whole pool", async () => {
        let query = ""
        const rows = [{ hash: "batch", content: { type: "l2psBatch" } }]
        ;(Mempool as any).repo = {
            query: async (sql: string) => { query = sql; return rows },
            find: async () => { throw new Error("full pool read") },
        }
        expect(await admissionReads().pendingBatches()).toEqual(rows)
        expect(query).toContain(`"content"->>'type' = 'l2psBatch'`)
        expect(query).toContain(`SELECT "hash", "content"`)
        expect(query).toContain(`ORDER BY "timestamp", "reference_block", "hash"`)
    })

    it("skips the pending read for an unstaked batch, then propagates its failure for a staked batch", async () => {
        getSharedState.forkConfig = cloneDefaultForkConfig()
        getSharedState.forkConfig.l2psBatchSeats.activationHeight = 0
        getSharedState.lastBlockNumber = 100
        let calls = 0
        ;(Mempool as any).repo = { query: async () => { calls++; throw new Error("connection reset") } }
        const reads = admissionReads({ merge: true })
        reads.state = async () => ({ settling: true, feeBound: false, messageBinding: false, tip: 100 } as any)
        reads.parameters = async () => {}
        reads.validators = async () => new Set()
        const transfer = signedTransfer({ from: key(1), to: key(2).account, amount: 1n, fee: 1n, nonce: 1n })
        const batch = batchTx(recordOf([transfer]), { from: key(3).account })
        await loadAdmissionReads([batch as any], reads)
        expect(calls).toBe(0)
        reads.validators = async () => new Set([key(3).account])
        expect((await settlementCheapRefusal(batch, await reads.validators())).refusal).toBeNull()
        await expect(loadAdmissionReads([batch as any], reads)).rejects.toBeInstanceOf(StateReadError)
        expect(calls).toBe(1)
    })

    it("parses each pending record once and projects mixed batches in either arrival order", async () => {
        const a = key(1), b = key(2), to = key(3).account
        const make = (from: typeof a, nonce: bigint) => batchTx(recordOf([
            signedTransfer({ from, to, amount: 1n, fee: 1n, nonce }),
        ]), { from: key(4).account })
        const first = make(a, 1n), second = make(a, 2n), other = make(b, 1n)
        const nextTx = make(a, 3n), gapTx = make(a, 4n)
        const next = parseSettlement(nextTx as any)
        const gap = parseSettlement(gapTx as any)
        if (!next.ok || !gap.ok) throw new Error("fixture failed to parse")
        getSharedState.forkConfig = cloneDefaultForkConfig()
        getSharedState.forkConfig.l2psBatchSeats.activationHeight = 0
        getSharedState.lastBlockNumber = 100
        const legacy = async (rows: typeof first[], candidate: typeof next.value) => {
            const nonces = new Map<string, bigint>()
            const remaining = rows.map(tx => parseSettlement(tx as any)).flatMap(p => p.ok ? [p.value] : [])
            for (let changed = true; changed;) {
                changed = false
                for (let i = 0; i < remaining.length; i++) {
                    const batch = remaining[i]
                    if (await settledTransferRefusal(batch, async () => nonces)) continue
                    for (const t of batch.transfers) nonces.set(t.signer, t.nonce)
                    remaining.splice(i--, 1)
                    changed = true
                }
            }
            return settledTransferRefusal(candidate, async () => nonces)
        }
        for (const pending of [[second, other, first], [first, other, second]]) {
            let parses = 0
            const projection = createPendingProjection(async () => pending, tx => {
                parses++
                return parseSettlement(tx)
            })
            const nonces = async (signers: string[]) => new Map(signers.map(s => [s, 0n]))
            expect(await projection.refusal(next.value, "next", nonces)).toBe(await legacy(pending, next.value))
            expect(await projection.refusal(gap.value, "gap", nonces)).toBe(await legacy(pending, gap.value))
            const context = { tip: 100, pendingProjection: projection.refusal, tipNonces: nonces,
                producerFeeRefusal: async () => null,
                tipAccounts: async (accounts: string[]) =>
                    new Map(accounts.map(a => [a, { balance: 1_000_000n * 1_000_000_000n, l2psNonces: {} }])) }
            const validators = new Set([key(4).account])
            expect(await settlementAdmissionRefusal(nextTx, validators, context)).toBe("settlement proof does not verify")
            expect(await settlementAdmissionRefusal(gapTx, validators, context)).toContain("next L2PS nonce")
            expect(parses).toBe(pending.length)
            projection.addAccepted(make(a, 3n))
            expect(await projection.refusal(gap.value, "gap", nonces)).toBeNull()
            const repeated = parseSettlement(second as any)
            if (!repeated.ok) throw new Error("fixture failed to parse")
            expect(await projection.refusal(repeated.value, second.hash, nonces)).toBeNull()
            expect(parses).toBe(pending.length + 1)
        }
    })

    it("fails a merge when its producer balance read fails", async () => {
        getSharedState.forkConfig = cloneDefaultForkConfig()
        for (const name of ["l2psBatchSeats", "uniformTxFee", "gasFeeSeparation", "feeBinding", "osDenomination"]) {
            ;(getSharedState.forkConfig as any)[name].activationHeight = 0
        }
        // The batch ships the network's fee, and its transfer pays the native transfer fee, so its producer's balance is read.
        getSharedState.networkFee = 3
        const reads = admissionReads({ merge: true })
        reads.state = async () => ({ settling: true, feeBound: true, messageBinding: false, tip: 100 } as any)
        reads.parameters = async () => {}
        reads.validators = async () => new Set([key(3).account])
        reads.pendingBatches = async () => []
        reads.tipL2PSNonces = async () => new Map()
        const from = key(1)
        const transfer = signedTransfer({ from, to: key(2).account, amount: 1n, fee: 3_000_000_000n, nonce: 1n })
        const batch = batchTx(recordOf([transfer]), { from: key(3).account })
        batch.content.transaction_fee = { network_fee: 3_000_000_000, rpc_fee: 0, additional_fee: 0, rpc_address: null }
        const oldDistribution = getSharedState.feeDistribution
        const oldGetRepository = dataSource.getRepository
        getSharedState.feeDistribution = {
            burnAddress: "0x" + "00".repeat(32),
            treasuryAddress: "0x" + "f7".repeat(32),
            networkFee: { burnPct: 50, treasuryPct: 50 },
            additionalFee: { burnPct: 50, treasuryPct: 50 },
            specialOps: { burnPct: 50, rpcPct: 25, treasuryPct: 25 },
        }
        ;(dataSource as any).getRepository = () => ({ find: async () => { throw new Error("connection reset") } })
        try {
            await expect(loadAdmissionReads([batch as any], reads)).rejects.toBeInstanceOf(StateReadError)
        } finally {
            ;(dataSource as any).getRepository = oldGetRepository
            getSharedState.feeDistribution = oldDistribution
        }
    })

    it("fails a merge when its signer nonce read fails", async () => {
        getSharedState.forkConfig = cloneDefaultForkConfig()
        getSharedState.forkConfig.l2psBatchSeats.activationHeight = 0
        const reads = admissionReads({ merge: true })
        reads.state = async () => ({ settling: true, feeBound: false, messageBinding: false, tip: 100 } as any)
        reads.parameters = async () => {}
        reads.validators = async () => new Set([key(3).account])
        reads.pendingBatches = async () => []
        reads.tipL2PSNonces = async () => { throw new StateReadError("settlement signer L2PS nonces", "connection reset") }
        const from = key(1)
        const transfer = signedTransfer({ from, to: key(2).account, amount: 1n, fee: 1n, nonce: 1n })
        const batch = batchTx(recordOf([transfer]), { from: key(3).account })
        await expect(loadAdmissionReads([batch as any], reads)).rejects.toBeInstanceOf(StateReadError)
    })

    it("fails a merge when its signer balance read fails, before any batch is checked", async () => {
        getSharedState.forkConfig = cloneDefaultForkConfig()
        getSharedState.forkConfig.l2psBatchSeats.activationHeight = 0
        const reads = admissionReads({ merge: true })
        reads.state = async () => ({ settling: true, feeBound: false, messageBinding: false, tip: 100 } as any)
        reads.parameters = async () => {}
        reads.validators = async () => new Set([key(3).account])
        reads.pendingBatches = async () => []
        reads.tipL2PSNonces = async signers => new Map(signers.map(signer => [signer, 0n]))
        reads.tipAccounts = async () => { throw new StateReadError("settlement account balances", "connection reset") }
        const transfer = signedTransfer({ from: key(1), to: key(2).account, amount: 1n, fee: 1n, nonce: 1n })
        const batch = batchTx(recordOf([transfer]), { from: key(3).account })
        await expect(loadAdmissionReads([batch as any], reads)).rejects.toBeInstanceOf(StateReadError)
    })
})
