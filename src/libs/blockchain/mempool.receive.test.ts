import { afterEach, beforeEach, describe, expect, it, jest, mock, spyOn } from "bun:test"

const logError = jest.fn()

jest.mock("src/utilities/logger", () => ({
    __esModule: true,
    default: {
        debug: jest.fn(),
        info: jest.fn(),
        warning: jest.fn(),
        warn: jest.fn(),
        error: logError,
        only: jest.fn(),
        custom: jest.fn(),
    },
}))

jest.mock("src/utilities/sharedState", () => ({
    getSharedState: {
        lastBlockNumber: 100,
        referenceBlockRoom: 1,
    },
}))

jest.mock("@/model/datasource", () => ({
    __esModule: true,
    default: { getInstance: jest.fn() },
}))

// The mempool rejection counter, one reason per increment.
let rejections: string[] = []
mock.module("src/features/metrics/MetricsService", () => ({
    getMetricsService: () => ({
        createCounter: () => undefined,
        incrementCounter: (_name: string, labels: { reason: string }) => {
            rejections.push(labels.reason)
        },
    }),
}))

let onChainHashes = new Set<string>()
const getExistingTransactionHashes = jest.fn(async () => onChainHashes)

jest.mock("src/libs/blockchain/chain", () => ({
    __esModule: true,
    default: {
        getLastBlockNumber: jest.fn(async () => 100),
        getExistingTransactionHashes,
    },
}))

// Every fork is active except the wider reference block room, which a test
// switches on to see the window move. A test of a round before identityQuorum
// switches that one off, and one switches ed25519SmallOrderRefusal off.
let roomFork = false
let executedOnlyFork = false
let identityQuorumOff = false
let smallOrderFork = true
let canonicalFork = true
let balanceCheckFork = true
jest.mock("@/forks", () => ({
    isForkActive: jest.fn((name: string, height: number) =>
        name === "nonceIntegrity" ? height >= 101 :
        name === "mempoolBalanceCheck"
            ? balanceCheckFork
            : name === "identityQuorum"
            ? !identityQuorumOff
            : name === "ed25519SmallOrderRefusal"
              ? smallOrderFork
              : name === "canonicalTxAmounts"
                ? canonicalFork
                : name === "executedTxsOnly"
                  ? executedOnlyFork
                  : name !== "referenceBlockRoom10" || roomFork,
    ),
}))

let blockCapsOn = false
jest.mock("@/forks/blockCapsGate", () => ({
    blockCapsActiveForPendingBlock: () => blockCapsOn,
}))

let releasedListOn = true
mock.module("@/forks/releasedTxSetGate", () => ({
    releasedTxSetActive: () => releasedListOn,
}))

let nftGatingOn = false
jest.mock("@/forks/nftValidatorGatingGate", () => ({
    nftGatingActive: () => nftGatingOn,
    nftGatingAtTip: () => nftGatingOn,
}))

let badSignatures = new Set<string>()
const poolValidate = jest.fn(async (txs: Array<{ hash: string }>, ..._rules: any[]) => {
    // The verdict arrives after the call returns, as from a worker.
    await new Promise(resolve => setTimeout(resolve, 1))
    return txs.map((t: any) =>
        // The standard rule hashes canonicalized content, which a
        // relay tx's raw-JSON hash never matches.
        t.content?.type === "l2psBatch"
            ? { valid: false, hash: t.hash, reason: "Transaction is not coherent" }
            : badSignatures.has(t.hash)
              ? { valid: false, hash: t.hash, reason: "Invalid signature" }
              : { valid: true, hash: t.hash },
    )
})
jest.mock("src/libs/blockchain/validation/txValidatorPool", () => ({
    __esModule: true,
    default: { getInstance: () => ({ validate: poolValidate, verifyRelayTx }) },
}))

let relayRefusals = new Map<string, string>()
const verifySystemRelayTx = jest.fn(async (t: { hash: string }) =>
    relayRefusals.has(t.hash)
        ? { valid: false, hash: t.hash, reason: relayRefusals.get(t.hash) }
        : { valid: true, hash: t.hash },
)
const verifyRelayTx = jest.fn(async (t: { hash: string }) =>
    relayRefusals.has(t.hash)
        ? { valid: false, hash: t.hash, reason: relayRefusals.get(t.hash) }
        : { valid: true, hash: t.hash },
)
jest.mock("src/libs/blockchain/validation/systemRelayTx", () => ({
    isSystemRelayTx: (t: any) => t?.content?.type === "l2psBatch",
    verifySystemRelayTx,
}))

const editsVerdict: { ok: boolean; reason?: string } = { ok: true }
/** The options of each admissionReads the merge made. */
const admissionReadsOptions: unknown[] = []
jest.mock("src/libs/blockchain/validation/editBinding", () => ({
    expectsNonceEdit: (t: any) => ["native", "storage", "validatorChallenge"].includes(t.content.type),
    verifyAdmissionEdits: jest.fn(async () => editsVerdict),
    // The reads feed verifyAdmissionEdits, mocked above, and tell the merge whether the tip it judged at
    // settles batches: as isForkActive above, every fork is active there.
    admissionReads: (options: unknown) => {
        admissionReadsOptions.push(options)
        return { state: async () => ({ settling: true }) }
    },
    loadAdmissionReads: jest.fn(async () => {}),
}))

let insertedRows: Array<Record<string, unknown>> = []

jest.mock("src/libs/blockchain/chainDb", () => ({
    chunkedInsert: jest.fn(
        async (_repo: unknown, _entity: unknown, rows: Array<Record<string, unknown>>) => {
            insertedRows.push(...rows)
            // Inserted rows join the pool the per-sender cap reads.
            for (const row of rows as any[]) {
                if (typeof row.content?.from === "string") {
                    heldBySender.push({
                        hash: row.hash,
                        sender: row.content.from.toLowerCase(),
                        nonce: String(row.content.nonce),
                    })
                }
            }
            return { inserted: rows.length }
        },
    ),
}))

jest.mock("src/libs/consensus/v2/types/secretaryManager", () => ({
    __esModule: true,
    default: class {
        static lastBlockRef = 100
    },
}))

import Mempool from "./mempool"
import { __clearDroppedTxs, getDroppedTx, recordDropped } from "./droppedTransactions"
import { TRANSACTION_STATUS } from "@/utilities/constants"
import { getSharedState } from "src/utilities/sharedState"
import {
    SEAT_JUDGE_TIMEOUT_MS,
    SEAT_TXS_JUDGED_PER_BATCH,
    recordSeatVerdict,
    resetSeatAdmissionForTesting,
    seatAdmittedHere,
} from "src/features/staking/seatAdmission"
import { resetRoundTxs, endRoundTxs, holdRoundTxs } from "src/libs/consensus/v2/routines/roundTxs"

// lastBlock=100, referenceBlockRoom=1: deep window cutoff 100 - 5*1 = 95.
let mempoolRows: Array<{ hash: string }> = []
let heldBySender: Array<{ hash: string; sender: string; nonce: string; type?: string }> = []
let deletedHashes: string[] = []

/**
 * A query builder for a bulk delete. `remove` gets the WHERE's parameters
 * and returns the hashes of the rows it removed, which RETURNING yields.
 */
const deleteBuilder = (remove: (params: Record<string, any>) => string[]) => () => {
    let params: Record<string, any> = {}
    const qb: Record<string, unknown> = {}
    for (const step of ["delete", "from", "returning"]) qb[step] = () => qb
    qb.where = (_sql: string, p: Record<string, any>) => {
        params = p
        return qb
    }
    qb.execute = async () => {
        const raw = remove(params).map(hash => ({ hash }))
        return { raw, affected: raw.length }
    }
    return qb
}

const tx = (hash: string, referenceBlock: number, status = "pending") =>
    ({
        hash,
        status,
        reference_block: referenceBlock,
        blockNumber: 100,
        content: {
            type: "demoswork",
            gcr_edits: [],
            timestamp: 1_700_000_000_000,
            nonce: 7,
            reference_block: referenceBlock,
        },
    }) as any

const relayBatch = (hash: string) => {
    const batch = tx(hash, 100)
    batch.signature = { type: "ed25519", data: "abcd" }
    batch.content = {
        ...batch.content,
        type: "l2psBatch",
        from: "0xabc",
        to: "0xabc",
        amount: 0,
        transaction_fee: { network_fee: 0, rpc_fee: 0, additional_fee: 0 },
    }
    return batch
}

function resetReceiveState() {
    onChainHashes = new Set()
    badSignatures = new Set()
    relayRefusals = new Map()
    verifySystemRelayTx.mockClear()
    verifyRelayTx.mockClear()
    insertedRows = []
    mempoolRows = []
    logError.mockClear()
    getExistingTransactionHashes.mockClear()
    blockCapsOn = false
    releasedListOn = true
    Mempool.gapped.clear()
    roomFork = false
    identityQuorumOff = false
    balanceCheckFork = true
    heldBySender = []
    deletedHashes = []
    rejections = []
    __clearDroppedTxs()
    ;(Mempool as any).repo = {
        find: jest.fn(async () => mempoolRows),
        query: jest.fn(async (sql?: string) => {
            // The pool's usage, which merges are held under (Mempool.getUsage)
            if (typeof sql === "string" && sql.includes("AS bytes")) return [{ count: 0, bytes: 0 }]
            // A read that takes time, as a database round trip does.
            const snapshot = [...heldBySender]
            await new Promise(resolve => setTimeout(resolve, 5))
            return snapshot
        }),
        delete: jest.fn(async (where: { hash: { value: string[] } }) => {
            deletedHashes.push(...where.hash.value)
            heldBySender = heldBySender.filter(
                row => !where.hash.value.includes(row.hash),
            )
            return { affected: where.hash.value.length }
        }),
        createQueryBuilder: deleteBuilder(({ hashes }) => {
            deletedHashes.push(...hashes)
            const removed = heldBySender.filter(row => hashes.includes(row.hash))
            heldBySender = heldBySender.filter(row => !hashes.includes(row.hash))
            return removed.map(row => row.hash)
        }),
    }
}

