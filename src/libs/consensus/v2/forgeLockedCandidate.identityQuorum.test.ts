import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

// A member that was not in the round a block was locked in rebuilds it from
// the transactions the members holding it serve. Under identityQuorum an
// identity tx of that block which its own check refuses is kept aside while
// the block is rebuilt, and pooled once the block has the hash the proof of
// lock was verified for.

const HEIGHT = 10
const GENESIS = "hash-0"
const PARENT = "hash-9"
const ROUND = 5000
const COMMITTEE = ["self", "a", "b", "c"]

const fetched = { locks: [] as unknown[] }
const realGetLock = await import("src/libs/consensus/v2/commitLock/getLock")
mock.module("src/libs/consensus/v2/commitLock/getLock", () => ({
    ...realGetLock,
    fetchLocks: async () => ({ locks: fetched.locks, committed: [] }),
}))

// The block hash covers the ordered tx hashes, as the real one does, and a
// rebuilt block with another hash is refused before anything is signed.
const blockHash = (hashes: string[]) => `block(${hashes.join(",")})`
const prevoted: string[] = []
// A candidate this attempt already has: createBlock returns it as it is.
let existingCandidate: { number: number; hash: string; content: object } | null = null
const realCreateBlock = await import("src/libs/consensus/v2/routines/createBlock")
const { CommitLockError: commitLockError } = await import(
    "src/libs/consensus/v2/commitLock/lockStore"
)
mock.module("src/libs/consensus/v2/routines/createBlock", () => ({
    ...realCreateBlock,
    // What rebuildTransactions checks the inputs against: the hash createBlock below gives.
    formBlock: async (hashes: string[], _previous: string, number: number, _peerlist: string[], timestamp: number) => ({
        number,
        hash: blockHash(hashes),
        content: { timestamp, ordered_transactions: hashes },
    }),
    createBlock: async (
        txs: { hash: string }[],
        _seed: string,
        _previous: string,
        number: number,
        _peerlist: string[],
        timestamp: number,
        options: { expectedHash?: string } = {},
    ) => {
        if (existingCandidate) return existingCandidate
        const ordered = txs.map(tx => tx.hash)
        const hash = blockHash(ordered)
        if (options.expectedHash !== undefined && options.expectedHash !== hash) {
            throw new commitLockError(
                `rebuilt block ${number} hashes to ${hash}, not the locked ${options.expectedHash}; refusing to sign`,
            )
        }
        prevoted.push(hash)
        return { number, hash, content: { timestamp, ordered_transactions: ordered } }
    },
}))

mock.module("src/libs/consensus/v2/routines/getCommonValidatorSeed", () => ({
    __esModule: true,
    default: async () => ({ commonValidatorSeed: "seed", lastBlockNumber: HEIGHT - 1 }),
}))

const { default: chain } = await import("src/libs/blockchain/chain")
const { default: GCR } = await import("src/libs/blockchain/gcr/gcr")
const { default: mempool } = await import("src/libs/blockchain/mempool")
const { default: secretaryManager, AbortConsensusError: abortError } = await import(
    "src/libs/consensus/v2/types/secretaryManager"
)
const { cloneDefaultForkConfig } = await import("src/forks/forkConfig")
const { getSharedState } = await import("src/utilities/sharedState")
const { forgeLockedCandidate } = await import("src/libs/consensus/v2/PoRBFT")
const { __resetRoundState: resetRoundState } = await import(
    "src/libs/consensus/v2/commitLock/roundState"
)
const {
    __resetIdentityQuorum: resetIdentityQuorum,
    noteOffers,
    offerOrder,
    settleIdentityQuorum,
} = await import("src/libs/consensus/v2/routines/identityQuorum")

spyOn(chain, "getLastBlockHash").mockResolvedValue(PARENT)
spyOn(GCR, "getAccountNonces").mockResolvedValue({})
spyOn(secretaryManager, "getInstance").mockReturnValue({
    shard: { blockRef: HEIGHT },
    ourValidatorPhase: { currentPhase: 0 },
} as unknown as InstanceType<typeof secretaryManager>)

interface Tx {
    hash: string
    reference_block: number
    blockNumber: number
    status: string
    content: { type: string; nonce: number; gcr_edits: unknown[]; reference_block: number }
}
const tx = (hash: string, type = "native"): Tx => ({
    hash,
    reference_block: HEIGHT - 1,
    blockNumber: HEIGHT,
    status: "pending",
    // The signed reference block, which the pool's row column must match.
    content: { type, nonce: 1, gcr_edits: [], reference_block: HEIGHT - 1 },
})

// The pool, with the contract of Mempool.receive that the rebuild relies on
// (see mempool.identityAdmission.test.ts): a tx this node's identity check
// refuses is pooled only as vouched, and is handed to `held` when the caller
// gives one.
const pool = new Map<string, Tx>()
const ownCheckRefuses = new Set<string>()
type ReceiveOptions = { rebuild?: boolean; vouched?: boolean; held?: Map<string, Tx> }
const receives: { hashes: string[]; options: ReceiveOptions; prevotedBefore: number }[] = []
spyOn(mempool, "getTransactionsByHashes").mockImplementation((async (hashes: string[]) =>
    hashes.filter(h => pool.has(h)).map(h => structuredClone(pool.get(h)))) as never)
