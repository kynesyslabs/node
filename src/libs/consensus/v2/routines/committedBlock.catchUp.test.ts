/**
 * A lagging validator catching up through the height probe sees the
 * network ahead from the first verified block until it reaches the peer's
 * claim, across the probe's per-call bound, and stops seeing it as soon as
 * the peer fails to serve a verified next block. Runs the real probe
 * (committedBlock) against the real network-ahead check.
 */

import { afterEach, beforeEach, describe, expect, it, jest, setSystemTime } from "bun:test"

const state = {
    lastBlockNumber: 36,
    lastBlockHash: "b36",
    publicKeyHex: "self",
    inSyncLoop: false,
    fastSyncCount: 1,
    batchSyncBlockSize: 100,
}
let chain: Record<number, any> = {}
let valid = new Set<string>()
// Blocks that disagree with the results we stored for their parent, and
// whether they verify once those results are skipped (skipParentResults)
let parentResultsMismatch = new Map<string, { validWhenSkipped: boolean }>()
// Every verifyBlock call, and every block offered to syncBlockIfRunning
let verifyCalls: { hash: string; skipParentResults: boolean }[] = []
let syncedBlocks: number[] = []
// Whether syncBlockIfRunning accepts a block, as verifySyncedBlock decides
let syncAccepts: (b: any) => boolean = () => true
let onlinePeers: any[] = []
// Signers whose signature on a block counts, and the source and fetch
// deadline each adopt was given
let countedSigners: any[] = []
let adoptedWith: { number: number; source?: string; deadline?: number }[] = []
let lockTaken = 0
// Run while the probe waits for syncLock and when it releases it
let whileProbeWaitsForLock: () => void = () => undefined
let onLockRelease: () => void = () => undefined

jest.mock("src/utilities/logger", () => ({
    __esModule: true,
    default: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), warning: jest.fn(), error: jest.fn() },
}))
jest.mock("src/utilities/sharedState", () => ({ getSharedState: state }))
jest.mock("src/libs/blockchain/chain", () => ({
    __esModule: true,
    default: { getBlockByNumber: async (n: number) => chain[n] ?? null },
}))
jest.mock("src/libs/blockchain/validation/verifyBlock", () => ({
    verifyBlock: async (b: any, _txs?: unknown, options: { skipParentResults?: boolean } = {}) => {
        const skipParentResults = options.skipParentResults === true
        verifyCalls.push({ hash: b.hash, skipParentResults })
        const mismatch = parentResultsMismatch.get(b.hash)
        if (mismatch && !skipParentResults) {
            return { valid: false, reason: "parent_results_root mismatch", parentResultsMismatch: true }
        }
        if (mismatch) {
            return mismatch.validWhenSkipped ? { valid: true } : { valid: false, reason: "insufficient signatures" }
        }
        return valid.has(b.hash) ? { valid: true } : { valid: false, reason: "insufficient signatures" }
    },
}))
jest.mock("src/libs/blockchain/routines/Sync", () => ({
    signerFetchList: async () => countedSigners,
    syncLock: {
        acquire: async () => {
            lockTaken++
            whileProbeWaitsForLock()
            return () => onLockRelease()
        },
    },
    unreconciledGcrBlockNumber: () => null,
    syncBlockIfRunning: async (b: any, source?: any, deadline?: number) => {
        syncedBlocks.push(b.number)
        adoptedWith.push({ number: b.number, source: source?.identity, deadline })
        if (!syncAccepts(b)) return false
        insert(b)
        return true
    },
}))
jest.mock("src/features/metrics/consensusMetrics", () => ({ countConflictingBlock: jest.fn() }))
jest.mock("src/libs/peer/PeerManager", () => ({
    __esModule: true,
    default: { getInstance: () => ({ getPeer: () => undefined, getPeers: () => [], getOfflinePeers: () => ({}) }) },
}))
jest.mock("src/libs/peer", () => ({
    PeerManager: { getInstance: () => ({ getOnlinePeers: async () => onlinePeers }) },
}))
jest.mock("src/libs/consensus/stakedSet", () => ({
    getStakedSet: async () => new Set(["honest", "overclaiming"]),
}))

/** Stores `b` on our chain as our new head, as any insert path does. */
function insert(b: any): void {
    chain[b.number] = b
    state.lastBlockNumber = b.number
    state.lastBlockHash = b.hash
}

