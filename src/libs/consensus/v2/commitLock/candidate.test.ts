/**
 * Step 1 of a commitLock round: which block an attempt prevotes, and how a
 * locked or proof-of-lock block is rebuilt from its inputs, fetching the
 * transactions this node lacks.
 */

import { afterEach, beforeEach, describe, expect, it, jest, mock } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

const sharedState: Record<string, any> = {
    lastBlockNumber: 9,
    lastBlockHash: "hash-9",
    genesisBlockHash: "hash-0",
    identityFile: "",
    publicKeyHex: "self",
    batchSyncTxSize: 1000,
}

jest.mock("src/utilities/logger", () => ({
    __esModule: true,
    default: {
        debug: jest.fn(),
        info: jest.fn(),
        warn: jest.fn(),
        warning: jest.fn(),
        error: jest.fn(),
        only: jest.fn(),
    },
}))
jest.mock("src/utilities/sharedState", () => ({
    __esModule: true,
    default: sharedState,
    getSharedState: sharedState,
}))

interface Tx {
    hash: string
    reference_block: number
    blockNumber?: number
    status?: string
    content: {
        nonce: number
        gcr_edits: { type: string; account: string }[]
        reference_block: number
    }
}

const mempool = new Map<string, Tx>()
const received: Tx[][] = []
const receiveOptions: unknown[] = []
// Hashes this node's identity check refuses: not pooled, and handed to the
// caller's `held` when it gives one (see mempool.identityAdmission.test.ts).
const ownCheckRefuses = new Set<string>()
jest.mock("src/libs/blockchain/mempool", () => ({
    __esModule: true,
    default: {
        getTransactionsByHashes: async (hashes: string[]) =>
            hashes.filter(h => mempool.has(h)).map(h => structuredClone(mempool.get(h))),
        receive: async (txs: Tx[], _returnDiff?: boolean, options?: { held?: Map<string, Tx> }) => {
            received.push(txs)
            receiveOptions.push(options)
            for (const tx of txs) {
                if (ownCheckRefuses.has(tx.hash)) options?.held?.set(tx.hash, tx)
                else mempool.set(tx.hash, structuredClone(tx))
            }
            return { success: true, mempool: [] }
        },
    },
}))
const nonces: Record<string, number> = {}
jest.mock("@/libs/blockchain/gcr/gcr", () => ({
    __esModule: true,
    default: { getAccountNonces: async (accounts: string[]) => Object.fromEntries(accounts.map(a => [a, nonces[a] ?? 0])) },
}))
jest.mock("@/libs/l2ps/editConservation", () => ({ normalizeAccount: (a: string) => a }))

const fetched = { locks: [] as any[], committed: [] as any[], asked: 0 }
mock.module("src/libs/utils/calibrateTime", () => ({ getNetworkTimestamp: () => 6000 }))
jest.mock("./getLock", () => ({
    readLockReply: async (reply: any) => reply.extra.lock,
    fetchLocks: async () => {
        fetched.asked++
        return { locks: fetched.locks, committed: fetched.committed }
    },
}))
jest.mock("./precommit", () => ({ committeePeers: () => [] }))

/** The hash the block formed from these inputs has: it binds every field, tx hashes included. */
const blockOf = (i: { previousHash: string; orderedTransactions: string[]; peerlist: string[]; timestamp: number }) =>
    `block(${i.previousHash}|${i.orderedTransactions.join(",")}|${i.peerlist.join(",")}|${i.timestamp})`
const formed: unknown[][] = []
jest.mock("../routines/createBlock", () => ({
    formBlock: async (...args: [string[], string, number, string[], number]) => {
        formed.push(args)
        const [orderedTransactions, previousHash, , peerlist, timestamp] = args
        return { hash: blockOf({ previousHash, orderedTransactions, peerlist, timestamp }) }
    },
}))

const { chooseCandidates, releasedCandidate, gatherRetryCandidates, lockRebuildTiming, rebuildTransactions } = await import("./candidate")
const lockStore = await import("./lockStore")
const roundState = await import("./roundState")
const signingRecord = await import("src/libs/identity/signingRecord")

function recordPrecommit(height: number, round: number, hash: string, genesisHash = "hash-0") {
    signingRecord.recordBlockSignature(sharedState.identityFile, {
        genesisHash,
        height,
        timestamp: round,
        hash,
    })
}