describe("Mempool.receive admission", () => {
    beforeEach(resetReceiveState)

    it("rejects txs already recorded on chain, failed or confirmed", async () => {
        onChainHashes = new Set(["0xseen"])
        const res = await Mempool.receive([tx("0xseen", 100), tx("0xnew", 100)])
        expect(res.success).toBe(true)
        expect(insertedRows.map(r => r.hash)).toEqual(["0xnew"])
        expect(
            logError.mock.calls.some(c =>
                String(c[0]).includes("already recorded on chain"),
            ),
        ).toBe(true)
    })

    it("admits expired-but-recent refs and rejects ancient and future refs", async () => {
        await Mempool.receive([
            tx("0xdeep", 96),
            tx("0xcutoff", 95),
            tx("0xancient", 94),
            tx("0xfuture", 101),
        ])
        expect(insertedRows.map(r => r.hash).sort()).toEqual([
            "0xcutoff",
            "0xdeep",
        ])
        expect(
            logError.mock.calls.filter(c =>
                String(c[0]).includes("outside the allowed window"),
            ),
        ).toHaveLength(2)
    })

    it("keeps a deep window of 50 blocks under referenceBlockRoom10", async () => {
        roomFork = true
        await Mempool.receive([
            tx("0xfive", 95),
            tx("0xcutoff", 50),
            tx("0xancient", 49),
            tx("0xfuture", 101),
        ])
        expect(insertedRows.map(r => r.hash).sort()).toEqual(["0xcutoff", "0xfive"])
    })

    it("under executedTxsOnly takes only the window the pool keeps and its debits are summed over", async () => {
        roomFork = true
        executedOnlyFork = true
        try {
            await Mempool.receive([
                tx("0xedge", 90),
                tx("0xbehind", 89),
                tx("0xdeep", 60),
                tx("0xfuture", 101),
            ])
            expect(insertedRows.map(r => r.hash)).toEqual(["0xedge"])
        } finally {
            executedOnlyFork = false
        }
    })

    it("drops a tx whose signature fails and keeps the rest of the batch", async () => {
        badSignatures = new Set(["0xforged"])
        const res = await Mempool.receive([tx("0xa", 100), tx("0xforged", 100), tx("0xb", 100)])
        expect(res.success).toBe(true)
        expect(insertedRows.map(r => r.hash)).toEqual(["0xa", "0xb"])
    })

    it("normalizes peer-supplied status to pending before insert", async () => {
        await Mempool.receive([tx("0xpoisoned", 100, "failed")])
        expect(insertedRows).toHaveLength(1)
        expect(insertedRows[0].status).toBe(TRANSACTION_STATUS.PENDING)
    })

    it("stores the signed reference block, not the one the peer put beside it", async () => {
        const relayed = { ...tx("0xa", 100), reference_block: 42 }
        await Mempool.receive([relayed])
        expect(insertedRows).toHaveLength(1)
        expect(insertedRows[0].reference_block).toBe(100)
    })

    it("judges the window on the signed reference block", async () => {
        // In the window by the peer's own column, far outside it by content.
        const stale = { ...tx("0xstale", 1), reference_block: 100 }
        await Mempool.receive([stale, tx("0xb", 100)])
        expect(insertedRows.map(r => r.hash)).toEqual(["0xb"])
    })

    it("drops a tx whose content carries no reference block", async () => {
        const bare = tx("0xbare", 100)
        delete bare.content.reference_block
        await Mempool.receive([bare, tx("0xb", 100)])
        expect(insertedRows.map(r => r.hash)).toEqual(["0xb"])
    })

    it("stores the signed timestamp and nonce, not the ones the peer put beside them", async () => {
        const relayed = { ...tx("0xa", 100), timestamp: "bad", nonce: "bad" }
        await Mempool.receive([relayed])
        expect(insertedRows).toHaveLength(1)
        expect(insertedRows[0].timestamp).toBe(1_700_000_000_000)
        expect(insertedRows[0].nonce).toBe(7)
    })

    it("queues a merged tx for this node's round, not the block the peer put beside it", async () => {
        // A round reads its txs by this column, and the insert writes it on a
        // row this node already holds, so it carries the round this node is in.
        await Mempool.receive([
            { ...tx("0xlater", 100), blockNumber: 9999 },
            { ...tx("0xearlier", 100), blockNumber: -7 },
            tx("0xa", 100),
        ])
        expect(insertedRows.map(r => [r.hash, r.blockNumber])).toEqual([
            ["0xlater", 100],
            ["0xearlier", 100],
            ["0xa", 100],
        ])
    })

    it("drops a tx whose unsigned integer columns Postgres cannot store and keeps the rest", async () => {
        // One such row would fail the insert of every tx merged with it.
        await Mempool.receive([
            { ...tx("0xblock", 100), blockNumber: "bad" },
            { ...tx("0xnull", 100), blockNumber: null },
            tx("0xfraction", 99.5),
            { ...tx("0xhuge", 100), blockNumber: 2 ** 31 },
            tx("0xa", 100),
        ])
        expect(insertedRows.map(r => r.hash)).toEqual(["0xa"])
    })

    it("drops a tx nested past the serializers' stack and keeps the rest", async () => {
        // A peer's merge reply with such a tx made every member's sizing
        // throw and sit the round out.
        let deep: unknown[] = []
        for (let i = 0; i < 100_000; i++) deep = [deep]
        const poison = tx("0xdeep", 100)
        ;(poison.content as any).data = ["storageProgram", deep]
        const res = await Mempool.receive([poison, tx("0xa", 100)])
        expect(res.success).toBe(true)
        expect(insertedRows.map(r => r.hash)).toEqual(["0xa"])
    })

    it("skips txs already in the mempool without querying the chain for them", async () => {
        mempoolRows = [{ hash: "0xheld" }]
        await Mempool.receive([tx("0xheld", 100), tx("0xnew", 100)])
        expect(insertedRows.map(r => r.hash)).toEqual(["0xnew"])
        const queried = getExistingTransactionHashes.mock.calls[0][0] as string[]
        expect(queried).toEqual(["0xnew"])
    })

    it("returns success with an empty diff when everything incoming is known", async () => {
        mempoolRows = [{ hash: "0xheld" }]
        const res = await Mempool.receive([tx("0xheld", 100)])
        expect(res.success).toBe(true)
        expect(insertedRows).toHaveLength(0)
    })

    it("answers an empty request with the pool it holds for the round", async () => {
        // A member with an empty pool, or one asking for the next page of
        // ours, sends no txs and still needs ours back.
        mempoolRows = [tx("0xa", 100), { ...tx("0xnext", 100), blockNumber: 101 }]
        const res = await Mempool.receive([])
        expect(res.success).toBe(true)
        expect(res.mempool.map(t => t.hash)).toEqual(["0xa"])
        expect(insertedRows).toHaveLength(0)
    })

    it("stores no unsigned extra a peer put beside the tx", async () => {
        const usage = spyOn(Mempool, "getUsage").mockResolvedValue({ count: 0, bytes: 0 })
        try {
            const relayed = { ...tx("0xa", 100), extra: { padding: "x".repeat(1000) } }
            await Mempool.receive([relayed], true, { mergePeer: "0xpeer" })
            expect(insertedRows).toHaveLength(1)
            expect(insertedRows[0].extra).toBeNull()
        } finally {
            usage.mockRestore()
        }
    })

    it("adds a peer's merge only up to the pool's merge ceiling", async () => {
        const { MERGE_POOL_CEILING_BYTES } = await import("@/utilities/constants")
        const { txStoredBytes } = await import("./mempoolLimits")
        const { mergeRowValues } = await import("./mempoolRow")
        const rowBytes = txStoredBytes(mergeRowValues(tx("0xa", 100)) as any)
        // Room for two more rows
        const usage = spyOn(Mempool, "getUsage").mockResolvedValue({
            count: 1,
            bytes: MERGE_POOL_CEILING_BYTES - 2 * rowBytes - 1,
        })
        try {
            await Mempool.receive(
                ["0xa", "0xb", "0xc", "0xd"].map(h => tx(h, 100)),
                true,
                { mergePeer: "0xpeer" },
            )
            expect(insertedRows.map(r => r.hash)).toEqual(["0xa", "0xb"])

            // Nor do the peers' replies to this node's own merge request
            insertedRows = []
            await Mempool.receive(["0xe", "0xf", "0x10"].map(h => tx(h, 100)))
            expect(insertedRows.map(r => r.hash)).toEqual(["0xe", "0xf"])

            // A rebuild restores a block's txs past it
            insertedRows = []
            await Mempool.receive([tx("0x11", 100)], false, { rebuild: true })
            expect(insertedRows.map(r => r.hash)).toEqual(["0x11"])
        } finally {
            usage.mockRestore()
        }
    })

    it("verifies at most MERGE_FEE_FREE_TXS_MAX txs with no fee debit per peer merge, on the merge lane", async () => {
        const { MERGE_FEE_FREE_TXS_MAX } = await import("@/utilities/constants")
        // The cap is judged before signatures; balances are another test's
        balanceCheckFork = false
        const paying = new Set(["0xpay1", "0xpay2"])
        const debit = spyOn(Mempool as any, "feePayerDebit").mockImplementation(((t: { hash: string }) =>
            paying.has(t.hash) ? { payer: "0xp", payerKey: "0xp", requiredDebit: 1n } : null) as any)
        const usage = spyOn(Mempool, "getUsage").mockResolvedValue({ count: 0, bytes: 0 })
        try {
            const free = Array.from({ length: MERGE_FEE_FREE_TXS_MAX + 40 }, (_, i) => tx(`0xf${i.toString(16)}`, 100))
            const batch = [...free.slice(0, 10), tx("0xpay1", 100), ...free.slice(10), tx("0xpay2", 100)]

            for (const options of [{ mergePeer: "0xpeer" }, { replySources: new Map<string, string>() }]) {
                poolValidate.mockClear()
                await Mempool.receive(structuredClone(batch), true, options)
                const verified = poolValidate.mock.calls.flatMap(call => (call[0] as Array<{ hash: string }>).map(t => t.hash))
                expect(verified).toHaveLength(MERGE_FEE_FREE_TXS_MAX + 2)
                expect(verified).toContain("0xpay1")
                expect(verified).toContain("0xpay2")
                // The first ones in the order sent are kept
                expect(verified.slice(0, 10)).toEqual(free.slice(0, 10).map(t => t.hash))
                expect(verified).not.toContain(free[free.length - 1].hash)
                expect(poolValidate.mock.calls.every(call => call[3] === "merge")).toBe(true)
            }

            // Consensus work (a rebuild) is not held to it and keeps its lane
            poolValidate.mockClear()
            await Mempool.receive(structuredClone(batch), false, { rebuild: true })
            const rebuilt = poolValidate.mock.calls.flatMap(call => (call[0] as Array<{ hash: string }>).map(t => t.hash))
            expect(rebuilt).toHaveLength(batch.length)
            expect(poolValidate.mock.calls.every(call => call[3] === "consensus")).toBe(true)

            // Where each member forges its own pool a cut would split the
            // committee: every tx is verified, still on the merge lane
            releasedListOn = false
            poolValidate.mockClear()
            await Mempool.receive(structuredClone(batch), true, { mergePeer: "0xpeer" })
            const own = poolValidate.mock.calls.flatMap(call => (call[0] as Array<{ hash: string }>).map(t => t.hash))
            expect(own).toHaveLength(batch.length)
            expect(poolValidate.mock.calls.every(call => call[3] === "merge")).toBe(true)
        } finally {
            debit.mockRestore()
            usage.mockRestore()
        }
    })

    it("holds no merge to the ceiling where each member forges its own pool", async () => {
        releasedListOn = false
        const { MERGE_POOL_CEILING_BYTES } = await import("@/utilities/constants")
        const usage = spyOn(Mempool, "getUsage").mockResolvedValue({ count: 1, bytes: MERGE_POOL_CEILING_BYTES })
        try {
            // A cut here would leave members with different pools, so different blocks
            await Mempool.receive(["0xa", "0xb"].map(h => tx(h, 100)), true, { mergePeer: "0xpeer" })
            expect(insertedRows.map(r => r.hash)).toEqual(["0xa", "0xb"])
        } finally {
            usage.mockRestore()
        }
    })

    it("does not let concurrent merges each spend the same room under the ceiling", async () => {
        // No other check takes the pool lock
        balanceCheckFork = false
        const { MERGE_POOL_CEILING_BYTES } = await import("@/utilities/constants")
        const { txStoredBytes } = await import("./mempoolLimits")
        const { mergeRowValues } = await import("./mempoolRow")
        const rowBytes = txStoredBytes(mergeRowValues(tx("0xa", 100)) as any)
        // Room for two rows, counting what earlier merges inserted; read as a
        // database round trip is, so both merges can read before either inserts
        const usage = spyOn(Mempool, "getUsage").mockImplementation(async () => {
            const inserted = insertedRows.length
            await new Promise(resolve => setTimeout(resolve, 5))
            return { count: inserted, bytes: MERGE_POOL_CEILING_BYTES - 2 * rowBytes - 1 + inserted * rowBytes }
        })
        try {
            await Promise.all([
                Mempool.receive(["0xa", "0xb"].map(h => tx(h, 100)), false, { mergePeer: "0xp1" }),
                Mempool.receive(["0xc", "0xd"].map(h => tx(h, 100)), false, { mergePeer: "0xp2" }),
            ])
            expect(insertedRows).toHaveLength(2)
        } finally {
            usage.mockRestore()
        }
    })

    it("checks a tx two members send at once only for the first request", async () => {
        balanceCheckFork = false
        poolValidate.mockClear()
        await Promise.all([
            Mempool.receive(["0xa", "0xb", "0xb"].map(h => tx(h, 100)), false, { mergePeer: "0xp1" }),
            Mempool.receive(["0xb", "0xc"].map(h => tx(h, 100)), false, { mergePeer: "0xp2" }),
        ])
        const verified = poolValidate.mock.calls.flatMap(call => (call[0] as Array<{ hash: string }>).map(t => t.hash))
        expect(verified.sort()).toEqual(["0xa", "0xb", "0xc"])
        expect(insertedRows.map((row: { hash: string }) => row.hash).sort()).toEqual(["0xa", "0xb", "0xc"])
        // Nothing stays marked once both requests are done
        poolValidate.mockClear()
        await Mempool.receive([tx("0xd", 100)], false, { mergePeer: "0xp2" })
        expect(poolValidate.mock.calls).toHaveLength(1)
    })

    it("answers an empty request with nothing when no diff is wanted", async () => {
        mempoolRows = [tx("0xa", 100)]
        expect((await Mempool.receive([], false)).mempool).toEqual([])
    })

    it("drops a tx admission would refuse before the chain is queried by its hash", async () => {
        // Postgres refuses U+0000 in the lookup's parameter, which would fail
        // the whole merge rather than this tx.
        await Mempool.receive([tx("0xbad\u0000", 100), tx("0xnew", 100)])
        expect(insertedRows.map(r => r.hash)).toEqual(["0xnew"])
        const queried = getExistingTransactionHashes.mock.calls[0][0] as string[]
        expect(queried).toEqual(["0xnew"])
    })

    it("rejects a tx whose edits the node would not generate", async () => {
        // This ingress is unauthenticated and handleGCR applies gcr_edits of
        // any type as written, so an edit the signed body does not imply is an
        // unauthenticated state change.
        editsVerdict.ok = false
        editsVerdict.reason = "gcr_edits do not match regenerated set"

        await Mempool.receive([tx("0xforged", 100)])

        expect(insertedRows).toHaveLength(0)
        expect(
            logError.mock.calls.filter(c =>
                String(c[0]).includes("gcr_edits do not match regenerated set"),
            ),
        ).toHaveLength(1)

        editsVerdict.ok = true
        editsVerdict.reason = undefined
    })
})