const { ADOPT_LOCK_BUDGET_MS, HEIGHT_PROBE_INTERVAL_MS, probePeerHeight, resetCommittedBlockState, scheduleHeightProbe } =
    await import("./committedBlock")
const { CATCH_UP_IDLE_MS, clearDiscreditedHeights, credibleHeight, creditAdvertisedHeight, getAheadValidatorPeers } =
    await import("./networkAheadVeto")

const block = (n: number, hash = `b${n}`, previousHash = `b${n - 1}`): any => ({
    number: n,
    hash,
    content: { previousHash },
    validation_data: { signatures: {} },
})

/** Blocks from..to of the network's chain, each verifying with quorum. */
const network = (from: number, to: number): any[] => {
    const out: any[] = []
    for (let n = from; n <= to; n++) {
        out.push(block(n))
        valid.add(`b${n}`)
    }
    return out
}

const aheadNow = async () => (await getAheadValidatorPeers()).length > 0

/**
 * A staked peer at its signed gossip height that serves `blocks`, recording
 * at each fetch whether the network-ahead check saw it ahead. While `busy`
 * it answers no fetch.
 */
const stakedPeer = (identity: string, gossip: number, blocks: any[]) => {
    const p = {
        identity,
        connection: { string: identity },
        sync: { block: 36 },
        gossip: { height: gossip },
        aheadAtFetch: [] as boolean[],
        busy: false,
        async call(req: any) {
            p.aheadAtFetch.push(await aheadNow())
            if (p.busy) return { result: 500, response: "timeout" }
            const { start } = req.params[0].data
            const below = blocks
                .filter(b => b.number <= start)
                .sort((a, b) => b.number - a.number)
            return below.length > 0
                ? { result: 200, response: below.slice(0, 1) }
                : { result: 404, response: "error" }
        },
    }
    onlinePeers.push(p)
    return p
}

/** Waits, on the real timers, until `done` holds and the probe settled. */
const settle = async (done: () => boolean) => {
    for (let i = 0; i < 400 && !done(); i++) {
        await new Promise(r => setTimeout(r, 5))
    }
    await new Promise(r => setTimeout(r, 20))
    expect(done()).toBe(true)
}

beforeEach(() => {
    state.lastBlockNumber = 36
    state.lastBlockHash = "b36"
    state.inSyncLoop = false
    chain = { 36: block(36) }
    valid = new Set()
    parentResultsMismatch = new Map()
    verifyCalls = []
    syncedBlocks = []
    syncAccepts = () => true
    state.fastSyncCount = 1
    onlinePeers = []
    whileProbeWaitsForLock = () => undefined
    onLockRelease = () => undefined
    countedSigners = []
    adoptedWith = []
    lockTaken = 0
    clearDiscreditedHeights()
    resetCommittedBlockState()
})

afterEach(() => {
    setSystemTime()
})

describe("a validator at 36 behind an honest peer at 100", () => {
    it("sees the network ahead from the first verified block until it reaches 100", async () => {
        const honest = stakedPeer("honest", 100, [block(36), ...network(37, 100)])
        expect(await aheadNow()).toBe(false)

        scheduleHeightProbe(honest as never, 100)
        await settle(() => state.lastBlockNumber === 100)

        // One fetch per block; only the first comes before anything verified,
        // and none of the later ones, across every probe bound, finds it level
        expect(honest.aheadAtFetch.length).toBe(64)
        expect(honest.aheadAtFetch[0]).toBe(false)
        expect(honest.aheadAtFetch.slice(1).every(Boolean)).toBe(true)
        expect(await aheadNow()).toBe(false)
    })

    it("stops seeing it ahead when its block 69 does not verify", async () => {
        const honest = stakedPeer("honest", 100, [
            block(36),
            ...network(37, 68),
            block(69),
            ...network(70, 100),
        ])
        scheduleHeightProbe(honest as never, 100)
        await settle(() => state.lastBlockNumber === 68)

        expect(honest.aheadAtFetch.slice(1).every(Boolean)).toBe(true)
        expect(await aheadNow()).toBe(false)
    })
})