const inputs = (txs: string[], timestamp = 1500) => ({
    previousHash: "hash-9",
    orderedTransactions: txs,
    peerlist: ["a", "b", "c", "d"],
    timestamp,
})

function ownLock(hash: string, round: number) {
    return {
        genesisHash: "hash-0",
        height: 10,
        hash,
        round,
        pol: {},
        inputs: inputs(["own"]),
        lockedAt: 1,
    }
}

const reported = (hash: string, round: number, source: string, txs = [hash]) => ({
    hash,
    round,
    pol: {},
    inputs: inputs(txs),
    source,
})

function tx(hash: string, nonce: number, account = "acc", reference_block = 9): Tx {
    return { hash, reference_block, content: { nonce, gcr_edits: [{ type: "nonce", account }], reference_block } }
}

let dir: string

beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "demos-candidate-"))
    sharedState.identityFile = path.join(dir, ".demos_identity")
    mempool.clear()
    ownCheckRefuses.clear()
    received.length = 0
    receiveOptions.length = 0
    for (const k of Object.keys(nonces)) delete nonces[k]
    fetched.locks = []
    fetched.committed = []
    fetched.asked = 0
    formed.length = 0
    roundState.__resetRoundState()
})

afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true })
})

describe("candidate order", () => {
    it("is fresh when nothing is locked or reported", () => {
        expect(chooseCandidates(null, [])).toEqual([])
    })

    it("takes the highest-round proof of lock first when unlocked", () => {
        const options = chooseCandidates(null, [
            reported("x", 5000, "a"),
            reported("y", 5010, "b"),
            reported("x", 5020, "c", ["x", "z"]),
        ])
        expect(options.map(o => [o.hash, o.round])).toEqual([
            ["x", 5020],
            ["y", 5010],
        ])
        expect(options[0].variants).toHaveLength(2)
        expect(options[0].sources).toEqual(["a", "c"])
    })

    it("keeps a locked member on its block unless a later proof of lock exists", () => {
        const options = chooseCandidates(ownLock("x", 5010), [
            reported("y", 5000, "a"),
            reported("y", 5010, "b"),
        ])
        expect(options.map(o => [o.origin, o.hash])).toEqual([["lock", "x"]])
    })

    it("tries a later proof of lock for another block before its own lock", () => {
        const options = chooseCandidates(ownLock("x", 5000), [
            reported("y", 5010, "a"),
            reported("z", 5020, "b"),
            reported("x", 5000, "c", ["x", "other"]),
        ])
        expect(options.map(o => [o.origin, o.hash])).toEqual([
            ["pol", "z"],
            ["pol", "y"],
            ["lock", "x"],
        ])
        const own = options[2]
        expect(own.variants[0]).toEqual(inputs(["own"]))
        expect(own.variants).toHaveLength(2)
        expect(own.sources).toEqual(["c"])
    })
})

describe("gathering the retry's candidates", () => {
    it("closes the previous prevote before choosing", async () => {
        roundState.recordPrevote({ height: 10, round: 5000, hash: "x", inputs: inputs([]) })
        await gatherRetryCandidates(10, false, ["self", "a", "b", "c"])
        expect(roundState.openPrevote(10, 5000, "x")).toBeNull()
    })

    it("asks nobody on a first attempt without a lock", async () => {
        const result = await gatherRetryCandidates(10, false, ["self", "a"])
        expect(fetched.asked).toBe(0)
        expect(result).toEqual({ locked: null, bound: null, options: [], committed: [] })
    })

    it("asks the committee on a retry", async () => {
        fetched.locks = [reported("y", 5010, "a")]
        const result = await gatherRetryCandidates(10, true, ["self", "a"])
        expect(fetched.asked).toBe(1)
        expect(result.options.map(o => o.hash)).toEqual(["y"])
    })

    it("asks the committee while its own lock binds the height, even after a restart", async () => {
        lockStore.writeCommitLock(sharedState.identityFile, ownLock("x", 5000))
        const result = await gatherRetryCandidates(10, false, ["self", "a"])
        expect(fetched.asked).toBe(1)
        expect(result.locked?.hash).toBe("x")
        expect(result.options.map(o => o.hash)).toEqual(["x"])
    })
})

