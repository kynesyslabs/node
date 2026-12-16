/**
 * Boot sync (the first fast sync before the main loop starts) has no overall
 * time limit, so a source that spends a batch's whole transaction-fetch
 * budget must not be picked again ahead of peers that have not stalled.
 * Any peer at or above our head can be a boot sync source — not only
 * validators or the signers of the block.
 */

import {
    afterEach,
    beforeEach,
    describe,
    expect,
    it,
    jest,
    mock,
    spyOn,
} from "bun:test"
import { makeSignedTx, newAccount } from "../testSupport/signedTx"
import { orderDeterministically } from "@/libs/consensus/v2/routines/deterministicOrder"

const verifyBlock = jest.fn(async (_block: unknown) => ({ valid: true }) as any)
const verifyBlockCertificate = jest.fn(
    async (_block: unknown) => ({ valid: false, reason: "no quorum" }) as any,
)
const withCountedSignatures = jest.fn(async (block: unknown) => block)
const realVerifyBlock = await import("../validation/verifyBlock")
mock.module("../validation/verifyBlock", () => ({
    ...realVerifyBlock,
    verifyBlock,
    verifyBlockCertificate,
    withCountedSignatures,
}))

const hashGCRTables = jest.fn(async (_height: number) => ({}) as any)
const realHashGCR = await import("../gcr/gcr_routines/hashGCR")
mock.module("../gcr/gcr_routines/hashGCR", () => ({
    ...realHashGCR,
    default: hashGCRTables,
}))

mock.module("src/index", () => ({
    gracefulShutdown: jest.fn(async () => {}),
}))
mock.module("src/utilities/logger", () => ({
    __esModule: true,
    default: {
        debug: jest.fn(),
        info: jest.fn(),
        warn: jest.fn(),
        warning: jest.fn(),
        error: jest.fn(),
        only: jest.fn(),
        custom: jest.fn(),
    },
}))

const { default: Chain } = await import("../chain")
const { default: HandleGCR } = await import("../gcr/handleGCR")
const { default: GCR } = await import("../gcr/gcr")
const { default: Datasource } = await import("@/model/datasource")
const { default: TxValidatorPool } =
    await import("../validation/txValidatorPool")
const { validateTx } = await import("../validation/txValidator")
const { getSharedState } = await import("@/utilities/sharedState")
const { default: PeerManager } = await import("@/libs/peer/PeerManager")
const { BroadcastManager } =
    await import("@/libs/communications/broadcastManager")
const { default: Mempool } = await import("../mempool")
const { fastSync } = await import("./Sync")
const { txFetchBudgetMs } = await import("./txBatchFetch")
const { clearDiscreditedHeights } =
    await import("src/libs/consensus/v2/routines/networkAheadVeto")

const HEIGHT = 12
const GENESIS = "genesis"
const OUR_TIP = "our-tip"
const NATIVE_HASHES = { native_subnets_txs: "subnets", native_tlsnotary: "tls" }

const alice = newAccount()
const bob = newAccount()

function makeBlock(number: number, hashes: string[], previousHash?: string) {
    return {
        number,
        hash: `block-hash-${number}`,
        proposer: "forger",
        content: {
            ordered_transactions: hashes,
            peerlist: [],
            previousHash,
            timestamp: 1_700_000_100,
            native_tables_hashes: NATIVE_HASHES,
        },
        validation_data: { signatures: {} },
    } as any
}

const clone = (value: unknown) => JSON.parse(JSON.stringify(value))
const canonicalHashes = (txs: { hash: string }[]) =>
    orderDeterministically(txs as any).map(tx => tx.hash)

let clock = { now: 1_000_000 }
let realSetTimeout: typeof setTimeout
let realClearTimeout: typeof clearTimeout
const wait = (ms: number) =>
    new Promise<void>(resolve => globalThis.setTimeout(resolve, ms))