const seatVerdicts = new Map<string, { success: boolean; message: string; unreachable?: boolean }>()
const handleStakingTx = jest.fn(async (t: { hash: string }, _options?: unknown) =>
    seatVerdicts.get(t.hash),
)
jest.mock("src/libs/network/routines/transactions/handleStakingTx", () => ({
    handleStakingTx,
}))

const seatTx = (hash: string) => {
    const t = tx(hash, 100)
    t.content = { ...t.content, type: "validatorStake" }
    return t
}

/**
 * A pool whose rows are `rows`, recording the hashes deleted from it: by
 * hash, or by the age sweep's signed timestamp before `cutoff`.
 */
function seatPool(rows: any[]) {
    const deleted: string[] = []
    ;(Mempool as any).repo = {
        find: jest.fn(async () => rows.filter(r => !deleted.includes(r.hash))),
        // The pool's usage, which merges are held under (Mempool.getUsage)
        query: jest.fn(async () => [{ count: rows.length, bytes: 0 }]),
        createQueryBuilder: deleteBuilder(({ hashes, cutoff }) => {
            const removed = rows
                .filter(r => !deleted.includes(r.hash))
                .filter(r => (hashes ? hashes.includes(r.hash) : r.content.timestamp < cutoff))
                .map(r => r.hash)
            deleted.push(...(hashes ?? removed))
            return removed
        }),
    }
    return deleted
}

function resetSeatRejudge() {
    ;(Mempool as any).pendingSeatRefusals.clear()
    ;(Mempool as any).pendingSeatVerdicts.clear()
    handleStakingTx.mockClear()
    handleStakingTx.mockImplementation(async (t: { hash: string }) => seatVerdicts.get(t.hash))
}

describe("a gossiped seat transaction", () => {
    beforeEach(() => {
        resetSeatRejudge()
        resetSeatAdmissionForTesting()
        nftGatingOn = true
    })
    afterEach(() => {
        nftGatingOn = false
    })

    it("enters the pool only once Solana confirms its proof, using admission caches on intake", async () => {
        seatVerdicts.set("0xheld", { success: true, message: "ok" })
        seatVerdicts.set("0xinvented", { success: false, message: "NFT proof invalid" })
        seatVerdicts.set("0xdown", { success: false, message: "timed out", unreachable: true })

        expect(await Mempool.gossipSeatRefusal(seatTx("0xheld"))).toBeNull()
        expect(await Mempool.gossipSeatRefusal(seatTx("0xinvented"))).toBe("NFT proof invalid")
        expect(await Mempool.gossipSeatRefusal(seatTx("0xdown"))).toBe("timed out")
        expect(handleStakingTx.mock.calls.map(c => c[1])).toEqual([
            { fresh: false, lane: "intake", parallel: true },
            { fresh: false, lane: "intake", parallel: true },
            { fresh: false, lane: "intake", parallel: true },
        ])
        // Only the confirmed one may enter a candidate of this node.
        expect(seatAdmittedHere("0xheld")).toBe(true)
        expect(seatAdmittedHere("0xinvented")).toBe(false)
        expect(seatAdmittedHere("0xdown")).toBe(false)
    })

    it("is not judged before nftValidatorGating, nor is any other type", async () => {
        expect(await Mempool.gossipSeatRefusal(tx("0xpay", 100))).toBeNull()
        nftGatingOn = false
        expect(await Mempool.gossipSeatRefusal(seatTx("0xinvented"))).toBeNull()
        expect(handleStakingTx).not.toHaveBeenCalled()
    })
})