describe("the transactions of a block the probe adopts", () => {
    /** Blocks from..to that carry a transaction and verify with quorum. */
    const withTxs = (from: number, to: number) =>
        network(from, to).map(b => ({ ...b, content: { ...b.content, ordered_transactions: [`t${b.number}`] } }))

    it("come from an online signer of the block, within the lock budget, not from the claimer", async () => {
        const claimer = stakedPeer("overclaiming", 38, [block(36), ...withTxs(37, 38)])
        countedSigners = [{ identity: "signer", status: { online: true } }]
        const started = Date.now()
        scheduleHeightProbe(claimer as never, 38)
        await settle(() => state.lastBlockNumber === 38)

        expect(adoptedWith.map(a => a.source)).toEqual(["signer", "signer"])
        for (const { deadline } of adoptedWith) {
            expect(deadline).toBeGreaterThan(started)
            expect(deadline!).toBeLessThanOrEqual(Date.now() + ADOPT_LOCK_BUDGET_MS)
        }
    })

    it("are left to sync, without taking syncLock, when no signer of the block is online", async () => {
        const claimer = stakedPeer("overclaiming", 38, [block(36), ...withTxs(37, 38)])
        countedSigners = [{ identity: "signer", status: { online: false } }]
        expect(await probePeerHeight(claimer as never, 38)).toBe("credited")

        expect(lockTaken).toBe(0)
        expect(adoptedWith).toEqual([])
        expect(state.lastBlockNumber).toBe(36)
        // The verified block still counts toward the claimer's height
        expect(credibleHeight(claimer as never)).toBe(37)
    })
})

describe("a peer that claims more than it holds", () => {
    it("claiming 1,000,000 without a verified block above our head never counts as ahead", async () => {
        const overclaimingPeer = stakedPeer("overclaiming", 1_000_000, [block(36), block(37)])
        scheduleHeightProbe(overclaimingPeer as never, 1_000_000)
        await settle(() => overclaimingPeer.aheadAtFetch.length === 1)

        expect(overclaimingPeer.aheadAtFetch).toEqual([false])
        expect(await aheadNow()).toBe(false)
        expect(state.lastBlockNumber).toBe(36)
    })

    it("serving the network's 32 next blocks and then nothing is not ahead once the next fetch fails", async () => {
        const overclaimingPeer = stakedPeer("overclaiming", 1_000_000, [block(36), ...network(37, 68)])
        scheduleHeightProbe(overclaimingPeer as never, 1_000_000)
        await settle(() => state.lastBlockNumber === 68 && overclaimingPeer.aheadAtFetch.length === 33)

        expect(overclaimingPeer.aheadAtFetch.slice(1).every(Boolean)).toBe(true)
        expect(await aheadNow()).toBe(false)
    })
})

describe("a verified block another path inserts while the probe waits for syncLock", () => {
    it("ends the catch-up of a peer that claims more than it holds when no sync is running", async () => {
        const overclaimingPeer = stakedPeer("overclaiming", 1_000_036, [block(36), ...network(37, 37)])
        // Our own round stores the peer's block 37 first
        whileProbeWaitsForLock = () => insert(block(37))
        scheduleHeightProbe(overclaimingPeer as never, 1_000_036)
        await settle(() => overclaimingPeer.aheadAtFetch.length === 1 && state.lastBlockNumber === 37)

        expect(state.inSyncLoop).toBe(false)
        expect(await getAheadValidatorPeers()).toEqual([])
    })

    it("keeps the peer ahead when a fast sync started while the probe held the lock", async () => {
        const overclaimingPeer = stakedPeer("overclaiming", 1_000_036, [block(36), ...network(37, 37)])
        whileProbeWaitsForLock = () => insert(block(37))
        // fastSync sets inSyncLoop before it waits for syncLock
        onLockRelease = () => {
            state.inSyncLoop = true
        }
        scheduleHeightProbe(overclaimingPeer as never, 1_000_036)
        await settle(() => overclaimingPeer.aheadAtFetch.length === 1 && state.lastBlockNumber === 37)

        expect(state.inSyncLoop).toBe(true)
        expect((await getAheadValidatorPeers()).length).toBe(1)
    })

    it("keeps the peer ahead when a running fast sync inserted it", async () => {
        state.inSyncLoop = true
        const overclaimingPeer = stakedPeer("overclaiming", 1_000_036, [block(36), ...network(37, 37)])
        whileProbeWaitsForLock = () => insert(block(37))
        scheduleHeightProbe(overclaimingPeer as never, 1_000_036)
        await settle(() => overclaimingPeer.aheadAtFetch.length === 1 && state.lastBlockNumber === 37)

        expect((await getAheadValidatorPeers()).length).toBe(1)
    })

    it("lets an honest peer's catch-up go on at the next probe", async () => {
        const honest = stakedPeer("honest", 100, [block(36), ...network(37, 100)])
        let raced = false
        whileProbeWaitsForLock = () => {
            if (raced) return
            raced = true
            insert(block(37))
        }
        scheduleHeightProbe(honest as never, 100)
        await settle(() => honest.aheadAtFetch.length === 1 && state.lastBlockNumber === 37)
        expect(await aheadNow()).toBe(false)

        // The next heights record from the peer, one probe interval later
        setSystemTime(new Date(Date.now() + HEIGHT_PROBE_INTERVAL_MS + 1))
        scheduleHeightProbe(honest as never, 100)
        await settle(() => state.lastBlockNumber === 100)

        expect(honest.aheadAtFetch.slice(2).every(Boolean)).toBe(true)
        expect(await aheadNow()).toBe(false)
    })
})