spyOn(mempool, "receive").mockImplementation((async (
    txs: Tx[],
    _returnDiff: boolean,
    options: ReceiveOptions = {},
) => {
    receives.push({ hashes: txs.map(t => t.hash), options, prevotedBefore: prevoted.length })
    for (const served of txs) {
        if (ownCheckRefuses.has(served.hash) && !options.vouched) {
            if (options.rebuild) options.held?.set(served.hash, served)
            continue
        }
        pool.set(served.hash, structuredClone(served))
    }
    return { success: true, mempool: [] }
}) as never)

// A member that holds the block and serves what it is asked for.
const asked: string[][] = []
const holder = (serves: Tx[]) => ({
    identity: "a",
    call: async (req: { params: [{ data: { hashes: string[] } }] }) => {
        const hashes = req.params[0].data.hashes
        asked.push(hashes)
        return { result: 200, response: serves.filter(t => hashes.includes(t.hash)) }
    },
})

function reportedLock(hash: string, ordered: string[], source: unknown) {
    return {
        hash,
        round: ROUND,
        pol: {},
        inputs: {
            previousHash: PARENT,
            orderedTransactions: ordered,
            peerlist: COMMITTEE,
            timestamp: ROUND,
        },
        source,
    }
}

let dir: string
let savedForkConfig: typeof getSharedState.forkConfig

beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "demos-held-txs-"))
    getSharedState.identityFile = path.join(dir, ".demos_identity")
    getSharedState.genesisBlockHash = GENESIS
    getSharedState.lastBlockNumber = HEIGHT - 1
    getSharedState.lastBlockHash = PARENT
    savedForkConfig = getSharedState.forkConfig
    getSharedState.forkConfig = cloneDefaultForkConfig()
    getSharedState.forkConfig.identityQuorum.activationHeight = 0
    pool.clear()
    ownCheckRefuses.clear()
    receives.length = 0
    asked.length = 0
    prevoted.length = 0
    existingCandidate = null
    fetched.locks = []
    resetRoundState()
    resetIdentityQuorum()
})

afterEach(() => {
    getSharedState.forkConfig = savedForkConfig
    fs.rmSync(dir, { recursive: true, force: true })
})