describe("a precommit in the signing record without its lock file", () => {
    it("binds a first attempt and asks the committee, even with nobody reporting", async () => {
        recordPrecommit(10, 5000, "x")
        const result = await gatherRetryCandidates(10, false, ["self", "a"])
        expect(fetched.asked).toBe(1)
        expect(result.locked).toBeNull()
        expect(result.bound).toContain("height 10")
        expect(result.options).toEqual([])
    })

    it("ranks the strongest reported proof for the recorded hash above other proofs", async () => {
        recordPrecommit(10, 5000, "x")
        fetched.locks = [
            reported("x", 5000, "b"),
            reported("y", 5010, "b"),
            reported("x", 5020, "c"),
            reported("x", 5020, "d"),
        ]
        const result = await gatherRetryCandidates(10, true, ["self", "b", "c", "d"])
        expect(result.options.map(o => [o.hash, o.round])).toEqual([["x", 5020], ["y", 5010]])
        const local = await gatherRetryCandidates(10, true, ["self", "b", "c", "d"], false)
        expect(local.options.map(o => o.hash)).toEqual(["y", "x"])
        expect(chooseCandidates(ownLock("x", 5000), fetched.locks, false).map(o => o.hash))
            .toEqual(["y", "x"])
    })

    it("takes the recorded block as a member reports it", async () => {
        recordPrecommit(10, 5000, "x")
        fetched.locks = [reported("x", 5000, "a")]
        const result = await gatherRetryCandidates(10, false, ["self", "a"])
        expect(result.options.map(o => [o.origin, o.hash])).toEqual([["lock", "x"]])
    })

    it("takes another block only on a proof of lock above the recorded round", async () => {
        recordPrecommit(10, 5000, "x")
        fetched.locks = [reported("y", 5000, "a"), reported("z", 4000, "b")]
        expect((await gatherRetryCandidates(10, true, ["self", "a", "b"])).options).toEqual([])

        fetched.locks = [reported("y", 5010, "a"), reported("x", 5000, "b")]
        const result = await gatherRetryCandidates(10, true, ["self", "a", "b"])
        expect(result.bound).not.toBeNull()
        expect(result.options.map(o => o.hash)).toEqual(["y", "x"])
    })

    it("allows nothing when the record is above the height", async () => {
        recordPrecommit(11, 5000, "x")
        fetched.locks = [reported("y", 6000, "a")]
        const result = await gatherRetryCandidates(10, false, ["self", "a"])
        expect(result.bound).toContain("height 11")
        expect(result.options).toEqual([])
    })

    it("does not bind the next height", async () => {
        recordPrecommit(9, 5000, "x")
        const result = await gatherRetryCandidates(10, false, ["self", "a"])
        expect(fetched.asked).toBe(0)
        expect(result).toEqual({ locked: null, bound: null, options: [], committed: [] })
    })

    it("ignores a record of another chain", async () => {
        recordPrecommit(10, 5000, "x", "other-genesis")
        const result = await gatherRetryCandidates(10, false, ["self", "a"])
        expect(result).toEqual({ locked: null, bound: null, options: [], committed: [] })
    })

    it("leaves the lock rule to the lock file when it binds the height", async () => {
        lockStore.writeCommitLock(sharedState.identityFile, ownLock("x", 5000))
        recordPrecommit(10, 5000, "x")
        fetched.locks = [reported("y", 5010, "a")]
        const result = await gatherRetryCandidates(10, false, ["self", "a"])
        expect(result.bound).toBeNull()
        expect(result.options.map(o => [o.origin, o.hash])).toEqual([
            ["pol", "y"],
            ["lock", "x"],
        ])
    })

    it("is bound by the record, not by an older lock file it outranks at the height", async () => {
        // Locked on x in 5000, then moved to y and precommitted it in 5010;
        // the lock file was later replaced by the older copy holding x
        lockStore.writeCommitLock(sharedState.identityFile, ownLock("x", 5000))
        recordPrecommit(10, 5010, "y")
        fetched.locks = [reported("z", 5005, "a"), reported("x", 5000, "b")]
        const result = await gatherRetryCandidates(10, false, ["self", "a", "b"])
        // After a precommit for y in 5010 neither x nor a proof of lock
        // from 5005 may be prevoted
        expect(result.locked).toBeNull()
        expect(result.bound).toContain("height 10")
        expect(result.options).toEqual([])

        fetched.locks = [reported("y", 5010, "a"), reported("w", 5020, "b"), reported("x", 5000, "c")]
        const later = await gatherRetryCandidates(10, true, ["self", "a", "b", "c"])
        expect(later.options.map(o => [o.origin, o.hash])).toEqual([
            ["pol", "w"],
            ["lock", "y"],
        ])
    })

    it("is bound by the record over a lock for another block in the same round", async () => {
        lockStore.writeCommitLock(sharedState.identityFile, ownLock("x", 5000))
        recordPrecommit(10, 5000, "y")
        fetched.locks = [reported("x", 5000, "a")]
        const result = await gatherRetryCandidates(10, true, ["self", "a"])
        expect(result.locked).toBeNull()
        expect(result.options).toEqual([])
    })

    it("fails on a record it cannot read", async () => {
        fs.writeFileSync(signingRecord.signingRecordPath(sharedState.identityFile), "{")
        await expect(gatherRetryCandidates(10, false, ["self", "a"])).rejects.toBeInstanceOf(
            signingRecord.SigningRecordError,
        )
        expect(fetched.asked).toBe(0)
    })
})