describe("with fast sync running", () => {
    it("leaves the blocks to it, ahead while it applies the peer's blocks, until the claim or 30 s without one", async () => {
        state.inSyncLoop = true
        const honest = stakedPeer("honest", 100, [block(36), ...network(37, 100)])
        scheduleHeightProbe(honest as never, 100)
        await settle(() => honest.aheadAtFetch.length === 1)
        expect(state.lastBlockNumber).toBe(36)
        expect(await aheadNow()).toBe(true)

        // Fast sync applies the peer's verified blocks, one batch a while
        const t0 = Date.now()
        for (let n = 37; n <= 60; n++) {
            setSystemTime(new Date(t0 + (n - 36) * 20_000))
            state.lastBlockNumber = n
            creditAdvertisedHeight(honest as never)
            expect(await aheadNow()).toBe(true)
        }
        // Then stalls: the mark ends CATCH_UP_IDLE_MS after its last batch
        setSystemTime(new Date(t0 + 24 * 20_000 + CATCH_UP_IDLE_MS - 1_000))
        expect(await aheadNow()).toBe(true)
        setSystemTime(new Date(t0 + 24 * 20_000 + CATCH_UP_IDLE_MS + 50))
        expect(await aheadNow()).toBe(false)
    })

    it("is not ahead once fast sync reaches the claim", async () => {
        state.inSyncLoop = true
        const honest = stakedPeer("honest", 100, [block(36), ...network(37, 100)])
        scheduleHeightProbe(honest as never, 100)
        await settle(() => honest.aheadAtFetch.length === 1)
        expect(await aheadNow()).toBe(true)

        state.lastBlockNumber = 100
        creditAdvertisedHeight(honest as never)
        expect(await aheadNow()).toBe(false)
    })
})

/**
 * A peer claiming 100 whose catch-up a running fast sync carries: a probe
 * left its block 37 to the sync, which then applied its blocks up to 50.
 */
const carriedBySync = async (blocks: any[]) => {
    state.inSyncLoop = true
    const p = stakedPeer("honest", 100, blocks)
    expect(await probePeerHeight(p as never, 100)).toBe("credited")
    for (let n = 37; n <= 50; n++) insert(block(n))
    creditAdvertisedHeight(p as never)
    expect(await aheadNow()).toBe(true)
    return p
}

describe("a later probe of a peer whose catch-up a running sync carries", () => {
    it("keeps the peer ahead when its fetch gets nothing, until 30 s without a batch", async () => {
        const honest = await carriedBySync([block(36), ...network(37, 100)])
        const lastBatch = Date.now()
        // Busy serving the sync, the peer answers the probe's fetch with nothing
        honest.busy = true
        expect(await probePeerHeight(honest as never, 100)).toBe("none")
        expect(await aheadNow()).toBe(true)

        setSystemTime(new Date(lastBatch + CATCH_UP_IDLE_MS + 50))
        expect(await aheadNow()).toBe(false)
    })

    it("ends the catch-up when its fetch gets nothing and no sync runs", async () => {
        const honest = await carriedBySync([block(36), ...network(37, 100)])
        state.inSyncLoop = false
        honest.busy = true
        expect(await probePeerHeight(honest as never, 100)).toBe("none")
        expect(await aheadNow()).toBe(false)
    })

    it("ends the catch-up when its next block does not verify", async () => {
        const p = await carriedBySync([block(36), ...network(37, 50), block(51)])
        expect(state.inSyncLoop).toBe(true)
        expect(await probePeerHeight(p as never, 100)).toBe("none")
        expect(await aheadNow()).toBe(false)
    })

    it("ends the catch-up when its next block's previous hash is not our head's", async () => {
        valid.add("x51")
        const p = await carriedBySync([block(36), ...network(37, 50), block(51, "x51", "x50")])
        expect(state.inSyncLoop).toBe(true)
        expect(await probePeerHeight(p as never, 100)).toBe("none")
        expect(await aheadNow()).toBe(false)
    })
})