function installFastClock() {
    realSetTimeout = globalThis.setTimeout
    realClearTimeout = globalThis.clearTimeout
    const timers: {
        due: number
        seq: number
        fn: () => void
        cancelled: boolean
    }[] = []
    let seq = 0
    let draining = false
    const pump = async () => {
        if (draining) return
        draining = true
        while (timers.some(t => !t.cancelled)) {
            timers.sort((a, b) => a.due - b.due || a.seq - b.seq)
            const next = timers.shift()!
            if (next.cancelled) continue
            if (next.due > clock.now) clock.now = next.due
            next.fn()
            await new Promise(resolve => realSetTimeout(resolve, 0))
        }
        draining = false
    }
    spyOn(Date, "now").mockImplementation(() => clock.now)
    globalThis.setTimeout = ((
        fn: (...args: any[]) => void,
        ms = 0,
        ...args: any[]
    ) => {
        const timer = {
            due: clock.now + ms,
            seq: seq++,
            fn: () => fn(...args),
            cancelled: false,
        }
        timers.push(timer)
        if (!draining) realSetTimeout(pump, 0)
        return timer as any
    }) as unknown as typeof setTimeout
    globalThis.clearTimeout = ((timer: any) => {
        if (timer && typeof timer === "object") timer.cancelled = true
    }) as typeof clearTimeout
}

const savedState = {
    batchSyncBlockSize: getSharedState.batchSyncBlockSize,
    fastSyncCount: getSharedState.fastSyncCount,
    lastBlockNumber: getSharedState.lastBlockNumber,
    lastBlockHash: getSharedState.lastBlockHash,
    syncStatus: getSharedState.syncStatus,
}

beforeEach(() => {
    clock = { now: 1_000_000 }
    verifyBlock.mockResolvedValue({ valid: true } as any)
    verifyBlockCertificate.mockResolvedValue({
        valid: false,
        reason: "no quorum",
    } as any)
    withCountedSignatures.mockImplementation(async block => block)
    hashGCRTables.mockResolvedValue({ ...NATIVE_HASHES })
    spyOn(Chain, "getBlockByNumber").mockImplementation((async (n: number) =>
        n <= getSharedState.lastBlockNumber
            ? { number: n, hash: `stored-${n}` }
            : null) as any)
    spyOn(Chain, "getLastBlockNumber").mockImplementation(
        async () => getSharedState.lastBlockNumber,
    )
    spyOn(Chain, "getLastStoredBlockNumber").mockResolvedValue(HEIGHT - 1)
    spyOn(Chain, "getGenesisBlockHash").mockResolvedValue(GENESIS)
    spyOn(Chain, "getExistingTransactionHashes").mockResolvedValue(new Set())
    spyOn(Chain, "checkTxExists").mockResolvedValue(false)
    spyOn(HandleGCR, "deleteAssignedTxsForBlock").mockResolvedValue(0)
    const qb: any = {
        select: () => qb,
        addSelect: () => qb,
        where: () => qb,
        getRawOne: async () => ({ max: null }),
        getRawMany: async () => [],
    }
    spyOn(Datasource, "getInstance").mockResolvedValue({
        getDataSource: () => ({
            getRepository: () => ({
                find: async () => [],
                createQueryBuilder: () => qb,
            }),
        }),
    } as any)
    spyOn(TxValidatorPool.getInstance(), "validate").mockImplementation((async (
        txs: any[],
        isPostFork: boolean,
        domain: any,
    ) =>
        Promise.all(
            txs.map(tx => validateTx(tx, null, isPostFork, domain)),
        )) as any)
    spyOn(Mempool, "cleanMempool").mockResolvedValue(undefined as any)
    spyOn(BroadcastManager, "broadcastOurSyncData").mockResolvedValue(
        undefined as any,
    )
    spyOn(Math, "random").mockReturnValue(0)
    getSharedState.lastBlockNumber = HEIGHT - 1
    getSharedState.lastBlockHash = OUR_TIP
    getSharedState.syncStatus = false
    getSharedState.runMainLoop = true
    getSharedState.isShuttingDown = false
    getSharedState.fastSyncAborted = false
    getSharedState.inSyncLoop = false
    getSharedState.fastSyncCount = 0
    installFastClock()
})

afterEach(() => {
    globalThis.setTimeout = realSetTimeout
    globalThis.clearTimeout = realClearTimeout
    mock.restore()
    clearDiscreditedHeights()
    getSharedState.batchSyncBlockSize = savedState.batchSyncBlockSize
    getSharedState.fastSyncCount = savedState.fastSyncCount
    getSharedState.lastBlockNumber = savedState.lastBlockNumber
    getSharedState.lastBlockHash = savedState.lastBlockHash
    getSharedState.syncStatus = savedState.syncStatus
    getSharedState.runMainLoop = true
    getSharedState.isShuttingDown = false
    getSharedState.fastSyncAborted = false
    getSharedState.inSyncLoop = false
})