describe("the round's seat transactions", () => {
    const realLockedHashes = (Mempool as any).lockedHashes
    let locked = new Set<string>()
    const hashes = (n: number) => Array.from({ length: n }, (_, i) => `0x${i.toString(16).padStart(4, "0")}`)

    beforeEach(() => {
        nftGatingOn = true
        locked = new Set()
        ;(Mempool as any).lockedHashes = () => new Set(locked)
        resetSeatAdmissionForTesting()
        for (const hash of hashes(SEAT_TXS_JUDGED_PER_BATCH + 2)) recordSeatVerdict(hash, { success: true })
    })
    afterEach(() => {
        nftGatingOn = false
        ;(Mempool as any).lockedHashes = realLockedHashes
        resetSeatAdmissionForTesting()
    })

    it("take only what this node admitted itself, leaving the rest pooled", async () => {
        const seats = hashes(3)
        recordSeatVerdict(seats[1], { success: false, message: "NFT proof invalid" } as any)
        recordSeatVerdict(seats[2], { success: false, unreachable: true })
        const kept = (await Mempool.boundSeatTransactions([...seats, "0xfeed"].map(seatTx))).map(t => t.hash)
        // A refusal withdraws the admission; an unanswered read leaves it.
        expect(kept).toEqual([seats[0], seats[2]])
    })

    it("take a seat tx a merge admitted", async () => {
        resetSeatAdmissionForTesting()
        resetSeatRejudge()
        seatVerdicts.set("0xmerged", { success: true, message: "ok" })
        await Mempool.receive([seatTx("0xmerged")])
        expect((await Mempool.boundSeatTransactions([seatTx("0xmerged")])).map(t => t.hash)).toEqual(["0xmerged"])
    })

    it("are the lowest hashes of the pool, whichever member holds more of them", async () => {
        const seats = hashes(SEAT_TXS_JUDGED_PER_BATCH + 1)
        // One member pooled them all; a peer's merge imported only the lowest ones.
        const full = [...seats].reverse().map(seatTx)
        const peer = seats.slice(0, SEAT_TXS_JUDGED_PER_BATCH).map(seatTx)
        const bound = async (pool: any[]) =>
            (await Mempool.boundSeatTransactions([tx("0xpay", 100), ...pool])).map(t => t.hash).sort()
        expect(await bound(full)).toEqual(await bound(peer))
        expect(await bound(full)).not.toContain(seats[SEAT_TXS_JUDGED_PER_BATCH])
        expect(await bound(full)).toContain("0xpay")
    })

    it("give no slot to a seat tx whose nonce cannot run this round", async () => {
        const { default: GCR } = await import("./gcr/gcr")
        const confirmed: Record<string, number> = { ["0x" + "aa".repeat(32)]: 5, ["0x" + "bb".repeat(32)]: 9 }
        const nonces = spyOn(GCR, "getAccountNonces").mockImplementation((async (keys: string[]) =>
            Object.fromEntries(keys.map(k => [k, confirmed[k] ?? 0]))) as any)
        const withNonce = (t: any, account: string, nonce: number) => {
            t.content = { ...t.content, nonce, gcr_edits: [{ type: "nonce", operation: "add", account, amount: 1 }] }
            return t
        }
        try {
            const attacker = "0x" + "aa".repeat(32)
            const honest = "0x" + "bb".repeat(32)
            // Lower hashes than the honest tx, nonces far past the confirmed 5
            const gapped = Array.from({ length: SEAT_TXS_JUDGED_PER_BATCH + 4 }, (_, i) =>
                withNonce({ ...seatTx(`0x0${i.toString(16).padStart(4, "0")}`), content: { ...seatTx("0x").content, type: "validatorUnstake" } }, attacker, 100 + i))
            const ready = withNonce(seatTx("0xf0"), honest, 10)
            // Runnable after the sender's other pooled tx takes nonce 10
            const chained = withNonce(seatTx("0xf1"), honest, 11)
            const behind = withNonce(seatTx("0xf2"), honest, 9)
            for (const t of [...gapped, ready, chained, behind]) recordSeatVerdict(t.hash, { success: true })

            const kept = (await Mempool.boundSeatTransactions([...gapped, ready, chained, behind])).map(t => t.hash)
            expect(kept).toEqual([ready.hash, chained.hash])

            // Without the tx before it, the chained one waits too
            const alone = (await Mempool.boundSeatTransactions([...gapped, chained])).map(t => t.hash)
            expect(alone).toEqual([])
        } finally {
            nonces.mockRestore()
        }
    })

    it("give a seat tx its slot only with the seat tx its nonce follows", async () => {
        const { default: GCR } = await import("./gcr/gcr")
        const nonces = spyOn(GCR, "getAccountNonces").mockImplementation((async (keys: string[]) =>
            Object.fromEntries(keys.map(k => [k, 3]))) as any)
        const withNonce = (t: any, account: string, nonce: number) => {
            t.content = { ...t.content, nonce, gcr_edits: [{ type: "nonce", operation: "add", account, amount: 1 }] }
            return t
        }
        try {
            // Each account's second tx hashes below every first tx
            const account = (i: number) => "0x" + (i + 1).toString(16).padStart(2, "0").repeat(32)
            const firsts = Array.from({ length: SEAT_TXS_JUDGED_PER_BATCH }, (_, i) =>
                withNonce(seatTx(`0xf${i.toString(16).padStart(4, "0")}`), account(i), 4))
            const seconds = Array.from({ length: SEAT_TXS_JUDGED_PER_BATCH }, (_, i) =>
                withNonce(seatTx(`0x0${i.toString(16).padStart(4, "0")}`), account(i), 5))
            const all = [...firsts, ...seconds]
            for (const t of all) recordSeatVerdict(t.hash, { success: true })

            const kept = new Set((await Mempool.boundSeatTransactions(all)).map(t => t.hash))
            expect(kept.size).toBe(SEAT_TXS_JUDGED_PER_BATCH)
            // Whole chains: half the accounts, both txs each, all of which run
            const half = SEAT_TXS_JUDGED_PER_BATCH / 2
            for (let i = 0; i < SEAT_TXS_JUDGED_PER_BATCH; i++) {
                expect(kept.has(firsts[i].hash)).toBe(i < half)
                expect(kept.has(seconds[i].hash)).toBe(i < half)
            }
        } finally {
            nonces.mockRestore()
        }
    })

    it("keep the locked block's txs and every tx before nftValidatorGating", async () => {
        const seats = hashes(SEAT_TXS_JUDGED_PER_BATCH + 2)
        locked = new Set([seats[SEAT_TXS_JUDGED_PER_BATCH + 1]])
        const kept = (await Mempool.boundSeatTransactions(seats.map(seatTx))).map(t => t.hash)
        expect(kept).toEqual([...seats.slice(0, SEAT_TXS_JUDGED_PER_BATCH), seats[SEAT_TXS_JUDGED_PER_BATCH + 1]])
        nftGatingOn = false
        expect(await Mempool.boundSeatTransactions(seats.map(seatTx))).toHaveLength(SEAT_TXS_JUDGED_PER_BATCH + 2)
    })
})