describe("a probe that waits 25 s for syncLock", () => {
    it("keeps the peer ahead until 30 s after it holds the lock", async () => {
        state.inSyncLoop = true
        const honest = stakedPeer("honest", 100, [block(36), ...network(37, 100)])
        const t0 = Date.now()
        setSystemTime(new Date(t0))
        // A running fast sync holds syncLock for 25 s
        whileProbeWaitsForLock = () => setSystemTime(new Date(t0 + 25_000))
        expect(await probePeerHeight(honest as never, 100)).toBe("credited")
        expect(state.lastBlockNumber).toBe(36)

        // The catch-up counts up to the claim; once it lapses, only block
        // 37, verified and left to the sync, does
        setSystemTime(new Date(t0 + 25_000 + CATCH_UP_IDLE_MS - 1_000))
        expect(credibleHeight(honest as never)).toBe(100)
        setSystemTime(new Date(t0 + 25_000 + CATCH_UP_IDLE_MS + 50))
        expect(credibleHeight(honest as never)).toBe(37)
    })
})

describe("a next block that disagrees with the results we stored for our head", () => {
    const b37Checks = () => verifyCalls.filter(c => c.hash === "b37").map(c => c.skipParentResults)

    it("is credited when it verifies with those results skipped, and its adopt is attempted", async () => {
        const honest = stakedPeer("honest", 100, [block(36), ...network(37, 100)])
        parentResultsMismatch.set("b37", { validWhenSkipped: true })

        expect(await probePeerHeight(honest as never, 100)).toBe("catching-up")
        expect(b37Checks()).toEqual([false, true])
        // The adopt goes through syncBlock, which repairs our head's results
        expect(syncedBlocks[0]).toBe(37)
        expect(state.lastBlockNumber).toBe(68)
        expect(credibleHeight(honest as never)).toBe(100)
        expect(await aheadNow()).toBe(true)

        scheduleHeightProbe(honest as never, 100)
        await settle(() => state.lastBlockNumber === 100)
        expect(honest.aheadAtFetch.slice(1).every(Boolean)).toBe(true)
    })

    it("stays credited when its adopt is refused, so fast sync targets it", async () => {
        const honest = stakedPeer("honest", 100, [block(36), ...network(37, 100)])
        parentResultsMismatch.set("b37", { validWhenSkipped: true })
        // The served results do not give the root block 37 commits to
        syncAccepts = b => b.number !== 37

        expect(await probePeerHeight(honest as never, 100)).toBe("credited")
        expect(syncedBlocks).toEqual([37])
        expect(state.lastBlockNumber).toBe(36)
        expect(credibleHeight(honest as never)).toBe(37)
        expect(await aheadNow()).toBe(true)
    })

    it("stays credited when the initial sync has not completed, so the boot fast sync targets it", async () => {
        const honest = stakedPeer("honest", 100, [block(36), ...network(37, 100)])
        parentResultsMismatch.set("b37", { validWhenSkipped: true })
        state.fastSyncCount = 0

        expect(await probePeerHeight(honest as never, 100)).toBe("credited")
        expect(syncedBlocks).toEqual([])
        expect(credibleHeight(honest as never)).toBe(37)
        expect(await aheadNow()).toBe(true)
    })

    it("credits nothing when it also fails with those results skipped", async () => {
        const honest = stakedPeer("honest", 100, [block(36), ...network(37, 100)])
        parentResultsMismatch.set("b37", { validWhenSkipped: false })

        expect(await probePeerHeight(honest as never, 100)).toBe("none")
        expect(b37Checks()).toEqual([false, true])
        expect(syncedBlocks).toEqual([])
        expect(credibleHeight(honest as never)).toBe(36)
        expect(await aheadNow()).toBe(false)
    })

    it("is not checked again with those results skipped when it fails on anything else", async () => {
        const honest = stakedPeer("honest", 100, [block(36), block(37), ...network(38, 100)])

        expect(await probePeerHeight(honest as never, 100)).toBe("none")
        expect(b37Checks()).toEqual([false])
        expect(syncedBlocks).toEqual([])
        expect(credibleHeight(honest as never)).toBe(36)
        expect(await aheadNow()).toBe(false)
    })
})