/**
 * An unstaked peer that signed no block: eligible because its sync height is
 * at or above the block fast sync needs, with no validator/signer check.
 */
function bootPeer(
    identity: string,
    blocks: any[],
    txs: any[],
    options: { trickle?: boolean; onBatch?: (n: number) => void } = {},
) {
    let batches = 0
    let replies = 0
    const trickle = options.trickle ?? false
    const handle = async (request: any) => {
        const { message, data } = request.params[0]
        if (message === "getBlockByNumber") {
            const n = Number(data.blockNumber)
            return {
                result: 200,
                response:
                    n === 0
                        ? { number: 0, hash: GENESIS }
                        : { number: HEIGHT - 1, hash: OUR_TIP },
            }
        }
        if (message === "getBlocks") {
            const start = data.start - data.limit + 1
            batches++
            options.onBatch?.(batches)
            return {
                result: 200,
                response: clone(
                    blocks.slice(start - HEIGHT, start - HEIGHT + data.limit),
                ),
            }
        }
        return { result: 404, response: [] }
    }
    const peer = {
        identity,
        connection: { string: `http://${identity}` },
        status: { online: true },
        sync: { block: HEIGHT + blocks.length - 1 },
        batches: () => batches,
        replies: () => replies,
        longCall: jest.fn(handle),
        call: jest.fn(async (request: any) => {
            if (trickle) {
                replies++
                await wait(2_900)
                const [first] = request.params[0].data.hashes
                return { result: 200, response: [{ hash: first }] }
            }
            return { result: 200, response: clone(txs) }
        }),
    } as any
    return peer
}

/** A block at HEIGHT carrying a whole batch of transactions. */
function fullBatch() {
    const blockTxs = Array.from({ length: 25 }, (_, i) =>
        makeSignedTx(alice, bob, { height: HEIGHT, nonce: i + 1 }),
    )
    return { blockTxs, block: makeBlock(HEIGHT, canonicalHashes(blockTxs), "parent-hash") }
}

/** Every block applies all of `blockTxs` and is stored, moving the head. */
function acceptBlocks(blockTxs: Array<{ hash: string }>) {
    spyOn(HandleGCR, "applyTransactions").mockResolvedValue({
        successfulTxs: blockTxs.map(tx => tx.hash),
        failedTxs: [],
        skippedTxs: [],
    } as any)
    spyOn(Chain, "insertBlock").mockImplementation((async (inserted: any) => {
        getSharedState.lastBlockNumber = inserted.number
        return {}
    }) as any)
}