describe("rebuilding a block's transactions", () => {
    it("returns the transactions in the block's order", async () => {
        mempool.set("t2", tx("t2", 2))
        mempool.set("t1", tx("t1", 1))
        const rebuilt = await rebuildTransactions(10, inputs(["t1", "t2"]), [], blockOf(inputs(["t1", "t2"])))
        expect(rebuilt?.txs.map(t => t.hash)).toEqual(["t1", "t2"])
        expect(rebuilt?.txs.every(t => t.blockNumber === 10)).toBe(true)
        expect(rebuilt?.failedTxs).toEqual([])
    })

    it("fetches missing transactions from the members that reported the block", async () => {
        mempool.set("t1", tx("t1", 1))
        const calls: string[][] = []
        const source = {
            identity: "a",
            call: async (req: any) => {
                calls.push(req.params[0].data.hashes)
                return { result: 200, response: [tx("t2", 2), tx("unasked", 9)] }
            },
        }
        const rebuilt = await rebuildTransactions(10, inputs(["t1", "t2"]), [source as any], blockOf(inputs(["t1", "t2"])))
        expect(calls).toEqual([["t2"]])
        expect(received[0].map(t => t.hash)).toEqual(["t2"])
        // Restored as a block's txs: the per-sender cap may have pushed them out.
        // A locked candidate's: a settlement batch's proof is left to block apply.
        expect(receiveOptions[0]).toEqual({ rebuild: true, lockedCandidate: true })
        expect(rebuilt?.txs.map(t => t.hash)).toEqual(["t1", "t2"])
    })

    it("retries a busy member and rebuilds from its next served reply", async () => {
        const source = {
            identity: "a",
            call: jest.fn()
                .mockResolvedValueOnce({ result: 429, extra: { code: "NODE_CALL_BUSY", retryAfterMs: 1 } })
                .mockResolvedValueOnce({ result: 200, response: [tx("t1", 1)] }),
        }

        const rebuilt = await rebuildTransactions(10, inputs(["t1"]), [source as any], blockOf(inputs(["t1"])))

        expect(rebuilt?.txs.map(t => t.hash)).toEqual(["t1"])
        expect(source.call).toHaveBeenCalledTimes(2)
    })

    it("stops a busy retry when the lock rebuild deadline expires", async () => {
        const realNow = Date.now
        let clock = realNow()
        Date.now = () => clock
        try {
            const source = {
                identity: "a",
                call: jest.fn(async () => {
                    clock += 1_000
                    return { result: 429, extra: { code: "NODE_CALL_BUSY", retryAfterMs: 1 } }
                }),
            }
            const rebuilt = await rebuildTransactions(10, inputs(["t1"]), [source as any], blockOf(inputs(["t1"])), clock + 700)

            expect(rebuilt).toBeNull()
            expect(source.call).toHaveBeenCalledTimes(1)
        } finally {
            Date.now = realNow
        }
    })

    it("asks for a large block's missing transactions in batches", async () => {
        sharedState.batchSyncTxSize = 2
        try {
            const calls: string[][] = []
            const source = {
                identity: "a",
                call: async (req: any) => {
                    const hashes: string[] = req.params[0].data.hashes
                    calls.push(hashes)
                    return { result: 200, response: hashes.map(h => tx(h, 1, h)) }
                },
            }
            const block = ["t1", "t2", "t3", "t4", "t5"]
            const rebuilt = await rebuildTransactions(10, inputs(block), [source as any], blockOf(inputs(block)))
            expect(calls).toEqual([["t1", "t2"], ["t3", "t4"], ["t5"]])
            expect(rebuilt?.txs.map(t => t.hash)).toEqual(block)
        } finally {
            sharedState.batchSyncTxSize = 1000
        }
    })

    describe("a source that serves one transaction a reply", () => {
        const block = Array.from({ length: 40 }, (_, i) => `s${i}`)
        const trickling = (calls: string[][], options: unknown[] = []) => ({
            identity: "slow",
            call: async (req: any, _retry: unknown, opts: unknown) => {
                const hashes: string[] = req.params[0].data.hashes
                calls.push(hashes)
                options.push(opts)
                await new Promise(r => setTimeout(r, 20))
                return { result: 200, response: [tx(hashes[0], 1, hashes[0])] }
            },
        })
        const honest = (calls: string[][]) => ({
            identity: "honest",
            call: async (req: any) => {
                const hashes: string[] = req.params[0].data.hashes
                calls.push(hashes)
                return { result: 200, response: hashes.map(h => tx(h, 1, h)) }
            },
        })
        afterEach(() => {
            lockRebuildTiming.sourceMs = 8_000
        })

        it("holds the rebuild no longer than its fetch deadline", async () => {
            const calls: string[][] = []
            const options: any[] = []
            const started = Date.now()
            const rebuilt = await rebuildTransactions(
                10, inputs(block), [trickling(calls, options) as any], blockOf(inputs(block)),
                Date.now() + 900,
            )
            expect(rebuilt).toBeNull()
            expect(Date.now() - started).toBeLessThan(1_500)
            expect(calls.length).toBeGreaterThan(0)
            expect(calls.length).toBeLessThan(block.length)
            // Each call bounded by what is left, and no verdict on the member
            for (const o of options) {
                expect(o.timeoutMs).toBeLessThanOrEqual(3_000)
                expect(o.offlineOnTimeout).toBe(false)
            }
        })

        it("is left after its share of the time, and the next member serves the rest", async () => {
            lockRebuildTiming.sourceMs = 700
            const slow: string[][] = []
            const fast: string[][] = []
            const rebuilt = await rebuildTransactions(
                10, inputs(block), [trickling(slow) as any, honest(fast) as any], blockOf(inputs(block)),
            )
            expect(rebuilt?.txs.map(t => t.hash)).toEqual(block)
            expect(slow.length).toBeGreaterThan(0)
            expect(slow.length).toBeLessThan(block.length)
            expect(fast.length).toBeGreaterThan(0)
        })
    })

    it("gives up when a transaction cannot be found", async () => {
        mempool.set("t1", tx("t1", 1))
        const source = { identity: "a", call: async () => ({ result: 404, response: [] }) }
        expect(await rebuildTransactions(10, inputs(["t1", "t2"]), [source as any], blockOf(inputs(["t1", "t2"])))).toBeNull()
    })

    it("gives up when the mempool filters would leave a transaction out", async () => {
        mempool.set("t1", tx("t1", 1))
        mempool.set("t3", tx("t3", 3))
        expect(await rebuildTransactions(10, inputs(["t1", "t3"]), [], blockOf(inputs(["t1", "t3"])))).toBeNull()
    })

    it("keeps a transaction the filters include as failed, as the fresh path does", async () => {
        mempool.set("t0", tx("t0", 0))
        mempool.set("t1", tx("t1", 1))
        const rebuilt = await rebuildTransactions(10, inputs(["t0", "t1"]), [], blockOf(inputs(["t0", "t1"])))
        expect(rebuilt?.txs.map(t => [t.hash, t.status])).toEqual([
            ["t0", "failed"],
            ["t1", "pending"],
        ])
    })

    describe("under blockCaps", () => {
        beforeEach(() => {
            sharedState.forkConfig = { blockCaps: { activationHeight: 0 } }
        })
        afterEach(() => {
            delete sharedState.forkConfig
        })

        it("refuses a block with more txs than the cap, without fetching them", async () => {
            const calls: string[][] = []
            const source = {
                identity: "a",
                call: async (req: any) => {
                    calls.push(req.params[0].data.hashes)
                    return { result: 200, response: [] }
                },
            }
            const block = Array.from({ length: 1_001 }, (_, i) => `t${i}`)
            expect(await rebuildTransactions(10, inputs(block), [source as any], blockOf(inputs(block)))).toBeNull()
            expect(calls).toEqual([])
        })

        it("refuses a block over the content byte cap", async () => {
            const big = (hash: string, nonce: number) => {
                const t = tx(hash, nonce)
                ;(t.content as any).pad = "x".repeat(3 * 1024 * 1024)
                return t
            }
            mempool.set("t1", big("t1", 1))
            mempool.set("t2", big("t2", 2))
            expect(await rebuildTransactions(10, inputs(["t1", "t2"]), [], blockOf(inputs(["t1", "t2"])))).toBeNull()
        })

        it("rebuilds a block within the caps as before", async () => {
            mempool.set("t1", tx("t1", 1))
            mempool.set("t2", tx("t2", 2))
            const rebuilt = await rebuildTransactions(10, inputs(["t1", "t2"]), [], blockOf(inputs(["t1", "t2"])))
            expect(rebuilt?.txs.map(t => t.hash)).toEqual(["t1", "t2"])
        })
    })

    it("refuses inputs that extend another parent", async () => {
        expect(
            await rebuildTransactions(10, { ...inputs([]), previousHash: "other" }, [], blockOf({ ...inputs([]), previousHash: "other" })),
        ).toBeNull()
    })

    describe("with a served tx this node's identity check refuses", () => {
        const serving = (identity: string, calls: string[][]) => ({
            identity,
            call: async (req: any) => {
                const hashes: string[] = req.params[0].data.hashes
                calls.push(hashes)
                return { result: 200, response: hashes.map(h => tx(h, 2)) }
            },
        })

        beforeEach(() => {
            mempool.set("t1", tx("t1", 1))
            ownCheckRefuses.add("t2")
        })
        afterEach(() => {
            delete sharedState.forkConfig
        })

        it("cannot rebuild the block before identityQuorum, and asks every member that reported it", async () => {
            const calls: string[][] = []
            const sources = [serving("a", calls), serving("b", calls)]
            expect(await rebuildTransactions(10, inputs(["t1", "t2"]), sources as any, blockOf(inputs(["t1", "t2"])))).toBeNull()
            expect(calls).toEqual([["t2"], ["t2"]])
            expect(receiveOptions).toEqual([{ rebuild: true, lockedCandidate: true }, { rebuild: true, lockedCandidate: true }])
            expect(mempool.has("t2")).toBe(false)
        })

        it("takes the served copy under identityQuorum, in the block's order, without pooling it or asking again", async () => {
            sharedState.forkConfig = { identityQuorum: { activationHeight: 0 } }
            const calls: string[][] = []
            const sources = [serving("a", calls), serving("b", calls)]
            const rebuilt = await rebuildTransactions(10, inputs(["t1", "t2"]), sources as any, blockOf(inputs(["t1", "t2"])))
            expect(rebuilt?.txs.map(t => t.hash)).toEqual(["t1", "t2"])
            expect(rebuilt?.txs.every(t => t.blockNumber === 10)).toBe(true)
            expect(rebuilt?.held.map(t => t.hash)).toEqual(["t2"])
            expect(calls).toEqual([["t2"]])
            expect(mempool.has("t2")).toBe(false)
        })

        it("keeps nothing aside when the block is rebuilt from the pool alone", async () => {
            sharedState.forkConfig = { identityQuorum: { activationHeight: 0 } }
            mempool.set("t2", tx("t2", 2))
            const rebuilt = await rebuildTransactions(10, inputs(["t1", "t2"]), [], blockOf(inputs(["t1", "t2"])))
            expect(rebuilt?.txs.map(t => t.hash)).toEqual(["t1", "t2"])
            expect(rebuilt?.held).toEqual([])
        })

        it("judges the block at its height: a fork that starts later keeps nothing aside", async () => {
            sharedState.forkConfig = { identityQuorum: { activationHeight: 11 } }
            const calls: string[][] = []
            expect(
                await rebuildTransactions(10, inputs(["t1", "t2"]), [serving("a", calls)] as any, blockOf(inputs(["t1", "t2"]))),
            ).toBeNull()
            expect(receiveOptions).toEqual([{ rebuild: true, lockedCandidate: true }])
        })
    })
})