describe("rebuilding a locked block with an identity tx this node's own check refuses", () => {
    // The block the committee locked: a native tx this member holds and an
    // identity tx it does not.
    const LOCKED = blockHash(["t1", "id1"])

    beforeEach(() => {
        pool.set("t1", tx("t1"))
        ownCheckRefuses.add("id1")
        ownCheckRefuses.add("id2")
    })

    it("rebuilds the block, pools the tx as vouched once the hash is the proven one, and has the block to vote on", async () => {
        fetched.locks = [reportedLock(LOCKED, ["t1", "id1"], holder([tx("id1", "identity")]))]

        const candidate = await forgeLockedCandidate(HEIGHT, true, ROUND + 10, COMMITTEE)

        expect(candidate?.block.hash).toBe(LOCKED)
        expect(candidate?.txs.txs.map(t => t.hash)).toEqual(["t1", "id1"])
        expect(candidate?.txs.held).toEqual([])
        expect(asked).toEqual([["id1"]])
        // Served: kept aside, not pooled. Pooled only after the prevote on
        // the proven hash, and then as vouched.
        expect(receives.map(r => [r.hashes, r.options.vouched ?? false, r.prevotedBefore])).toEqual([
            [["id1"], false, 0],
            [["id1"], true, 1],
        ])
        expect(receives[1].options).toEqual({ rebuild: true, vouched: true })
        expect([...pool.keys()].sort()).toEqual(["id1", "t1"])
    })

    describe("in a later merge at the height, which forges a fresh block without the tx", () => {
        // A quorum vouched for id1. The first merge at the height forges
        // with it; this attempt's merge is the second, and leaves it out.
        const id1 = () => tx("id1", "identity")
        beforeEach(() => {
            offerOrder(HEIGHT, [], new Map())
            for (const member of ["a", "b", "c"]) noteOffers(HEIGHT, member, [id1()] as never[])
            expect(settleIdentityQuorum(HEIGHT, COMMITTEE, 3).sitsOut(id1() as never)).toBe(false)
            offerOrder(HEIGHT, [], new Map())
            expect(settleIdentityQuorum(HEIGHT, COMMITTEE, 3).sitsOut(id1() as never)).toBe(true)
        })

        it("rebuilds a block with a proof of lock that has the tx, from the pool of a member that holds it", async () => {
            pool.set("id1", id1())
            fetched.locks = [reportedLock(LOCKED, ["t1", "id1"], holder([]))]

            const candidate = await forgeLockedCandidate(HEIGHT, true, ROUND + 10, COMMITTEE)

            expect(candidate?.block.hash).toBe(LOCKED)
            expect(candidate?.txs.txs.map(t => t.hash)).toEqual(["t1", "id1"])
            expect(candidate?.txs.held).toEqual([])
            expect(asked).toEqual([])
            expect([...pool.keys()].sort()).toEqual(["id1", "t1"])
        })

        it("rebuilds it from the copy served to a member whose own check refuses the tx, and pools the tx as vouched", async () => {
            fetched.locks = [reportedLock(LOCKED, ["t1", "id1"], holder([id1()]))]

            const candidate = await forgeLockedCandidate(HEIGHT, true, ROUND + 10, COMMITTEE)

            expect(candidate?.block.hash).toBe(LOCKED)
            expect(candidate?.txs.txs.map(t => t.hash)).toEqual(["t1", "id1"])
            expect(prevoted).toEqual([LOCKED])
            expect(receives.filter(r => r.options.vouched).map(r => r.hashes)).toEqual([["id1"]])
            expect([...pool.keys()].sort()).toEqual(["id1", "t1"])
        })
    })

    it("pools nothing of a served list that does not rebuild the proven block", async () => {
        // The proof of lock is for LOCKED; the inputs reported beside it
        // name another identity tx.
        fetched.locks = [reportedLock(LOCKED, ["t1", "id2"], holder([tx("id2", "identity")]))]

        const candidate = await forgeLockedCandidate(HEIGHT, true, ROUND + 10, COMMITTEE)

        expect(candidate).toBeNull()
        expect(prevoted).toEqual([])
        expect(receives.map(r => r.options.vouched ?? false)).toEqual([]) // inputs that do not form the locked block are not fetched (GHSA-6pxg)
        expect([...pool.keys()]).toEqual(["t1"])
    })

    it("still rebuilds the block from the inputs that do, after ones that do not", async () => {
        const source = holder([tx("id1", "identity"), tx("id2", "identity")])
        fetched.locks = [
            reportedLock(LOCKED, ["t1", "id2"], source),
            { ...reportedLock(LOCKED, ["t1", "id1"], source), source: { ...source, identity: "b" } },
        ]

        const candidate = await forgeLockedCandidate(HEIGHT, true, ROUND + 10, COMMITTEE)

        expect(candidate?.block.hash).toBe(LOCKED)
        expect(prevoted).toEqual([LOCKED])
        expect(receives.filter(r => r.options.vouched).map(r => r.hashes)).toEqual([["id1"]])
        expect([...pool.keys()].sort()).toEqual(["id1", "t1"])
    })

    it("pools nothing, and ends the attempt, when the block it is given back is not the proven one", async () => {
        fetched.locks = [reportedLock(LOCKED, ["t1", "id1"], holder([tx("id1", "identity")]))]
        for (const other of [
            { number: HEIGHT, hash: "another-block", content: { ordered_transactions: ["t1", "id1"] } },
            { number: HEIGHT, hash: LOCKED, content: { ordered_transactions: ["t1"] } },
        ]) {
            existingCandidate = other
            const error = await forgeLockedCandidate(HEIGHT, true, ROUND + 10, COMMITTEE).catch(e => e)
            expect(error).toBeInstanceOf(abortError)
        }
        expect(receives.some(r => r.options.vouched)).toBe(false)
        expect([...pool.keys()]).toEqual(["t1"])
    })

    it("ends the attempt when the pool does not take the tx", async () => {
        fetched.locks = [reportedLock(LOCKED, ["t1", "id1"], holder([tx("id1", "identity")]))]
        const receive = mempool.receive as unknown as { mockImplementationOnce(fn: unknown): void }
        const keepAside = async (txs: Tx[], _d: boolean, options: ReceiveOptions) => {
            for (const served of txs) options.held?.set(served.hash, served)
            return { success: true, mempool: [] }
        }
        receive.mockImplementationOnce(keepAside)
        receive.mockImplementationOnce(async () => ({ success: true, mempool: [] }))

        const error = await forgeLockedCandidate(HEIGHT, true, ROUND + 10, COMMITTEE).catch(e => e)

        expect(error).toBeInstanceOf(abortError)
        expect([...pool.keys()]).toEqual(["t1"])
    })

    it("before identityQuorum cannot rebuild the block, as before, and pools nothing", async () => {
        getSharedState.forkConfig.identityQuorum.activationHeight = null
        fetched.locks = [reportedLock(LOCKED, ["t1", "id1"], holder([tx("id1", "identity")]))]

        const candidate = await forgeLockedCandidate(HEIGHT, true, ROUND + 10, COMMITTEE)

        expect(candidate).toBeNull()
        expect(prevoted).toEqual([])
        expect(receives.map(r => r.options)).toEqual([{ rebuild: true, lockedCandidate: true }])
        expect([...pool.keys()]).toEqual(["t1"])
    })
})