describe("boot fast sync peer selection", () => {
    it("asks an unstaked, non-signer peer for the batch's transactions and lets it spend the whole 10-minute budget", async () => {
        const hashes = Array.from(
            { length: 300_000 },
            (_, i) => `0x${i.toString(16).padStart(64, "0")}`,
        )
        const block = makeBlock(HEIGHT, hashes, "parent-hash")
        const peer = bootPeer("0xstakeless", [block], [], {
            trickle: true,
            // Stop the retry loop after the first stalled batch
            onBatch: n => {
                if (n >= 2) getSharedState.isShuttingDown = true
            },
        })
        spyOn(PeerManager.getInstance(), "getAll").mockReturnValue([peer])
        spyOn(Chain, "insertBlock").mockResolvedValue({} as any)
        const t0 = clock.now

        await fastSync([], "index.ts")

        // The sync source — not a validator or block signer — was asked first,
        // and kept being asked until txFetchBudgetMs' 600 s cap.
        expect(peer.replies()).toBe(207)
        expect(clock.now - t0).toBeGreaterThanOrEqual(600_000)
        expect(Chain.insertBlock).not.toHaveBeenCalled()
    })

    it("does not pick a source that ran out a batch's budget again while an unexhausted candidate exists", async () => {
        const { blockTxs, block } = fullBatch()
        const order: string[] = []
        const track = (id: string) => () => {
            order.push(id)
            if (id === "a" && order.filter(x => x === "a").length >= 2) {
                // Unpatched code re-picks the stalled peer once its 60 s
                // cooldown expired during the other peer's stall.
                getSharedState.isShuttingDown = true
            }
        }
        const a = bootPeer("a", [block], [], {
            trickle: true,
            onBatch: track("a"),
        })
        const c = bootPeer("c", [block], blockTxs, {
            onBatch: track("c"),
        })
        const peers = [a]
        const b = bootPeer("b", [block], [], {
            trickle: true,
            onBatch: () => {
                track("b")()
                // An unexhausted candidate arrives once both tricklers have
                // finished (60.05 s each) and a's 60 s cooldown has expired,
                // during the 500 ms pause before the next requestBlocks round.
                globalThis.setTimeout(() => peers.push(c), 60_250)
            },
        })
        peers.push(b)
        spyOn(PeerManager.getInstance(), "getAll").mockReturnValue(peers)
        acceptBlocks(blockTxs)

        await fastSync([], "index.ts")

        expect(order).toEqual(["a", "b", "c"])
        expect(Chain.insertBlock).toHaveBeenCalledTimes(1)
        expect(getSharedState.lastBlockNumber).toBe(HEIGHT)
    })

    it("asks a staked validator before any free key at boot", async () => {
        const { blockTxs, block } = fullBatch()
        const order: string[] = []
        const free = Array.from({ length: 6 }, (_, i) =>
            bootPeer(`free${i}`, [block], [], {
                trickle: true,
                onBatch: () => {
                    order.push(`free${i}`)
                    getSharedState.isShuttingDown = true
                },
            }),
        )
        const validator = bootPeer("validator", [block], blockTxs, {
            onBatch: () => {
                order.push("validator")
            },
        })
        spyOn(PeerManager.getInstance(), "getAll").mockReturnValue([...free, validator])
        spyOn(PeerManager.getInstance(), "isKnownValidator").mockImplementation(
            (identity: string) => identity === "validator",
        )
        acceptBlocks(blockTxs)

        await fastSync([], "index.ts")

        expect(order).toEqual(["validator"])
        expect(getSharedState.lastBlockNumber).toBe(HEIGHT)
    })

    it("puts exhausted sources at the back of the order, rotating oldest first when none is unexhausted", async () => {
        const { blockTxs, block } = fullBatch()
        const order: string[] = []
        const a = bootPeer("a", [block], [], {
            trickle: true,
            onBatch: () => {
                order.push("a")
            },
        })
        // Peer a stalls once, then serves normally on its next turn.
        a.call.mockImplementation(async (request: any) => {
            if (a.batches() === 1) {
                await wait(2_900)
                const [first] = request.params[0].data.hashes
                return { result: 200, response: [{ hash: first }] }
            }
            return { result: 200, response: clone(blockTxs) }
        })
        const b = bootPeer("b", [block], [], {
            trickle: true,
            onBatch: () => {
                order.push("b")
            },
        })
        spyOn(PeerManager.getInstance(), "getAll").mockReturnValue([a, b])
        acceptBlocks(blockTxs)

        await fastSync([], "index.ts")

        expect(order).toEqual(["a", "b", "a"])
        expect(Chain.insertBlock).toHaveBeenCalledTimes(1)
        expect(getSharedState.lastBlockNumber).toBe(HEIGHT)
    })

    it("still uses an exhausted slow source when it is the only one", async () => {
        const { blockTxs, block } = fullBatch()
        const peer = bootPeer("slow-only", [block], [], {
            trickle: true,
        })
        let stalls = 0
        peer.call.mockImplementation(async (request: any) => {
            if (peer.batches() === 1) {
                stalls++
                await wait(2_900)
                const [first] = request.params[0].data.hashes
                return { result: 200, response: [{ hash: first }] }
            }
            return { result: 200, response: clone(blockTxs) }
        })
        spyOn(PeerManager.getInstance(), "getAll").mockReturnValue([peer])
        acceptBlocks(blockTxs)
        const t0 = clock.now

        await fastSync([], "index.ts")

        expect(stalls).toBeGreaterThan(0)
        expect(clock.now - t0).toBeGreaterThan(txFetchBudgetMs(25))
        expect(Chain.insertBlock).toHaveBeenCalledTimes(1)
        expect(getSharedState.lastBlockNumber).toBe(HEIGHT)
    })

    it("catches up from a validator across four full batches", async () => {
        getSharedState.batchSyncBlockSize = 3
        const blocks = Array.from({ length: 12 }, (_, i) =>
            makeBlock(
                HEIGHT + i,
                [],
                i === 0 ? "parent-hash" : `block-hash-${HEIGHT + i - 1}`,
            ),
        )
        const validator = bootPeer("full-validator", blocks, [])
        const other = bootPeer("other-full-source", blocks, [])
        const manager = PeerManager.getInstance()
        spyOn(manager, "getAll").mockReturnValue([other, validator])
        spyOn(manager, "isKnownValidator").mockImplementation(id => id === validator.identity)
        acceptBlocks([])

        await fastSync([], "index.ts")

        expect(other.batches()).toBe(0)
        expect(validator.batches()).toBe(4)
        expect(Chain.insertBlock).toHaveBeenCalledTimes(12)
        expect(getSharedState.lastBlockNumber).toBe(HEIGHT + 11)
    })

    it("shares one transaction deadline across consecutive blocks and retries from the saved head", async () => {
        getSharedState.batchSyncBlockSize = 2
        const tx = makeSignedTx(alice, bob, { height: HEIGHT, nonce: 1 })
        const second = makeSignedTx(alice, bob, { height: HEIGHT + 1, nonce: 2 })
        const blocks = [
            makeBlock(HEIGHT, [tx.hash], "parent-hash"),
            makeBlock(HEIGHT + 1, [second.hash], `block-hash-${HEIGHT}`),
        ]
        const heads: number[] = []
        const peer = bootPeer("shared-deadline", blocks, [], {
            onBatch: n => {
                heads.push(getSharedState.lastBlockNumber)
                if (n > 1) getSharedState.isShuttingDown = true
            },
        })
        peer.call.mockImplementation(async () => {
            await wait(35_000)
            return { result: 200, response: [clone(peer.call.mock.calls.length === 1 ? tx : second)] }
        })
        spyOn(PeerManager.getInstance(), "getAll").mockReturnValue([peer])
        acceptBlocks([tx])
        const start = clock.now
        await fastSync([], "index.ts")
        expect(heads).toEqual([HEIGHT - 1, HEIGHT])
        expect(Chain.insertBlock).toHaveBeenCalledTimes(1)
        expect(clock.now - start).toBeLessThan(65_000)
    })

    it("keeps boot syncing past ten minutes from a sole honest slow peer whose batches stay inside their budget", async () => {
        getSharedState.batchSyncBlockSize = 1
        const blockTxs = Array.from({ length: 12 }, (_, i) =>
            Array.from({ length: 20 }, (_, j) =>
                makeSignedTx(alice, bob, {
                    height: HEIGHT + i,
                    nonce: i * 20 + j + 1,
                }),
            ),
        )
        const allTxs = blockTxs.flat()
        const blocks = blockTxs.map((txs, i) =>
            makeBlock(
                HEIGHT + i,
                canonicalHashes(txs),
                i === 0 ? "parent-hash" : `block-hash-${HEIGHT + i - 1}`,
            ),
        )
        const peer = bootPeer("slow-link", blocks, [], {
            trickle: true,
        })
        peer.call.mockImplementation(async (request: any) => {
            await wait(2_900)
            const [first] = request.params[0].data.hashes
            return {
                result: 200,
                response: clone(allTxs.filter(tx => tx.hash === first)),
            }
        })
        spyOn(PeerManager.getInstance(), "getAll").mockReturnValue([peer])
        let applied = 0
        spyOn(GCR, "getAccountNonces").mockImplementation((async (
            accounts: string[],
        ) =>
            Object.fromEntries(
                accounts.map(a => [a, a === alice.address ? applied : 0]),
            )) as any)
        spyOn(HandleGCR, "applyTransactions").mockImplementation((async (
            txs: any[],
        ) => {
            applied += txs.length
            return {
                successfulTxs: txs.map(tx => tx.hash),
                failedTxs: [],
                skippedTxs: [],
            }
        }) as any)
        spyOn(Chain, "insertBlock").mockImplementation((async (
            inserted: any,
        ) => {
            getSharedState.lastBlockNumber = inserted.number
            return {}
        }) as any)
        const t0 = clock.now

        await fastSync([], "index.ts")

        expect(Chain.insertBlock).toHaveBeenCalledTimes(12)
        expect(getSharedState.lastBlockNumber).toBe(HEIGHT + 11)
        expect(clock.now - t0).toBeGreaterThan(600_000)
    })
})