describe("the own-pool seat re-judge", () => {
    const realLockedHashes = (Mempool as any).lockedHashes
    let locked = new Set<string>()
    beforeEach(() => {
        resetReceiveState()
        resetSeatRejudge()
        nftGatingOn = true
        locked = new Set()
        ;(Mempool as any).lockedHashes = () => new Set(locked)
    })
    afterEach(() => {
        nftGatingOn = false
        ;(Mempool as any).lockedHashes = realLockedHashes
    })

    it("judges nothing again before nftValidatorGating", async () => {
        nftGatingOn = false
        seatPool([seatTx("0xmoved")])
        expect((await Mempool.startSeatRejudge()).size).toBe(0)
        expect(handleStakingTx).not.toHaveBeenCalled()
    })

    it("records what a healthy Solana now refuses, reading fresh, and drops it at the next round start", async () => {
        const deleted = seatPool([seatTx("0xmoved"), seatTx("0xheld"), seatTx("0xdown"), tx("0xpay", 100)])
        seatVerdicts.set("0xmoved", { success: false, message: "nft.owner no longer holds the NFT" })
        seatVerdicts.set("0xheld", { success: true, message: "ok" })
        seatVerdicts.set("0xdown", { success: false, message: "timed out", unreachable: true })

        expect([...(await Mempool.startSeatRejudge()).keys()]).toEqual(["0xmoved"])
        expect(deleted).toEqual([])
        // Past the admission caches, so the pool matches what peers read now.
        expect(handleStakingTx.mock.calls.map(c => c[1])).toEqual([
            { fresh: true, lane: "pool" },
            { fresh: true, lane: "pool" },
            { fresh: true, lane: "pool" },
        ])

        expect(await Mempool.applySeatRefusals(101)).toEqual(["0xmoved"])
        expect(deleted).toEqual(["0xmoved"])
        // Applied once.
        expect(await Mempool.applySeatRefusals(101)).toEqual([])
    })

    it("leaves a tx refused mid-round in the pool for that round; the next round start drops it unless locked", async () => {
        const deleted = seatPool([seatTx("0xX")])
        let refuse: () => void = () => {}
        handleStakingTx.mockImplementation(
            () =>
                new Promise(resolve => {
                    refuse = () => resolve({ success: false, message: "nft.owner no longer holds the NFT" })
                }),
        )
        // The round starts the re-judge and reads its pool while Solana is read.
        const rejudge = Mempool.startSeatRejudge()
        expect(await Mempool.applySeatRefusals(101)).toEqual([])
        expect((await Mempool.getMempool()).map(t => t.hash)).toEqual(["0xX"])
        // The refusal lands after the pool read, before the precommit.
        for (let i = 0; i < 20; i++) await Promise.resolve()
        refuse()
        await rejudge
        expect(deleted).toEqual([])
        expect((await Mempool.getMempool()).map(t => t.hash)).toEqual(["0xX"])

        // The precommit locks the block with X: the next round keeps it.
        locked.add("0xX")
        expect(await Mempool.applySeatRefusals(101)).toEqual([])
        expect(deleted).toEqual([])
    })

    it("keeps a round's seat eligibility fixed: the re-judge's verdicts apply at the next round start", async () => {
        seatPool([seatTx("0xmoved"), seatTx("0xlate")])
        recordSeatVerdict("0xmoved", { success: true })
        seatVerdicts.set("0xmoved", { success: false, message: "nft.owner no longer holds the NFT" })
        seatVerdicts.set("0xlate", { success: true, message: "ok" })
        await Mempool.startSeatRejudge()
        // Landed mid-round: the candidate still sees what it saw at the round's start.
        expect(seatAdmittedHere("0xmoved")).toBe(true)
        expect(seatAdmittedHere("0xlate")).toBe(false)
        const before = (await Mempool.boundSeatTransactions([seatTx("0xmoved"), seatTx("0xlate")])).map(t => t.hash)
        expect(before).toEqual(["0xmoved"])

        await Mempool.applySeatRefusals(101)
        expect(seatAdmittedHere("0xmoved")).toBe(false)
        expect(seatAdmittedHere("0xlate")).toBe(true)
    })

    it("records the seat txs it drops as dropped, not final, and nothing it keeps", async () => {
        seatPool([seatTx("0xmoved"), seatTx("0xdown")])
        seatVerdicts.set("0xmoved", { success: false, message: "nft.owner no longer holds the NFT" })
        seatVerdicts.set("0xdown", { success: false, message: "timed out", unreachable: true })
        await Mempool.startSeatRejudge()
        expect(getDroppedTx("0xmoved")).toBeNull()
        await Mempool.applySeatRefusals(101)
        expect(getDroppedTx("0xmoved")).toMatchObject({ reason: "seat_refused" })
        expect(getDroppedTx("0xdown")).toBeNull()
    })

    it("keeps the reason of the age sweep that removed a refused seat tx first", async () => {
        seatPool([seatTx("0xX")])
        seatVerdicts.set("0xX", { success: false, message: "moved" })
        await Mempool.startSeatRejudge()
        // Signed past the pool lifetime: the sweep takes it before the round start.
        expect(await Mempool.pruneExpiredByAge(Date.now(), true)).toBe(1)
        expect(getDroppedTx("0xX")).toMatchObject({ reason: "expired" })
        // Still the refusal it was queued for, but its delete removes nothing.
        expect(await Mempool.applySeatRefusals(101)).toEqual(["0xX"])
        expect(getDroppedTx("0xX")).toMatchObject({ reason: "expired" })
    })

    it("drops a refused tx at the next round start when no lock holds it", async () => {
        const deleted = seatPool([seatTx("0xX")])
        seatVerdicts.set("0xX", { success: false, message: "moved" })
        await Mempool.startSeatRejudge()
        expect(await Mempool.applySeatRefusals(101)).toEqual(["0xX"])
        expect(deleted).toEqual(["0xX"])
    })

    it("never drops a tx of the candidate an open prevote names", async () => {
        const deleted = seatPool([seatTx("0xX")])
        seatVerdicts.set("0xX", { success: false, message: "moved" })
        await Mempool.startSeatRejudge()
        expect(await Mempool.applySeatRefusals(101, new Set(["0xX"]))).toEqual([])
        expect(deleted).toEqual([])
    })

    it("does not judge the locked block's txs at all", async () => {
        locked.add("0xlocked")
        seatPool([seatTx("0xlocked"), seatTx("0xloose")])
        seatVerdicts.set("0xlocked", { success: false, message: "moved" })
        seatVerdicts.set("0xloose", { success: false, message: "moved" })
        expect([...(await Mempool.startSeatRejudge()).keys()]).toEqual(["0xloose"])
        expect(handleStakingTx.mock.calls.map(c => (c[0] as { hash: string }).hash)).toEqual(["0xloose"])
    })

    it("runs one at a time, and the round does not wait for it", async () => {
        let finish: () => void = () => {}
        handleStakingTx.mockImplementation(
            () => new Promise(resolve => (finish = () => resolve({ success: true, message: "ok" }))),
        )
        seatPool([seatTx("0xmine")])
        const first = Mempool.startSeatRejudge()
        expect(Mempool.startSeatRejudge()).toBe(first)
        for (let i = 0; i < 20; i++) await Promise.resolve()
        expect(handleStakingTx).toHaveBeenCalledTimes(1)
        finish()
        expect((await first).size).toBe(0)
        const next = Mempool.startSeatRejudge()
        expect(next).not.toBe(first)
        for (let i = 0; i < 20; i++) await Promise.resolve()
        finish()
        await next
    })
})

describe("bounded seat judgement", () => {
    // Hashes in a known order, offered in another.
    const hashes = Array.from({ length: 30 }, (_, i) => `0xs${String(i).padStart(2, "0")}`)
    const lowest = hashes.slice(0, SEAT_TXS_JUDGED_PER_BATCH)
    const shuffled = (order: number[]) => order.map(i => seatTx(hashes[i]))
    const reversed = hashes.map((_, i) => 29 - i)
    const interleaved = hashes.map((_, i) => (i % 2 === 0 ? i / 2 + 15 : (i - 1) / 2))

    beforeEach(() => {
        resetReceiveState()
        resetSeatRejudge()
        nftGatingOn = true
        for (const hash of hashes) seatVerdicts.set(hash, { success: true, message: "ok" })
    })
    afterEach(() => {
        nftGatingOn = false
        jest.useRealTimers()
    })

    const judgedHashes = () => handleStakingTx.mock.calls.map(c => (c[0] as { hash: string }).hash).sort()

    it("judges the same lowest-hash seat txs of a received batch whatever order they arrive in", async () => {
        await Mempool.receive([...shuffled(reversed), tx("0xpay", 100)])
        expect(judgedHashes()).toEqual(lowest)
        expect(insertedRows.map(r => r.hash).sort()).toEqual([...lowest, "0xpay"].sort())

        resetReceiveState()
        handleStakingTx.mockClear()
        await Mempool.receive(shuffled(interleaved))
        expect(judgedHashes()).toEqual(lowest)
        expect(insertedRows.map(r => r.hash).sort()).toEqual(lowest)
    })

    it("re-judges the same lowest-hash own seat txs whatever order the pool reads in", async () => {
        for (const hash of hashes) seatVerdicts.set(hash, { success: false, message: "moved" })
        seatPool(shuffled(reversed))
        expect([...(await Mempool.startSeatRejudge()).keys()].sort()).toEqual(lowest)
        expect(judgedHashes()).toEqual(lowest)

        resetSeatRejudge()
        seatPool(shuffled(interleaved))
        expect([...(await Mempool.startSeatRejudge()).keys()].sort()).toEqual(lowest)
        expect(judgedHashes()).toEqual(lowest)
    })

    it("counts a verdict not back within SEAT_JUDGE_TIMEOUT_MS as unanswered and keeps its tx", async () => {
        jest.useFakeTimers()
        handleStakingTx.mockImplementation(async (t: { hash: string }) =>
            t.hash === "0xslow" ? new Promise(() => {}) : seatVerdicts.get(t.hash),
        )
        seatVerdicts.set("0xgone", { success: false, message: "moved" })
        seatPool([seatTx("0xslow"), seatTx("0xgone")])
        const done = Mempool.startSeatRejudge()
        for (let i = 0; i < 20; i++) await Promise.resolve()
        jest.advanceTimersByTime(SEAT_JUDGE_TIMEOUT_MS)
        expect([...(await done).keys()]).toEqual(["0xgone"])
    })
})

describe("seat transactions of a locked block", () => {
    const realLockedHashes = (Mempool as any).lockedHashes
    beforeEach(() => {
        resetReceiveState()
        resetSeatRejudge()
        nftGatingOn = true
        ;(Mempool as any).lockedHashes = () => new Set(["0xlocked"])
        seatVerdicts.set("0xlocked", { success: false, message: "nft.owner no longer holds the NFT" })
        seatVerdicts.set("0xloose", { success: false, message: "nft.owner no longer holds the NFT" })
    })
    afterEach(() => {
        nftGatingOn = false
        ;(Mempool as any).lockedHashes = realLockedHashes
    })

    it("are taken in for a rebuild without a Solana judgement, so the locked block rebuilds", async () => {
        ;(Mempool as any).lockedHashes = () => new Set()
        await Mempool.receive([seatTx("0xlocked")], false, { rebuild: true })
        expect(insertedRows.map(r => r.hash)).toEqual(["0xlocked"])
        expect(handleStakingTx).not.toHaveBeenCalled()
    })

    it("are not judged again when a peer sends them in a merge", async () => {
        await Mempool.receive([seatTx("0xlocked"), seatTx("0xloose")])
        expect(insertedRows.map(r => r.hash)).toEqual(["0xlocked"])
        expect(handleStakingTx.mock.calls.map(c => (c[0] as { hash: string }).hash)).toEqual(["0xloose"])
    })
})

describe("Mempool.receive seat transactions", () => {
    beforeEach(resetReceiveState)
    afterEach(() => {
        nftGatingOn = false
    })

    it("judges them again with a fresh Solana read, leaving out the unanswered ones", async () => {
        nftGatingOn = true
        const seat = (hash: string) => {
            const t = tx(hash, 100)
            t.content = { ...t.content, type: "validatorStake" }
            return t
        }
        seatVerdicts.set("0xseat-ok", { success: true, message: "ok" })
        seatVerdicts.set("0xseat-down", { success: false, message: "timed out", unreachable: true })
        seatVerdicts.set("0xseat-bad", { success: false, message: "proof rejected" })
        handleStakingTx.mockClear()

        await Mempool.receive([seat("0xseat-ok"), seat("0xseat-down"), seat("0xseat-bad"), tx("0xpay", 100)])

        expect(insertedRows.map(r => r.hash).sort()).toEqual(["0xpay", "0xseat-ok"])
        expect(handleStakingTx).toHaveBeenCalledTimes(3)
        for (const call of handleStakingTx.mock.calls) expect(call[1]).toEqual({ fresh: true, lane: "pool" })
    })
})