describe("a variant of a locked block's inputs", () => {
    // The inputs the locked block was formed from, and inputs reported for it that list other transactions.
    const locked = inputs(["t1", "t2"])
    const other = inputs(["x1", "x2", "x3"])
    const LOCKED = blockOf(locked)

    /** A member that serves every hash it is asked for: what it was asked. */
    function serving() {
        const asked: string[][] = []
        const source = {
            identity: "a",
            call: async (req: any) => {
                const hashes: string[] = req.params[0].data.hashes
                asked.push(hashes)
                return { result: 200, response: hashes.map(h => tx(h, 1, h)) }
            },
        }
        return { asked, source: source as any }
    }

    /** forgeLockedCandidate's loop over an option's variants: the first that rebuilds. */
    async function firstRebuilt(variants: (typeof locked)[], source: any) {
        for (const variant of variants) {
            const rebuilt = await rebuildTransactions(10, variant, [source], LOCKED)
            if (rebuilt) return rebuilt
        }
        return null
    }

    it("fetches and pools nothing when its hash list forms another block", async () => {
        const { asked, source } = serving()
        expect(await rebuildTransactions(10, other, [source], LOCKED)).toBeNull()
        expect(formed).toEqual([[other.orderedTransactions, "hash-9", 10, other.peerlist, other.timestamp]])
        expect(asked).toEqual([])
        expect(received).toEqual([])
    })

    it("rebuilds the variant that forms the locked block when another is tried first", async () => {
        const { asked, source } = serving()
        const rebuilt = await firstRebuilt([other, locked], source)
        expect(rebuilt?.txs.map(t => t.hash)).toEqual(["t1", "t2"])
        expect(asked).toEqual([["t1", "t2"]])
        expect(received.flat().map(t => t.hash)).toEqual(["t1", "t2"])
    })

    it("rebuilds the variant that forms the locked block when another is tried second, which pools nothing", async () => {
        const { asked, source } = serving()
        const rebuilt = await firstRebuilt([locked, other], source)
        expect(rebuilt?.txs.map(t => t.hash)).toEqual(["t1", "t2"])
        expect(await rebuildTransactions(10, other, [source], LOCKED)).toBeNull()
        expect(asked).toEqual([["t1", "t2"]])
        expect(received.flat().map(t => t.hash)).toEqual(["t1", "t2"])
    })
})