describe("Mempool.receive per-sender cap", () => {
    beforeEach(resetReceiveState)

    const SENDER = "0x" + "ab".repeat(32)
    const fromSender = (hash: string, nonce: number) => {
        const t = tx(hash, 100)
        t.content = { ...t.content, from: SENDER, nonce }
        return t
    }
    function installNonceRows(confirmed = 0, queued: ReturnType<typeof tx>[] = []) {
        blockCapsOn = true
        const repo = Mempool.repo as any
        repo.manager = { getRepository: () => ({ find: async () => [{ pubkey: SENDER, nonce: confirmed }] }) }
        const query = repo.query
        repo.query = (sql: string, ...args: unknown[]) => sql.includes("AS nonce_content")
            ? [...insertedRows, ...queued].map(row => ({ hash: row.hash, nonce_content: row.content }))
            : query(sql, ...args)
    }

    function transfer(nonce: number) {
        const t = fromSender("0xrun" + nonce, nonce)
        t.content.type = "native"
        return t
    }

    it("uses the pending height and canonical signing key at activation", async () => {
        installNonceRows(3)
        const row = transfer(4)
        row.content.from = "0xother"
        row.content.from_ed25519_address = SENDER.slice(2)
        await Mempool.receive([row], false)
        expect(insertedRows).toHaveLength(1)
        expect(Mempool.gapped.bytes).toBe(0)
    })

    it("moves an identical queued hash into the round while keeping its reservation", async () => {
        const row = transfer(2)
        installNonceRows(0, [{ ...row, blockNumber: 101 }])
        const { MEMPOOL_MAX_GAPPED_BYTES } = await import("@/utilities/constants")
        Mempool.gapped.note(row.hash, MEMPOOL_MAX_GAPPED_BYTES)
        await Mempool.receive([row], false)
        expect(insertedRows).toMatchObject([{ hash: row.hash, blockNumber: 100 }])
        expect(Mempool.gapped.bytes).toBe(MEMPOOL_MAX_GAPPED_BYTES)
    })

    for (const reverse of [false, true]) {
        it("checks a challenge against the retained merge prefix, reversed " + reverse, async () => {
            installNonceRows()
            const first = transfer(1)
            const second = transfer(2)
            second.content.type = "validatorChallenge"
            await Mempool.receive(reverse ? [second, first] : [first, second], false)
            expect(insertedRows.map(row => row.hash)).toEqual([first.hash, second.hash])
        })

        it("keeps a contiguous run inside the signing account window, reversed " + reverse, async () => {
            installNonceRows(3)
            const rows = Array.from({ length: 21 }, (_, i) => transfer(i + 1))
            for (const row of rows) {
                row.content.from_ed25519_address = SENDER
                row.content.from = "0xother"
            }
            await Mempool.receive(reverse ? rows.reverse() : rows, false)
            expect(insertedRows.map(r => Number(r.nonce))).toEqual(Array.from({ length: 16 }, (_, i) => i + 4))
            expect(Mempool.gapped.bytes).toBe(0)
        })
    }

    it("refuses duplicate executable nonces within and across merges", async () => {
        installNonceRows()
        const duplicate = { ...transfer(1), hash: "0xsecond" }
        await Mempool.receive([duplicate, transfer(1)], false)
        expect(insertedRows).toHaveLength(1)
        await Mempool.receive([{ ...transfer(1), hash: "0xthird" }], false)
        expect(insertedRows).toHaveLength(1)
    })

    it("shares the waiting count across merges and accounts for pooled bytes", async () => {
        installNonceRows()
        await Mempool.receive([transfer(4), transfer(3), transfer(2)], false)
        await Mempool.receive([transfer(6), transfer(5)], false)
        expect(insertedRows.map(r => r.nonce)).toEqual([2, 3, 4, 5])
        expect(Mempool.gapped.hashes).toEqual(insertedRows.map(r => String(r.hash)))
        await Mempool.receive([transfer(1), transfer(6)], false)
        expect(insertedRows.slice(-2).map(r => r.nonce)).toEqual([1, 6])
    })

    it("applies the shared byte budget to the entire merge", async () => {
        installNonceRows()
        const { MEMPOOL_MAX_GAPPED_BYTES } = await import("@/utilities/constants")
        Mempool.gapped.note("held", MEMPOOL_MAX_GAPPED_BYTES)
        ;(Mempool.repo as any).find = async () => [{ hash: "held" }]
        const other = transfer(2)
        other.content.from = "0x" + "cd".repeat(32)
        other.hash = "0xother"
        await Mempool.receive([other, transfer(1), transfer(2)], false)
        expect(insertedRows.map(r => r.nonce)).toEqual([1, 2])
    })

    it("does not charge a failed insert to the shared budget", async () => {
        installNonceRows()
        const { chunkedInsert } = await import("./chainDb")
        ;(chunkedInsert as any).mockRejectedValueOnce(new Error("insert failed"))
        const errors = spyOn(console, "error").mockImplementation(() => {})
        try {
            await Mempool.receive([transfer(2)], false)
            expect(insertedRows).toEqual([])
            expect(Mempool.gapped.bytes).toBe(0)
            await Mempool.receive([transfer(2)], false)
            expect(Mempool.gapped.bytes).toBeGreaterThan(0)
        } finally {
            errors.mockRestore()
        }
    })

    it("applies the challenge nonce restriction only to ordinary merges", async () => {
        blockCapsOn = true
        const repo = Mempool.repo as any
        repo.manager = { getRepository: () => ({ find: async () => [] }) }
        for (const rebuild of [false, true]) {
            const t = fromSender("0xchallenge" + rebuild, 2)
            t.content.type = "validatorChallenge"
            await Mempool.receive([t], false, { rebuild })
        }
        expect(insertedRows.map(r => r.hash)).toEqual(["0xchallengetrue"])
    })

    for (const lockedCandidate of [false, true]) {
        it("restores the requested nonce run with lockedCandidate=" + lockedCandidate, async () => {
            blockCapsOn = true
            const repo = Mempool.repo as any
            repo.manager = { getRepository: () => ({ find: async () => [] }) }
            const rows = Array.from({ length: 18 }, (_, i) => fromSender("0xrestore" + i, i + 1))
            for (const row of rows) row.content.type = "native"
            await Mempool.receive(rows, false, { rebuild: true, lockedCandidate })
            expect(insertedRows.map(r => r.hash)).toEqual(rows.map(r => r.hash))
        })
    }

    // The sender already holds the admission cap (64) in this pool.
    const fullHold = () =>
        Array.from({ length: 64 }, (_, i) => ({
            hash: `0xheld${i}`,
            sender: SENDER,
            nonce: String(i + 10),
        }))

    it("holds merged-in txs to the sender cap under blockCaps, keeping the lowest nonces", async () => {
        blockCapsOn = true
        heldBySender = fullHold()
        await Mempool.receive([fromSender("0xlow", 1), fromSender("0xhigh", 500)])
        // 0xlow outranks the held nonce 73, which leaves; 0xhigh does not fit.
        expect(insertedRows.map(r => r.hash)).toEqual(["0xlow"])
        expect(deletedHashes).toEqual(["0xheld63"])
    })

    it("records the held tx it evicts as dropped, not final, and not the merged tx it refuses", async () => {
        blockCapsOn = true
        heldBySender = fullHold()
        await Mempool.receive([fromSender("0xlow", 1), fromSender("0xhigh", 500)])
        expect(getDroppedTx("0xheld63")).toMatchObject({ reason: "evicted_sender_cap" })
        // Never in this pool, so never dropped from it.
        expect(getDroppedTx("0xhigh")).toBeNull()
    })

    // Another removal takes `hash` between the cap's read and its delete.
    const goneAfterRead = (hash: string) => {
        const read = (Mempool as any).repo.query
        ;(Mempool as any).repo.query = jest.fn(async (...args: unknown[]) => {
            const rows = await read(...args)
            heldBySender = heldBySender.filter(row => row.hash !== hash)
            recordDropped([hash], "expired")
            return rows
        })
    }

    it("records and counts as evicted only the held txs its delete removed", async () => {
        blockCapsOn = true
        heldBySender = fullHold()
        goneAfterRead("0xheld63")
        await Mempool.receive([fromSender("0xlow", 1), fromSender("0xlow2", 2)])
        expect(deletedHashes.sort()).toEqual(["0xheld62", "0xheld63"])
        expect(getDroppedTx("0xheld62")).toMatchObject({ reason: "evicted_sender_cap" })
        expect(getDroppedTx("0xheld63")).toMatchObject({ reason: "expired" })
        expect(rejections.filter(reason => reason === "evicted")).toHaveLength(1)
    })

    it("records and counts as evicted only the held txs the pool-wide cap's delete removed", async () => {
        heldBySender = [
            ...fullHold(),
            { hash: "0xheld64", sender: SENDER, nonce: "74" },
            { hash: "0xheld65", sender: SENDER, nonce: "75" },
        ]
        goneAfterRead("0xheld65")
        expect((await Mempool.capPoolSenders()).sort()).toEqual(["0xheld64", "0xheld65"])
        expect(getDroppedTx("0xheld64")).toMatchObject({ reason: "evicted_sender_cap" })
        expect(getDroppedTx("0xheld65")).toMatchObject({ reason: "expired" })
        expect(rejections.filter(reason => reason === "evicted")).toHaveLength(1)
    })

    it("keeps the sender cap when two merge exchanges overlap", async () => {
        blockCapsOn = true
        heldBySender = fullHold().slice(0, 63)
        await Promise.all([
            Mempool.receive([fromSender("0xa", 100)]),
            Mempool.receive([fromSender("0xb", 101)]),
        ])
        // Handled one after the other, the higher nonce gives way.
        expect(heldBySender).toHaveLength(64)
        expect(heldBySender.some(row => row.hash === "0xb")).toBe(false)
    })

    it("counts a tx it already holds once when it arrives again", async () => {
        // Held past lastBlockRef, or inserted by an overlapping exchange: the
        // hash check does not skip it, and the cap must not count it twice.
        blockCapsOn = true
        heldBySender = [
            ...fullHold().slice(0, 63),
            { hash: "0xagain", sender: SENDER, nonce: "5" },
        ]
        await Mempool.receive([fromSender("0xagain", 5)])
        expect(deletedHashes).toEqual([])
        expect(new Set(heldBySender.map(row => row.hash)).size).toBe(64)
    })

    it("evicts the held row of a tx that arrives again and no longer fits", async () => {
        blockCapsOn = true
        const hold = fullHold()
        heldBySender = hold
        const again = hold[63]
        await Mempool.receive([fromSender("0xlow", 1), fromSender(again.hash, Number(again.nonce))])
        expect(insertedRows.map(r => r.hash)).toEqual(["0xlow"])
        expect(deletedHashes).toEqual([again.hash])
    })

    it("trims a sender the local pool holds over the cap to what a peer's merge keeps", async () => {
        // The node's own txs skip the cap at admission, so its pool can hold
        // more of one sender than any peer keeps after the merge.
        blockCapsOn = true
        const own = Array.from({ length: 70 }, (_, i) =>
            fromSender(`0xown${i}`, i + 1),
        )
        await Mempool.receive(own)
        const peerKeeps = heldBySender.map(row => row.hash).sort()
        expect(peerKeeps).toHaveLength(64)

        resetReceiveState()
        const other = "0x" + "cd".repeat(32)
        heldBySender = [
            ...own.map(t => ({
                hash: t.hash,
                sender: SENDER,
                nonce: String(t.content.nonce),
            })),
            { hash: "0xother", sender: other, nonce: "1" },
        ]
        const evicted = await Mempool.capPoolSenders()
        expect(evicted.sort()).toEqual(own.slice(64).map(t => t.hash).sort())
        expect(
            heldBySender
                .filter(row => row.sender === SENDER)
                .map(row => row.hash)
                .sort(),
        ).toEqual(peerKeeps)
        expect(heldBySender.some(row => row.hash === "0xother")).toBe(true)
        for (const hash of evicted) {
            expect(getDroppedTx(hash)).toMatchObject({ reason: "evicted_sender_cap" })
        }
        expect(getDroppedTx("0xother")).toBeNull()
    })

    it("evicts nothing from a pool within the sender cap", async () => {
        heldBySender = fullHold()
        expect(await Mempool.capPoolSenders()).toEqual([])
        expect(deletedHashes).toEqual([])
    })

    describe("an identity tx whose proof only admission judges, under identityQuorum", () => {
        // 0xheld0 as such a tx, and 0xheld1 as an identity tx of a kind
        // apply checks again; the pool reads back the content of both.
        const identity = (hash: string, nonce: number, method: string) => {
            const t = fromSender(hash, nonce)
            t.content = { ...t.content, type: "identity", data: ["identity", { method }] }
            return t
        }
        const holdWithClaim = () => {
            mempoolRows = [
                identity("0xheld0", 10, "xm_identity_assign"),
                identity("0xheld1", 11, "xm_identity_remove"),
            ]
            return fullHold().map((row, i) => (i < 2 ? { ...row, type: "identity" } : row))
        }
        beforeEach(() => {
            blockCapsOn = true
        })

        it("gives it no sender slot when it is held", async () => {
            // A member that does not hold 0xheld0 has 63 txs of this sender
            // and room for one more, and for no second one.
            heldBySender = holdWithClaim()
            await Mempool.receive([fromSender("0xnext", 74), fromSender("0xlast", 75)])
            expect(insertedRows.map(r => r.hash)).toEqual(["0xnext"])
            expect(deletedHashes).toEqual([])
        })

        it("gives it no sender slot when it is pooled on a quorum's vouch, and removes no held tx for it", async () => {
            heldBySender = fullHold()
            await Mempool.receive(
                [identity("0xclaim", 1, "web2_identity_assign"), identity("0xremoval", 2, "xm_identity_remove")],
                false,
                { vouched: true },
            )
            // The kind apply checks again is held to the cap as any tx is.
            expect(insertedRows.map(r => r.hash)).toEqual(["0xclaim", "0xremoval"])
            expect(deletedHashes).toEqual(["0xheld63"])
        })

        it("does not trim its sender for it at the start of a round", async () => {
            heldBySender = [...holdWithClaim(), { hash: "0xnext", sender: SENDER, nonce: "74" }]
            expect(await Mempool.capPoolSenders()).toEqual([])
            heldBySender.push({ hash: "0xlast", sender: SENDER, nonce: "75" })
            expect(await Mempool.capPoolSenders()).toEqual(["0xlast"])
        })

        it("counts it as any tx before the fork", async () => {
            identityQuorumOff = true
            heldBySender = [...holdWithClaim(), { hash: "0xnext", sender: SENDER, nonce: "74" }]
            expect(await Mempool.capPoolSenders()).toEqual(["0xnext"])
            await Mempool.receive([fromSender("0xlast", 75)])
            expect(insertedRows).toEqual([])
        })
    })

    it("leaves the merge uncapped before the fork", async () => {
        heldBySender = fullHold()
        await Mempool.receive([fromSender("0xlow", 1), fromSender("0xhigh", 500)])
        expect(insertedRows.map(r => r.hash)).toEqual(["0xlow", "0xhigh"])
        expect(deletedHashes).toEqual([])
    })
})