it("checks a phase 4 candidate against a signing record with no lock file", async () => {
    recordPrecommit(10, 5000, "x")
    const check = (lock: unknown) => releasedCandidate(
        { height: 10, parent: "hash-9", attempt: 5010, secretary: "a", lock },
        10, 5010, ["a", "self"], { identity: "a" } as any,
    )
    await expect(check(null)).rejects.toThrow()
    for (const round of [4900, 5000]) {
        await expect(check(ownLock("y", round))).rejects.toThrow()
    }
    expect((await check(ownLock("y", 5001))).options[0].hash).toBe("y")
    expect((await check(ownLock("x", 4900))).options[0].hash).toBe("x")
    expect(fetched.asked).toBe(0)
})

it("uses one twenty-second fetch budget for the secretary and all remaining sources", async () => {
    const { LOCK_REBUILD_FETCH_MS, rebuildSources } = await import("./candidate")
    expect(LOCK_REBUILD_FETCH_MS).toBe(20_000)
    const realNow = Date.now
    const asked: string[] = []
    let elapsed = 0
    const peers = Array.from({ length: 10 }, (_, index) => ({
        identity: String(index),
        call: async (_req: unknown, _retry: boolean, options: { timeoutMs: number }) => {
            asked.push(String(index))
            elapsed += options.timeoutMs
            return { result: 500 }
        },
    }))
    const lock = ownLock("y", 5000)
    lock.inputs = inputs(["unavailable"])
    lock.hash = blockOf(lock.inputs)
    const result = await releasedCandidate(
        { height: 10, parent: "hash-9", attempt: 5010, secretary: "0", lock },
        10, 5010, peers.map(p => p.identity), peers[0] as any,
    )
    const option = result.options[0]
    const sources = rebuildSources(option.sources, peers.slice().reverse() as any)
    try {
        Date.now = () => 100_000 + elapsed
        expect(await rebuildTransactions(10, option.variants[0], sources, option.hash)).toBeNull()
        expect(asked[0]).toBe("0")
        expect(asked.length).toBeLessThan(peers.length)
        expect(elapsed).toBe(20_000)
        expect(result.bound).toBeTruthy()
    } finally {
        Date.now = realNow
    }
})