describe("Mempool.receive under blockCaps: txs a block left pooled", () => {
    // A block under the caps leaves txs for later ones, and their rows keep
    // the block number they entered with.
    beforeEach(() => {
        resetReceiveState()
        blockCapsOn = true
    })

    const pooled = () => [
        { ...tx("0xleft", 100), blockNumber: 98 },
        tx("0xa", 100),
        { ...tx("0xnext", 100), blockNumber: 101 },
    ]

    it("answers an empty request with every row through the round", async () => {
        mempoolRows = pooled()
        const res = await Mempool.receive([])
        expect(res.mempool.map(t => t.hash)).toEqual(["0xleft", "0xa"])
    })

    it("carries them in the reply to a merge request", async () => {
        mempoolRows = pooled()
        const res = await Mempool.receive([tx("0xnew", 100)])
        expect(insertedRows.map(r => r.hash)).toEqual(["0xnew"])
        expect(res.mempool.map(t => t.hash)).toEqual(["0xleft", "0xa"])
    })

    it("keeps the reply of the round only before the fork", async () => {
        blockCapsOn = false
        mempoolRows = pooled()
        expect((await Mempool.receive([])).mempool.map(t => t.hash)).toEqual(["0xa"])
    })
})

describe("Mempool.receive under blockCaps: txs no block can take", () => {
    beforeEach(resetReceiveState)

    const oversize = () => {
        const t = tx("0xhuge", 100)
        t.content = { ...t.content, data: "x".repeat(4 * 1024 * 1024 + 1) }
        return t
    }

    it("refuses a tx whose content alone is over an empty block's byte cap", async () => {
        blockCapsOn = true
        await Mempool.receive([oversize(), tx("0xa", 100)])
        expect(insertedRows.map(r => r.hash)).toEqual(["0xa"])
        expect(
            logError.mock.calls.some(c => String(c[0]).includes("no block can take it")),
        ).toBe(true)
    })

    it("admits it before the fork", async () => {
        await Mempool.receive([oversize()])
        expect(insertedRows.map(r => r.hash)).toEqual(["0xhuge"])
    })
})

describe("Mempool per-sender cap: what stays queued past it", () => {
    const SENDER = "0x" + "ab".repeat(32)
    const OWN = "0x" + "ee".repeat(32)
    const state = getSharedState as unknown as { publicKeyHex?: string }
    const realLockedHashes = (Mempool as any).lockedHashes
    let locked = new Set<string>()

    beforeEach(() => {
        resetReceiveState()
        blockCapsOn = true
        locked = new Set()
        ;(Mempool as any).lockedHashes = () => new Set(locked)
        state.publicKeyHex = OWN
    })
    afterEach(() => {
        (Mempool as any).lockedHashes = realLockedHashes
        state.publicKeyHex = undefined
    })

    const fromSender = (hash: string, nonce: number, from = SENDER, type = "demoswork") => {
        const t = type === "l2psBatch" ? relayBatch(hash) : tx(hash, 100)
        t.content = { ...t.content, from, nonce, type }
        return t
    }
    const hold = (count: number, from = SENDER, type?: string) =>
        Array.from({ length: count }, (_, i) => ({
            hash: `0xheld${i}`,
            sender: from,
            nonce: String(i + 10),
            ...(type ? { type } : {}),
        }))

    it("keeps a locked tx that lower nonces pushed past the cap at the round start", async () => {
        heldBySender = [...hold(64), { hash: "0xlocked", sender: SENDER, nonce: "80" }]
        locked = new Set(["0xlocked"])
        expect(await Mempool.capPoolSenders()).toEqual([])
        expect(heldBySender.some(row => row.hash === "0xlocked")).toBe(true)
    })

    it("keeps a locked tx when a merge brings lower nonces of its sender", async () => {
        heldBySender = [...hold(63), { hash: "0xlocked", sender: SENDER, nonce: "80" }]
        locked = new Set(["0xlocked"])
        await Mempool.receive([fromSender("0xlow", 1)])
        expect(insertedRows.map(r => r.hash)).toEqual(["0xlow"])
        expect(deletedHashes).toEqual([])
    })

    it("restores the txs of a block being rebuilt past the cap", async () => {
        heldBySender = hold(64)
        await Mempool.receive([fromSender("0xlocked", 80)], false, { rebuild: true })
        expect(insertedRows.map(r => r.hash)).toEqual(["0xlocked"])
        expect(deletedHashes).toEqual([])
        // The released list's fetch: a settlement batch's proof is still checked.
        expect(admissionReadsOptions.at(-1)).toEqual({ lockedCandidate: false, merge: false })
    })

    it("tells admission when the txs restore a locked candidate", async () => {
        heldBySender = hold(64)
        await Mempool.receive([fromSender("0xlocked", 80)], false, { rebuild: true, lockedCandidate: true })
        expect(insertedRows.map(r => r.hash)).toEqual(["0xlocked"])
        expect(admissionReadsOptions.at(-1)).toEqual({ lockedCandidate: true, merge: false })
    })

    it("hands admission the proof checks of the released list it fetches for", async () => {
        heldBySender = hold(64)
        const listChecks = { started: 0 }
        await Mempool.receive([fromSender("0xlocked", 80)], false, { rebuild: true, listChecks })
        expect(insertedRows.map(r => r.hash)).toEqual(["0xlocked"])
        expect(admissionReadsOptions.at(-1)).toEqual({ lockedCandidate: false, listChecks, merge: false })
        expect((admissionReadsOptions.at(-1) as { listChecks: object }).listChecks).toBe(listChecks)
    })

    it("still refuses that tx to an ordinary merge, which admission judges as a peer's merge", async () => {
        heldBySender = hold(64)
        await Mempool.receive([fromSender("0xlocked", 80)], false)
        expect(insertedRows).toHaveLength(0)
        expect(admissionReadsOptions.at(-1)).toEqual({ lockedCandidate: false, merge: true })
    })

    it("does not offer a locked tx to a full pool's eviction", async () => {
        (Mempool as any).repo.query = jest.fn(async () => [
            { hash: "0xlocked", ts: "1", fee: { network_fee: 1 }, bytes: "10" },
            { hash: "0xother", ts: "2", fee: { network_fee: 1 }, bytes: "10" },
        ])
        locked = new Set(["0xlocked"])
        const candidates = await Mempool.listEvictionCandidates()
        expect(candidates.map(c => c.hash)).toEqual(["0xother"])
    })

    it("keeps the node's own relay txs past the cap queued at the round start", async () => {
        heldBySender = [...hold(70, OWN, "l2psBatch"), ...hold(70).map(r => ({ ...r, hash: `${r.hash}x` }))]
        const evicted = await Mempool.capPoolSenders()
        // Someone else's sender is still held to the cap.
        expect(evicted).toHaveLength(6)
        expect(evicted.every(h => h.endsWith("x"))).toBe(true)
        expect(heldBySender.filter(row => row.sender === OWN)).toHaveLength(70)
    })

    it("does not give that to a tx from another sender labelled as a relay type", async () => {
        heldBySender = hold(70, SENDER, "l2psBatch")
        expect(await Mempool.capPoolSenders()).toHaveLength(6)
    })

    it("does not evict the node's own relay txs when a merge ranks them out", async () => {
        heldBySender = hold(64, OWN, "l2psBatch")
        await Mempool.receive([fromSender("0xlow", 1, OWN, "l2psBatch")])
        expect(deletedHashes).toEqual([])
        expect(heldBySender.filter(row => row.sender === OWN)).toHaveLength(65)
    })

    it("leaves its own relay txs past the cap out of a reply, keeping what a peer's merge keeps", async () => {
        const own = Array.from({ length: 70 }, (_, i) =>
            fromSender(`0xown${i}`, 70 - i, OWN, "l2psBatch"),
        )
        // What a peer keeps of them after its merge.
        state.publicKeyHex = undefined
        await Mempool.receive(own)
        const peerKeeps = heldBySender.map(row => row.hash).sort()
        expect(peerKeeps).toHaveLength(64)

        resetReceiveState()
        blockCapsOn = true
        state.publicKeyHex = OWN
        mempoolRows = own
        const reply = await Mempool.receive([])
        expect(reply.mempool.map(t => t.hash).sort()).toEqual(peerKeeps)
    })
})

describe("Mempool per-sender cap: the txs of a running round's lists", () => {
    const SENDER = "0x" + "ab".repeat(32)
    // The pool gathers for the block on tip 100.
    const HEIGHT = 101
    const fromSender = (hash: string, nonce: number) => {
        const t = tx(hash, 100)
        t.content = { ...t.content, from: SENDER, nonce }
        return t
    }
    // 64 txs of the sender that the per-sender cap ranks ahead of the listed one.
    const betterRanked = () => Array.from({ length: 64 }, (_, i) => fromSender(`0x00${String(i).padStart(2, "0")}`, 5))
    const listed = { hash: "0xlisted", sender: SENDER, nonce: "5" }

    beforeEach(() => {
        resetReceiveState()
        blockCapsOn = true
        resetRoundTxs()
    })
    afterEach(() => resetRoundTxs())

    it("evicts a tx no list holds when a merge brings 64 better-ranked txs of its sender", async () => {
        heldBySender = [listed]
        await Mempool.receive(betterRanked())
        expect(deletedHashes).toEqual(["0xlisted"])
    })

    it("keeps a listed tx through that merge, and takes in what the merge brings", async () => {
        heldBySender = [listed]
        holdRoundTxs(HEIGHT, ["0xlisted"])
        await Mempool.receive(betterRanked())
        expect(deletedHashes).toEqual([])
        expect(insertedRows).toHaveLength(64)
        expect(heldBySender.some(row => row.hash === "0xlisted")).toBe(true)
    })

    it("keeps a listed tx when the round start holds every sender to the cap", async () => {
        heldBySender = [
            ...Array.from({ length: 64 }, (_, i) => ({ hash: `0xheld${i}`, sender: SENDER, nonce: String(i + 10) })),
            { hash: "0xlisted", sender: SENDER, nonce: "80" },
        ]
        holdRoundTxs(HEIGHT, ["0xlisted"])
        expect(await Mempool.capPoolSenders()).toEqual([])
    })

    it("does not offer a listed tx to a full pool's eviction", async () => {
        (Mempool as any).repo.query = jest.fn(async () => [
            { hash: "0xlisted", ts: "1", fee: { network_fee: 1 }, bytes: "10" },
            { hash: "0xother", ts: "2", fee: { network_fee: 1 }, bytes: "10" },
        ])
        holdRoundTxs(HEIGHT, ["0xlisted"])
        const candidates = await Mempool.listEvictionCandidates()
        expect(candidates.map(c => c.hash)).toEqual(["0xother"])
    })

    it("gives the tx up to the cap again once the round has ended, or at another height", async () => {
        heldBySender = [listed]
        holdRoundTxs(HEIGHT, ["0xlisted"])
        endRoundTxs(HEIGHT)
        await Mempool.receive(betterRanked())
        expect(deletedHashes).toEqual(["0xlisted"])

        resetReceiveState()
        blockCapsOn = true
        heldBySender = [listed]
        holdRoundTxs(HEIGHT + 1, ["0xlisted"])
        await Mempool.receive(betterRanked())
        expect(deletedHashes).toEqual(["0xlisted"])
    })
})

describe("Mempool.receive: system relay txs", () => {
    beforeEach(resetReceiveState)

    const batch = relayBatch

    it("refuses an unstorable relay before dispatch and keeps the other rows", async () => {
        const bad = batch("0xbad")
        bad.content.nonce = Infinity
        await Mempool.receive([bad, batch("0xbatch"), tx("0xa", 100)])
        expect(insertedRows.map(r => r.hash)).toEqual(["0xbatch", "0xa"])
        expect(verifyRelayTx).toHaveBeenCalledTimes(1)
    })

    it("admits a peer's l2psBatch that its producer's rule verifies", async () => {
        // Every member forms the block from its own merged pool: a batch only
        // its producer holds makes that member's candidate differ from all the
        // others', and no block reaches agreement while it stays pooled.
        await Mempool.receive([batch("0xbatch"), tx("0xa", 100)])
        expect(insertedRows.map(r => r.hash)).toEqual(["0xbatch", "0xa"])
        expect(verifyRelayTx).toHaveBeenCalledTimes(1)
        expect(verifySystemRelayTx).not.toHaveBeenCalled()
    })

    it("drops a relay tx its producer's rule refuses and keeps the rest", async () => {
        relayRefusals = new Map([["0xforged", "Transaction is not coherent"]])
        await Mempool.receive([batch("0xforged"), batch("0xbatch"), tx("0xa", 100)])
        expect(insertedRows.map(r => r.hash)).toEqual(["0xbatch", "0xa"])
        expect(
            logError.mock.calls.some(c =>
                String(c[0]).includes("Invalid tx 0xforged: Transaction is not coherent"),
            ),
        ).toBe(true)
    })

    it("leaves a relay tx out when no worker verdict is available", async () => {
        verifyRelayTx.mockRejectedValueOnce(new Error("worker unavailable"))
        await Mempool.receive([batch("0xbatch"), tx("0xa", 100)])
        expect(insertedRows.map(r => r.hash)).toEqual(["0xa"])
        expect(verifyRelayTx).toHaveBeenCalledTimes(1)
        expect(logError).toHaveBeenCalledWith(
            "[Mempool.receive] Skipped tx 0xbatch: relay verification unavailable: worker unavailable",
        )
        expect(logError.mock.calls.some(c => String(c[0]).includes("Invalid tx 0xbatch"))).toBe(false)
    })

    it("still judges a standard tx by the standard rule", async () => {
        badSignatures = new Set(["0xforged"])
        await Mempool.receive([tx("0xforged", 100), batch("0xbatch")])
        expect(insertedRows.map(r => r.hash)).toEqual(["0xbatch"])
    })

    it("refuses small-order ed25519 keys and out-of-range S on entry, whatever the fork", async () => {
        smallOrderFork = false
        try {
            await Mempool.receive([batch("0xbatch")])
        } finally {
            smallOrderFork = true
        }
        expect(verifyRelayTx).toHaveBeenCalledWith(
            expect.objectContaining({ hash: "0xbatch" }),
            true,
            "consensus",
        )
    })

    it("holds an admitted body to canonical amounts, and a block being rebuilt to canonicalTxAmounts at tip + 1", async () => {
        const cases: Array<[rebuild: boolean, fork: boolean, held: boolean]> = [
            [false, false, true],
            [true, false, false],
            [true, true, true],
        ]
        for (const [rebuild, fork, held] of cases) {
            poolValidate.mockClear()
            canonicalFork = fork
            try {
                await Mempool.receive([tx(`0xcanon${rebuild}${fork}`, 100)], false, { rebuild })
            } finally {
                canonicalFork = true
            }
            expect(poolValidate.mock.calls[0][2].canonicalAmounts).toBe(held)
        }
    })

    it("judges a block being rebuilt by ed25519SmallOrderRefusal at tip + 1", async () => {
        for (const on of [false, true]) {
            verifyRelayTx.mockClear()
            smallOrderFork = on
            try {
                await Mempool.receive([batch(`0xbatch${on}`)], false, { rebuild: true })
            } finally {
                smallOrderFork = true
            }
            expect(verifyRelayTx).toHaveBeenCalledWith(
                expect.objectContaining({ hash: `0xbatch${on}` }),
                on,
                "consensus",
            )
        }
    })
})
