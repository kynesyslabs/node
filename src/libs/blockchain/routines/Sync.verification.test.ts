/**
 * A node that syncs a block from one peer must end up in the state the
 * quorum-signed block describes, or not apply the block at all. The block hash
 * covers transaction hashes only, so what the peer serves beyond them is
 * checked against the node's own view before and while applying it.
 */

import {
    afterEach,
    beforeEach,
    describe,
    expect,
    it,
    jest,
    mock,
    setSystemTime,
    spyOn,
} from "bun:test"
import { createHash } from "node:crypto"
import {
    makeSignedTx,
    newAccount,
    type TestAccount,
} from "../testSupport/signedTx"

const verifyBlock = jest.fn(async (_block: unknown) => ({ valid: true }) as any)
const verifyBlockCertificate = jest.fn(
    async (_block: unknown) => ({ valid: false, reason: "no quorum" }) as any,
)
// This suite's blocks carry no signatures; the signature tally has its own suite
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

const gracefulShutdown = jest.fn(async (_signal: string, _exitCode?: number) => {})
mock.module("src/index", () => ({ gracefulShutdown }))

mock.module("src/utilities/logger", () => ({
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

const { default: Chain } = await import("../chain")
const { default: HandleGCR } = await import("../gcr/handleGCR")
const { default: GCR } = await import("../gcr/gcr")
const { default: Datasource } = await import("@/model/datasource")
const { default: TxValidatorPool } = await import("../validation/txValidatorPool")
const { validateTx } = await import("../validation/txValidator")
const { getSharedState } = await import("@/utilities/sharedState")
const { isForkActive, txSignatureContext, serializeTransactionContent } = await import("@/forks")
const { orderDeterministically } = await import(
    "src/libs/consensus/v2/routines/deterministicOrder"
)
const { default: log } = await import("src/utilities/logger")
const { default: PeerManager } = await import("@/libs/peer/PeerManager")
const { BroadcastManager } = await import("@/libs/communications/broadcastManager")
const { default: Mempool } = await import("../mempool")
const { CommittedBlockFollowUpError } = await import("../committedBlockError")
const { signingHaltReason, __resetSigningHalt } = await import(
    "@/libs/identity/signingRecord"
)
const {
    syncBlock,
    syncBlockIfRunning,
    fastSync,
    waitForInFlightBlockApply,
    assertNoUnreconciledGcrState,
    syncLock,
    askTxsForBlocksBatch,
    askTxsForBlock,
    __syncPeerSelection,
} = await import("./Sync")

const HEIGHT = 12
const NATIVE_HASHES = { native_subnets_txs: "subnets", native_tlsnotary: "tls" }

const alice = newAccount()
const bob = newAccount()
const carol = newAccount()

const makeTx = (
    sender: TestAccount,
    options: { nonce?: number; status?: string; signer?: TestAccount } = {},
) => makeSignedTx(sender, bob, { ...options, height: HEIGHT })

function makeBlock(txs: any[], nativeTablesHashes: any = NATIVE_HASHES) {
    return {
        number: HEIGHT,
        hash: "block-hash",
        proposer: "forger",
        content: {
            // The forger commits to the canonical order
            ordered_transactions: orderDeterministically(txs).map(tx => tx.hash),
            peerlist: [],
            timestamp: 1_700_000_100,
            native_tables_hashes: nativeTablesHashes,
        },
        validation_data: { signatures: {} },
    } as any
}

const clone = (value: unknown) => JSON.parse(JSON.stringify(value))

/** A peer that serves `txs` for any transaction request. */
const servingPeer = (txs: any[]) =>
    ({
        identity: "peer-1",
        longCall: jest.fn(async () => ({ result: 200, response: clone(txs) })),
    }) as any

/** Rows of gcr_assigned_txs for the block being applied. */
let assignedRows: { txHash: string }[] = []
const queryBuilder: any = {
    select: () => queryBuilder,
    addSelect: () => queryBuilder,
    where: () => queryBuilder,
    getRawOne: async () => ({ max: null }),
    getRawMany: async () => [],
}
const fakeDatasource = {
    getDataSource: () => ({
        getRepository: () => ({
            find: async () => assignedRows,
            createQueryBuilder: () => queryBuilder,
        }),
    }),
}

const applyTransactions = spyOn(HandleGCR, "applyTransactions")
const deleteAssignedTxsForBlock = spyOn(HandleGCR, "deleteAssignedTxsForBlock")
const insertBlock = spyOn(Chain, "insertBlock")

/** The uncommitted state an apply hands back for the block to commit. */
const PENDING = { write: async () => {}, afterCommit: async () => {} }

function applyResult(result: {
    successfulTxs?: string[]
    failedTxs?: string[]
    skippedTxs?: string[]
}) {
    applyTransactions.mockImplementation((async (
        _txs: any[],
        isRollback: boolean,
        _clock: unknown,
        options?: { defer?: boolean },
    ) =>
        isRollback
            ? { successfulTxs: [], failedTxs: [], skippedTxs: [] }
            : {
                  successfulTxs: result.successfulTxs ?? [],
                  failedTxs: result.failedTxs ?? [],
                  skippedTxs: result.skippedTxs ?? [],
                  pending: options?.defer ? PENDING : undefined,
              }) as any)
}

const forkConfigAtStart = structuredClone(getSharedState.forkConfig)
const chainIdAtStart = getSharedState.chainId

afterEach(() => {
    getSharedState.forkConfig = structuredClone(forkConfigAtStart)
    getSharedState.chainId = chainIdAtStart
    getSharedState.runMainLoop = true
    getSharedState.isShuttingDown = false
    __resetSigningHalt()
})

beforeEach(() => {
    __syncPeerSelection.reset()
    verifyBlock.mockReset()
    verifyBlock.mockResolvedValue({ valid: true })
    verifyBlockCertificate.mockReset()
    verifyBlockCertificate.mockResolvedValue({ valid: false, reason: "no quorum" })
    withCountedSignatures.mockReset()
    withCountedSignatures.mockImplementation(async block => block)
    hashGCRTables.mockReset()
    hashGCRTables.mockResolvedValue({ ...NATIVE_HASHES })

    spyOn(Chain, "getBlockByNumber").mockResolvedValue(null as any)
    spyOn(Chain, "getLastBlockNumber").mockResolvedValue(HEIGHT - 1)
    spyOn(Chain, "getLastStoredBlockNumber").mockResolvedValue(HEIGHT - 1)
    spyOn(queryBuilder, "getRawOne").mockResolvedValue({ max: null })
    spyOn(Chain, "getExistingTransactionHashes").mockResolvedValue(new Set())
    spyOn(Chain, "checkTxExists").mockResolvedValue(false)
    spyOn(GCR, "getAccountNonces").mockImplementation((async (
        accounts: string[],
    ) => Object.fromEntries(accounts.map(a => [a, 0]))) as any)
    assignedRows = []
    spyOn(Datasource, "getInstance").mockResolvedValue(fakeDatasource as any)

    // The node's worker pool, running the same validation inline
    spyOn(TxValidatorPool.getInstance(), "validate").mockImplementation((async (
        txs: any[],
        isPostFork: boolean,
        domain: any,
    ) =>
        Promise.all(txs.map(tx => validateTx(tx, null, isPostFork, domain)))) as any)

    applyTransactions.mockReset()
    deleteAssignedTxsForBlock.mockReset()
    deleteAssignedTxsForBlock.mockResolvedValue(0)
    insertBlock.mockReset()
    insertBlock.mockResolvedValue({} as any)

    getSharedState.lastBlockNumber = HEIGHT - 1
    getSharedState.runMainLoop = true
})

describe("GCR drift check during shutdown", () => {
    it("refuses pushed blocks and drift checks before touching state", async () => {
        getSharedState.runMainLoop = false
        const db = spyOn(Datasource, "getInstance")
        expect(await syncBlockIfRunning(makeBlock([]), servingPeer([]))).toBe(false)
        await expect(assertNoUnreconciledGcrState()).rejects.toThrow("during shutdown")
        expect(db).not.toHaveBeenCalled()
        expect(applyTransactions).not.toHaveBeenCalled()
        expect(insertBlock).not.toHaveBeenCalled()
        expect(deleteAssignedTxsForBlock).not.toHaveBeenCalled()
    })

    it("uses the committed block height when memory is one block behind", async () => {
        spyOn(Chain, "getLastStoredBlockNumber").mockResolvedValue(HEIGHT)
        spyOn(queryBuilder, "getRawOne").mockResolvedValue({ max: HEIGHT })
        await assertNoUnreconciledGcrState()
        expect(applyTransactions).not.toHaveBeenCalled()
        expect(deleteAssignedTxsForBlock).not.toHaveBeenCalled()
    })
})

describe("syncBlock verification", () => {
    it("syncs a correct block: applies the transactions once and inserts the block", async () => {
        const txs = [makeTx(alice), makeTx(bob)]
        const block = makeBlock(txs)
        applyResult({ successfulTxs: txs.map(tx => tx.hash) })

        const synced = await syncBlock(block, servingPeer(txs))

        expect(synced).toBe(true)
        expect(applyTransactions).toHaveBeenCalledTimes(1)
        expect(applyTransactions.mock.calls[0][1]).toBe(false)
        expect((applyTransactions.mock.calls[0] as any[])[3]).toEqual({ defer: true })
        expect(insertBlock).toHaveBeenCalledTimes(1)
        // The state is committed by the block's own insert
        expect((insertBlock.mock.calls[0] as any[])[3]).toBe(PENDING)
        expect(deleteAssignedTxsForBlock).not.toHaveBeenCalled()
    })

    it("derives confirmed from apply: a transaction that fails the same way here is accepted as failed", async () => {
        const ok = makeTx(alice)
        const failing = makeTx(bob, { status: "failed" })
        applyResult({ successfulTxs: [ok.hash], failedTxs: [failing.hash] })

        const synced = await syncBlock(makeBlock([ok, failing]), servingPeer([ok, failing]))

        expect(synced).toBe(true)
        expect(insertBlock).toHaveBeenCalledTimes(1)
    })

    it("rejects a block whose transaction body was altered after the hash was committed", async () => {
        const honest = makeTx(alice)
        const block = makeBlock([honest])
        const tampered = clone(honest)
        tampered.content.amount = "999999"
        tampered.content.data[1].args[1] = "999999"
        applyResult({ successfulTxs: [honest.hash] })

        const synced = await syncBlock(block, servingPeer([tampered]))

        expect(synced).toBe(false)
        expect(applyTransactions).not.toHaveBeenCalled()
        expect(insertBlock).not.toHaveBeenCalled()
    })

    it("rejects a block carrying a transaction with an invalid signature", async () => {
        const forged = makeTx(alice, { signer: carol })
        applyResult({ successfulTxs: [forged.hash] })

        const synced = await syncBlock(makeBlock([forged]), servingPeer([forged]))

        expect(synced).toBe(false)
        expect(applyTransactions).not.toHaveBeenCalled()
        expect(insertBlock).not.toHaveBeenCalled()
    })

    it("rejects a transaction the peer flipped to confirmed that fails here, committing nothing", async () => {
        const ok = makeTx(alice)
        const flipped = makeTx(bob, { status: "confirmed" })
        applyResult({ successfulTxs: [ok.hash], failedTxs: [flipped.hash] })

        const synced = await syncBlock(makeBlock([ok, flipped]), servingPeer([ok, flipped]))

        expect(synced).toBe(false)
        // The apply was held in memory, so there is nothing to insert or undo
        expect(insertBlock).not.toHaveBeenCalled()
        expect(applyTransactions.mock.calls.filter(call => call[1] === true)).toHaveLength(0)
        expect(deleteAssignedTxsForBlock).not.toHaveBeenCalled()
    })

    it("rejects a transaction the peer flipped to failed that applies here, committing nothing", async () => {
        const ok = makeTx(alice)
        const flipped = makeTx(bob, { status: "failed" })
        applyResult({ successfulTxs: [ok.hash, flipped.hash] })

        const synced = await syncBlock(makeBlock([ok, flipped]), servingPeer([ok, flipped]))

        expect(synced).toBe(false)
        expect(insertBlock).not.toHaveBeenCalled()
        expect(applyTransactions.mock.calls.filter(call => call[1] === true)).toHaveLength(0)
        expect(deleteAssignedTxsForBlock).not.toHaveBeenCalled()
    })

    it("rejects a block whose native table hashes differ from the local state before it, without applying", async () => {
        const tx = makeTx(alice)
        hashGCRTables.mockResolvedValue({ ...NATIVE_HASHES, native_subnets_txs: "other" })
        applyResult({ successfulTxs: [tx.hash] })

        const synced = await syncBlock(makeBlock([tx]), servingPeer([tx]))

        expect(synced).toBe(false)
        expect(hashGCRTables).toHaveBeenCalledWith(HEIGHT)
        expect(applyTransactions).not.toHaveBeenCalled()
        expect(insertBlock).not.toHaveBeenCalled()
    })

    it("verifies the block signatures with the nonceEnforcement fork inactive", async () => {
        getSharedState.forkConfig = {
            ...getSharedState.forkConfig,
            nonceEnforcement: {
                ...getSharedState.forkConfig.nonceEnforcement,
                activationHeight: null,
            },
        }
        expect(isForkActive("nonceEnforcement", HEIGHT)).toBe(false)
        verifyBlock.mockResolvedValue({ valid: false, reason: "no quorum" } as any)
        const tx = makeTx(alice)
        applyResult({ successfulTxs: [tx.hash] })

        const synced = await syncBlock(makeBlock([tx]), servingPeer([tx]))

        expect(verifyBlock).toHaveBeenCalledTimes(1)
        expect(synced).toBe(false)
        expect(applyTransactions).not.toHaveBeenCalled()
        expect(insertBlock).not.toHaveBeenCalled()
    })

    it("judges transactions by the rules of the block's own height", async () => {
        const tx = makeTx(alice)
        applyResult({ successfulTxs: [tx.hash] })
        const validate = spyOn(TxValidatorPool.getInstance(), "validate")

        await syncBlock(makeBlock([tx]), servingPeer([tx]))

        const [, isPostFork, domain] = validate.mock.calls[0]
        expect(isPostFork).toBe(isForkActive("osDenomination", HEIGHT))
        expect(domain).toEqual({
            ...txSignatureContext(HEIGHT),
            ed25519SmallOrderRefusal: isForkActive("ed25519SmallOrderRefusal", HEIGHT),
            canonicalAmounts: isForkActive("canonicalTxAmounts", HEIGHT),
        })
    })
})

describe("fast sync after a rejected block", () => {
    /** A peer at HEIGHT that serves `block` with `txs` over the batch endpoints. */
    const batchPeer = (identity: string, block: any, txs: any[]) =>
        ({
            identity,
            connection: { string: `http://${identity}` },
            status: { online: true },
            sync: { block: HEIGHT },
            longCall: jest.fn(async () => ({ result: 200, response: [clone(block)] })),
            call: jest.fn(async () => ({ result: 200, response: clone(txs) })),
        }) as any

    it("selects a live validator with a partial batch before another full source", async () => {
        const other = batchPeer("full-source", makeBlock([]), [])
        other.sync.block += getSharedState.batchSyncBlockSize
        const validator = batchPeer("partial-validator", makeBlock([]), [])
        for (const peer of [other, validator]) {
            peer.longCall.mockImplementation(async () => {
                getSharedState.fastSyncAborted = true
                return { result: 200, response: [] }
            })
        }
        const manager = PeerManager.getInstance()
        spyOn(manager, "getAll").mockReturnValue([other, validator])
        spyOn(manager, "isKnownValidator").mockImplementation(id => id === validator.identity)
        spyOn(Math, "random").mockReturnValue(0)
        spyOn(BroadcastManager, "broadcastOurSyncData").mockResolvedValue(undefined as any)
        getSharedState.fastSyncCount = 1
        await fastSync([], "test")
        expect(validator.longCall).toHaveBeenCalledTimes(1)
        expect(other.longCall).not.toHaveBeenCalled()
    })

    it("uses the available source when a live validator cannot serve the next block", async () => {
        const tx = makeTx(alice)
        const block = makeBlock([tx])
        const validator = batchPeer("missing-validator", block, [])
        const other = batchPeer("available-source", block, [tx])
        validator.longCall.mockResolvedValue({ result: 404, response: [] })
        const manager = PeerManager.getInstance()
        spyOn(manager, "getAll").mockReturnValue([other, validator])
        spyOn(manager, "isKnownValidator").mockImplementation(id => id === validator.identity)
        spyOn(Math, "random").mockReturnValue(0)
        spyOn(BroadcastManager, "broadcastOurSyncData").mockResolvedValue(undefined as any)
        applyResult({ successfulTxs: [tx.hash] })
        insertBlock.mockImplementation((async () => {
            getSharedState.lastBlockNumber = HEIGHT
            return {}
        }) as any)
        getSharedState.fastSyncCount = 1
        await fastSync([], "test")
        expect(validator.longCall).toHaveBeenCalledTimes(1)
        expect(other.call).toHaveBeenCalledTimes(1)
        expect(insertBlock).toHaveBeenCalledTimes(1)
    })

    it("releases the sync lock on abort during the second block's pending read", async () => {
        const tx = makeTx(alice)
        const first = makeBlock([])
        const base = makeBlock([tx])
        const second = {
            ...base,
            number: HEIGHT + 1,
            content: { ...base.content, previousHash: first.hash },
        }
        const peer = batchPeer("pending-source", first, [])
        peer.sync.block = second.number
        peer.longCall.mockResolvedValue({ result: 200, response: [first, second] })
        peer.call.mockImplementation(async () => {
            await Promise.resolve()
            getSharedState.fastSyncAborted = true
            return new Promise(() => {})
        })
        spyOn(PeerManager.getInstance(), "getAll").mockReturnValue([peer])
        spyOn(BroadcastManager, "broadcastOurSyncData").mockResolvedValue(undefined as any)
        applyResult({})
        insertBlock.mockImplementation((async (block: any) => {
            getSharedState.lastBlockNumber = block.number
            return {}
        }) as any)
        getSharedState.fastSyncCount = 1
        await fastSync([], "test")
        expect(peer.call).toHaveBeenCalledTimes(1)
        expect(insertBlock).toHaveBeenCalledTimes(1)
        expect(getSharedState.lastBlockNumber).toBe(HEIGHT)
        expect(syncLock.isLocked()).toBe(false)
        expect(getSharedState.fastSyncAborted).toBe(false)
    })

    it("stops at a transaction reply after abort and prefers a warm source next round", async () => {
        const tx = makeTx(alice)
        const block = makeBlock([tx])
        const slow = batchPeer("late-source", block, [tx])
        const warm = batchPeer("warm-source", block, [tx])
        slow.call.mockImplementation(async () => {
            getSharedState.fastSyncAborted = true
            return { result: 200, response: [clone(tx)] }
        })
        spyOn(PeerManager.getInstance(), "getAll").mockReturnValue([slow, warm])
        spyOn(Math, "random").mockReturnValue(0)
        spyOn(BroadcastManager, "broadcastOurSyncData").mockResolvedValue(undefined as any)
        applyResult({ successfulTxs: [tx.hash] })
        insertBlock.mockImplementation((async () => {
            getSharedState.lastBlockNumber = HEIGHT
            return {}
        }) as any)
        getSharedState.fastSyncCount = 1
        await fastSync([], "test")
        expect(insertBlock).not.toHaveBeenCalled()
        await fastSync([], "test")
        expect(warm.call).toHaveBeenCalledTimes(1)
        expect(insertBlock).toHaveBeenCalledTimes(1)
    })

    it("drops the peer that served a bad body and syncs the block from the next one", async () => {
        const honest = makeTx(alice)
        const block = makeBlock([honest])
        const tampered = clone(honest)
        tampered.content.amount = "999999"
        tampered.content.data[1].args[1] = "999999"

        const bad = batchPeer("bad-peer", block, [tampered])
        const good = batchPeer("good-peer", block, [honest])
        spyOn(PeerManager.getInstance(), "getAll").mockReturnValue([bad, good])
        spyOn(Math, "random").mockReturnValue(0)
        spyOn(BroadcastManager, "broadcastOurSyncData").mockResolvedValue(undefined as any)
        applyResult({ successfulTxs: [honest.hash] })
        insertBlock.mockImplementation((async (inserted: any) => {
            getSharedState.lastBlockNumber = inserted.number
            return {}
        }) as any)
        getSharedState.fastSyncCount = 1

        await fastSync([], "test")

        expect(bad.call).toHaveBeenCalledTimes(1)
        expect(good.call).toHaveBeenCalledTimes(1)
        expect(insertBlock).toHaveBeenCalledTimes(1)
        expect(applyTransactions).toHaveBeenCalledTimes(1)
        expect(getSharedState.lastBlockNumber).toBe(HEIGHT)
    })

    const insertAtTip = () =>
        insertBlock.mockImplementation((async (inserted: any) => {
            getSharedState.lastBlockNumber = inserted.number
            return {}
        }) as any)
    const warned = () => (log.warning as any).mock.calls.map((c: unknown[]) => String(c[0]))

    it("retries from the same peer, without cooling it down or discrediting it, when the signatures could not be checked here", async () => {
        const honest = makeTx(alice)
        const block = makeBlock([honest])
        const peer = batchPeer("unlucky-peer", block, [honest])
        spyOn(PeerManager.getInstance(), "getAll").mockReturnValue([peer])
        spyOn(Math, "random").mockReturnValue(0)
        spyOn(BroadcastManager, "broadcastOurSyncData").mockResolvedValue(undefined as any)
        applyResult({ successfulTxs: [honest.hash] })
        insertAtTip()
        // The first round's tally fails here; the retry's goes through
        withCountedSignatures.mockRejectedValueOnce(
            new realVerifyBlock.SignatureCheckUnavailableError("signer set unavailable"),
        )
        getSharedState.fastSyncCount = 1
        ;(log.warning as any).mockClear()

        await fastSync([], "test")

        expect(withCountedSignatures).toHaveBeenCalledTimes(2)
        expect(peer.longCall).toHaveBeenCalledTimes(2)
        expect(insertBlock).toHaveBeenCalledTimes(1)
        expect(getSharedState.lastBlockNumber).toBe(HEIGHT)
        expect(warned().some((line: string) => line.includes("cooling down peer"))).toBe(false)
        expect(warned().some((line: string) => line.includes("advertised height"))).toBe(false)
    })

    it("cools the peer down and syncs from the next one when a block's counted signatures fall short of the quorum", async () => {
        const honest = makeTx(alice)
        const block = makeBlock([honest])
        const short = batchPeer("short-peer", block, [honest])
        const good = batchPeer("quorum-peer", block, [honest])
        spyOn(PeerManager.getInstance(), "getAll").mockReturnValue([short, good])
        spyOn(Math, "random").mockReturnValue(0)
        spyOn(BroadcastManager, "broadcastOurSyncData").mockResolvedValue(undefined as any)
        applyResult({ successfulTxs: [honest.hash] })
        insertAtTip()
        withCountedSignatures.mockRejectedValueOnce(new Error("insufficient verified pool signatures"))
        getSharedState.fastSyncCount = 1
        ;(log.warning as any).mockClear()

        await fastSync([], "test")

        expect(warned().some((line: string) => line.includes("cooling down peer short-peer"))).toBe(true)
        expect(good.longCall).toHaveBeenCalledTimes(1)
        expect(insertBlock).toHaveBeenCalledTimes(1)
        expect(getSharedState.lastBlockNumber).toBe(HEIGHT)
    })

    it("asks a lone source again while it cools down, unless it spent a repair budget", () => {
        const block = makeBlock([])
        const lone = batchPeer("lone-peer", block, [])
        spyOn(PeerManager.getInstance(), "getAll").mockReturnValue([lone])
        __syncPeerSelection.reset()
        try {
            __syncPeerSelection.cooldown("lone-peer", "test")
            expect(__syncPeerSelection.select(HEIGHT, 1)?.identity).toBe("lone-peer")
            __syncPeerSelection.cooldown("lone-peer", "repair timeout", true)
            expect(__syncPeerSelection.select(HEIGHT, 1)).toBeNull()
        } finally {
            __syncPeerSelection.reset()
        }
    })
})

describe("fast sync under finalityProofs", () => {
    const sha256 = (s: string) => createHash("sha256").update(s).digest("hex")

    /** Block HEIGHT + 1 on top of `block`, hashing to its own hash. */
    function childOf(block: any, parentResultsRoot: string) {
        const content = {
            ordered_transactions: [],
            peerlist: [],
            previousHash: block.hash,
            timestamp: 1_700_000_200,
            native_tables_hashes: NATIVE_HASHES,
            number: HEIGHT + 1,
            parent_results_root: parentResultsRoot,
        }
        return {
            number: HEIGHT + 1,
            hash: sha256(JSON.stringify(content)),
            proposer: "forger",
            content,
            validation_data: { signatures: {} },
        } as any
    }

    const peerWith = (blocks: any[], txs: any[]) =>
        ({
            identity: "peer-1",
            connection: { string: "http://peer-1" },
            status: { online: true },
            sync: { block: HEIGHT + 1 },
            longCall: jest.fn(async () => ({ result: 200, response: clone(blocks) })),
            call: jest.fn(async () => {
                // This fixture serves one batch, including any tail child.
                spyOn(PeerManager.getInstance(), "getAll").mockImplementation(() => {
                    getSharedState.fastSyncAborted = true
                    return []
                })
                return { result: 200, response: clone(txs) }
            }),
        }) as any

    async function syncPair(parentResultsRoot: (tx: any) => Promise<string>) {
        getSharedState.forkConfig.finalityProofs.activationHeight = HEIGHT + 1
        const tx = makeTx(alice)
        const block = makeBlock([tx])
        const child = childOf(block, await parentResultsRoot(tx))
        spyOn(PeerManager.getInstance(), "getAll").mockReturnValue([
            peerWith([child, block], [tx]),
        ])
        spyOn(Math, "random").mockReturnValue(0)
        spyOn(BroadcastManager, "broadcastOurSyncData").mockResolvedValue(undefined as any)
        spyOn(Chain, "getTransactionsFromHashes").mockResolvedValue([])
        spyOn(Chain, "getTransactionResultsFromHashes").mockResolvedValue([])
        applyResult({ successfulTxs: [tx.hash] })
        insertBlock.mockImplementation((async (inserted: any) => {
            getSharedState.lastBlockNumber = inserted.number
            return {}
        }) as any)
        getSharedState.fastSyncCount = 1
        getSharedState.syncStatus = true

        await fastSync([], "test")
    }

    async function confirmedRoot(tx: any): Promise<string> {
        const { leafHash, toHex } = await import("src/libs/crypto/merkle/rfc6962")
        const { jcsCanonicalize } = await import("src/libs/crypto/jcs")
        const leaf = jcsCanonicalize({ code: null, hash: tx.hash, status: "confirmed" })
        return toHex(leafHash(new TextEncoder().encode(leaf)))
    }

    it("stores a block whose results give the root the next block commits to", async () => {
        await syncPair(confirmedRoot)

        expect(insertBlock).toHaveBeenCalledTimes(2)
        expect((insertBlock.mock.calls[0][0] as any).number).toBe(HEIGHT)
        expect(getSharedState.lastBlockNumber).toBe(HEIGHT + 1)
    })

    it("stores nothing and cools the peer down when the next block's root contradicts the results", async () => {
        const warning = log.warning as any
        warning.mockClear()
        await syncPair(async () => "ab".repeat(32))

        expect(applyTransactions).toHaveBeenCalledTimes(1)
        expect(insertBlock).not.toHaveBeenCalled()
        expect(getSharedState.lastBlockNumber).toBe(HEIGHT - 1)
        // An unsigned next block is the peer's word only: the peer is set
        // aside and the block is synced from another one
        const cooled = (log.warning as any).mock.calls.map((c: unknown[]) => String(c[0]))
        expect(
            cooled.some(
                (line: string) =>
                    line.includes("peer peer-1") && line.includes(`block ${HEIGHT + 1} commits`),
            ),
        ).toBe(true)
    })

    describe("when the batch ends at the block", () => {
        const batchSizeAtStart = getSharedState.batchSyncBlockSize
        const validChild = async (tx: any, block: any) => [childOf(block, await confirmedRoot(tx))]
        afterEach(() => {
            getSharedState.batchSyncBlockSize = batchSizeAtStart
        })

        /** Serves `block` as a one-block batch and `child` when asked for the block after it. */
        async function syncLastOfBatch(
            childResponse: (tx: any, block: any) => Promise<any[]>,
            insertFailure?: Error,
            stopDuringApply = false,
            stopBeforeBatchLoop = false,
        ) {
            getSharedState.forkConfig.finalityProofs.activationHeight = HEIGHT + 1
            getSharedState.batchSyncBlockSize = 1
            const tx = makeTx(alice)
            const block = makeBlock([tx])
            const served = await childResponse(tx, block)
            const peer = peerWith([block], [tx])
            peer.longCall = jest.fn(async (request: any) => {
                const { start, limit } = request.params[0].data
                const asksForChild = start === HEIGHT + 1 && limit === 1
                if (asksForChild && stopBeforeBatchLoop) getSharedState.runMainLoop = false
                return { result: 200, response: clone(asksForChild ? served : [block]) }
            })
            spyOn(PeerManager.getInstance(), "getAll").mockReturnValue([peer])
            spyOn(Math, "random").mockReturnValue(0)
            spyOn(BroadcastManager, "broadcastOurSyncData").mockResolvedValue(undefined as any)
            spyOn(Chain, "getTransactionsFromHashes").mockResolvedValue([])
        spyOn(Chain, "getTransactionResultsFromHashes").mockResolvedValue([])
            applyResult({ successfulTxs: [tx.hash] })
            if (stopDuringApply) applyTransactions.mockImplementationOnce((async () => {
                getSharedState.runMainLoop = false
                getSharedState.isShuttingDown = true
                return { successfulTxs: [tx.hash], failedTxs: [], skippedTxs: [], pending: PENDING }
            }) as any)
            insertBlock.mockImplementation((async (inserted: any) => {
                if (insertFailure) {
                    getSharedState.fastSyncAborted = true
                    throw insertFailure
                }
                getSharedState.lastBlockNumber = inserted.number
                return {}
            }) as any)
            getSharedState.fastSyncCount = 1
            getSharedState.syncStatus = true

            await fastSync([], "test")
        }

        it("checks it against the next block fetched from the peer", async () => {
            await syncLastOfBatch(async (tx, block) => [childOf(block, await confirmedRoot(tx))])

            expect((insertBlock.mock.calls[0][0] as any).number).toBe(HEIGHT)
        })

        it("stops before processing a fetched batch when the main loop stops", async () => {
            await syncLastOfBatch(validChild, undefined, false, true)

            expect(applyTransactions).not.toHaveBeenCalled()
            expect(insertBlock).not.toHaveBeenCalled()
            expect(log.info).toHaveBeenCalledWith(
                `[batchDownloadBlocks] Shutdown in progress, stopping before block ${HEIGHT}`,
            )
        })

        it("stores nothing when the fetched next block contradicts its results", async () => {
            await syncLastOfBatch(async (_tx, block) => [childOf(block, "ab".repeat(32))])

            expect(insertBlock).not.toHaveBeenCalled()
            expect(getSharedState.lastBlockNumber).toBe(HEIGHT - 1)
        })

        it("stores nothing and cools the peer down when it serves a block that is not the child", async () => {
            (log.warning as any).mockClear()
            await syncLastOfBatch(async (tx, block) => {
                // Hashes to itself, but builds on another parent
                const impostor = childOf({ ...block, hash: "elsewhere" }, await confirmedRoot(tx))
                return [impostor]
            })

            expect(insertBlock).not.toHaveBeenCalled()
            expect(getSharedState.lastBlockNumber).toBe(HEIGHT - 1)
            const cooled = (log.warning as any).mock.calls.map((c: unknown[]) => String(c[0]))
            expect(
                cooled.some(
                    (line: string) => line.includes("peer peer-1") && line.includes("not built on it"),
                ),
            ).toBe(true)
        })

        it("still checks the block before a tail it leaves out against that tail", async () => {
            getSharedState.forkConfig.finalityProofs.activationHeight = HEIGHT + 1
            getSharedState.batchSyncBlockSize = 2
            const tx = makeTx(alice)
            const block = makeBlock([tx])
            const child = childOf(block, "ab".repeat(32))
            const peer = peerWith([child, block], [tx])
            // The network is past the child, but the peer withholds the block after it
            peer.sync = { block: HEIGHT + 2 }
            peer.longCall = jest.fn(async (request: any) => {
                const { start, limit } = request.params[0].data
                const asksForGrandchild = start === HEIGHT + 2 && limit === 1
                return { result: 200, response: clone(asksForGrandchild ? [child] : [child, block]) }
            })
            spyOn(PeerManager.getInstance(), "getAll").mockReturnValue([peer])
            spyOn(Math, "random").mockReturnValue(0)
            spyOn(BroadcastManager, "broadcastOurSyncData").mockResolvedValue(undefined as any)
            spyOn(Chain, "getTransactionsFromHashes").mockResolvedValue([])
        spyOn(Chain, "getTransactionResultsFromHashes").mockResolvedValue([])
            applyResult({ successfulTxs: [tx.hash] })
            getSharedState.fastSyncCount = 1
            getSharedState.syncStatus = true

            await fastSync([], "test")

            expect(applyTransactions).toHaveBeenCalledTimes(1)
            expect(insertBlock).not.toHaveBeenCalled()
            expect(getSharedState.lastBlockNumber).toBe(HEIGHT - 1)
        })

        it("fetches no transaction that only an unverified block of the batch names", async () => {
            getSharedState.forkConfig.finalityProofs.activationHeight = HEIGHT + 1
            getSharedState.batchSyncBlockSize = 2
            const tx = makeTx(alice)
            const block = makeBlock([tx])
            const named = "ee".repeat(32)
            const child = childOf(block, "ab".repeat(32))
            const forged = { ...child, content: { ...child.content, ordered_transactions: [named] } }
            const peer = peerWith([forged, block], [tx])
            peer.sync = { block: HEIGHT + 2 }
            peer.longCall = jest.fn(async (request: any) => {
                const { start, limit } = request.params[0].data
                const asksForGrandchild = start === HEIGHT + 2 && limit === 1
                return { result: 200, response: clone(asksForGrandchild ? [forged] : [forged, block]) }
            })
            spyOn(PeerManager.getInstance(), "getAll").mockReturnValue([peer])
            spyOn(Math, "random").mockReturnValue(0)
            spyOn(BroadcastManager, "broadcastOurSyncData").mockResolvedValue(undefined as any)
            spyOn(Chain, "getTransactionsFromHashes").mockResolvedValue([])
        spyOn(Chain, "getTransactionResultsFromHashes").mockResolvedValue([])
            applyResult({ successfulTxs: [tx.hash] })
            getSharedState.fastSyncCount = 1
            getSharedState.syncStatus = true

            await fastSync([], "test")

            const asked = peer.call.mock.calls.flatMap((c: any[]) => c[0].params[0].data.hashes ?? [])
            expect(asked).toContain(tx.hash)
            expect(asked).not.toContain(named)
        })

        it("stores nothing when the peer withholds a next block the network has", async () => {
            // A peer asked for HEIGHT + 1 answers with its highest block at or below it
            await syncLastOfBatch(async (_tx, block) => [block])

            expect(applyTransactions).not.toHaveBeenCalled()
            expect(insertBlock).not.toHaveBeenCalled()
            expect(getSharedState.lastBlockNumber).toBe(HEIGHT - 1)
        })

        it("stores the head of a peer that has no next block, whatever another peer claims", async () => {
            getSharedState.forkConfig.finalityProofs.activationHeight = HEIGHT + 1
            getSharedState.batchSyncBlockSize = 1
            const tx = makeTx(alice)
            const block = makeBlock([tx])
            const peer = peerWith([block], [tx])
            peer.sync = { block: HEIGHT }
            const claimant = {
                identity: "peer-2",
                connection: { string: "http://peer-2" },
                status: { online: true },
                sync: { block: HEIGHT - 1 },
                gossip: { height: HEIGHT + 5 },
                longCall: jest.fn(async () => ({ result: 404, response: [] })),
                call: jest.fn(async () => ({ result: 404, response: [] })),
            } as any
            spyOn(PeerManager.getInstance(), "getAll").mockReturnValue([peer, claimant])
            spyOn(Math, "random").mockReturnValue(0)
            spyOn(BroadcastManager, "broadcastOurSyncData").mockResolvedValue(undefined as any)
            spyOn(Chain, "getTransactionsFromHashes").mockResolvedValue([])
        spyOn(Chain, "getTransactionResultsFromHashes").mockResolvedValue([])
            applyResult({ successfulTxs: [tx.hash] })
            insertBlock.mockImplementation((async (inserted: any) => {
                getSharedState.lastBlockNumber = inserted.number
                return {}
            }) as any)
            getSharedState.fastSyncCount = 1
            getSharedState.syncStatus = true

            await fastSync([], "test")

            // Asked for HEIGHT + 1, the peer answered with its head
            expect(insertBlock).toHaveBeenCalledTimes(1)
            expect((insertBlock.mock.calls[0][0] as any).number).toBe(HEIGHT)
        })

        it("does not cool down the peer when local follow-up fails after commit", async () => {
            ;(log.warning as any).mockClear()
            gracefulShutdown.mockClear()
            await syncLastOfBatch(
                validChild, new CommittedBlockFollowUpError(HEIGHT, new Error("side effect failed")))
            await new Promise(resolve => setTimeout(resolve, 0))
            expect(insertBlock).toHaveBeenCalledTimes(1)
            expect(gracefulShutdown).toHaveBeenCalledWith("committed_block_follow_up", 1)
            expect((log.warning as any).mock.calls.some((call: unknown[]) =>
                String(call[0]).includes("cooling down peer peer-1"),
            )).toBe(false)
        })

        it("does not blame a peer when shutdown refuses a block during apply", async () => {
            const handleError = spyOn(await import("@/errors"), "handleError")
            ;(log.warning as any).mockClear()
            try {
                await syncLastOfBatch(validChild, undefined, true)
                expect(handleError).not.toHaveBeenCalled()
                expect((log.warning as any).mock.calls.some((call: unknown[]) =>
                    String(call[0]).includes("cooling down peer peer-1"),
                )).toBe(false)
            } finally {
                handleError.mockRestore()
            }
        })

        describe("from a peer whose catch-up caps its height at the block", () => {
            afterEach(() => {
                clearDiscreditedHeights()
            })

            /**
             * Syncs block HEIGHT as a one-block batch from a peer that
             * advertises `advertised`, has a live catch-up to `claim`, and
             * withholds block HEIGHT + 1. `beforeChild` runs as the peer is
             * asked for that block.
             */
            async function syncTail(
                advertised: number,
                claim = advertised,
                beforeChild?: () => void,
            ) {
                getSharedState.forkConfig.finalityProofs.activationHeight = HEIGHT + 1
                getSharedState.batchSyncBlockSize = 1
                const tx = makeTx(alice)
                const block = makeBlock([tx])
                // Asked for HEIGHT + 1, the peer answers with its highest block at or below it
                const peer = peerWith([block], [tx])
                peer.longCall = jest.fn(async (request: any) => {
                    if (request.params[0].data.start === HEIGHT + 1) beforeChild?.()
                    return { result: 200, response: [clone(block)] }
                })
                peer.sync = { block: HEIGHT - 1 }
                peer.gossip = { height: advertised }
                markCatchUp(peer, claim)
                // The height fast sync works towards is the batch's tail
                expect(credibleHeight(peer)).toBe(HEIGHT)
                spyOn(PeerManager.getInstance(), "getAll").mockReturnValue([peer])
                spyOn(Math, "random").mockReturnValue(0)
                spyOn(BroadcastManager, "broadcastOurSyncData").mockResolvedValue(undefined as any)
                spyOn(Chain, "getTransactionsFromHashes").mockResolvedValue([])
        spyOn(Chain, "getTransactionResultsFromHashes").mockResolvedValue([])
                applyResult({ successfulTxs: [tx.hash] })
                insertBlock.mockImplementation((async (inserted: any) => {
                    getSharedState.lastBlockNumber = inserted.number
                    return {}
                }) as any)
                getSharedState.fastSyncCount = 1
                getSharedState.syncStatus = true

                await fastSync([], "test")
            }

            it("leaves the tail out when the peer advertises a height past it", async () => {
                await syncTail(HEIGHT + 5)

                expect(applyTransactions).not.toHaveBeenCalled()
                expect(insertBlock).not.toHaveBeenCalled()
                expect(getSharedState.lastBlockNumber).toBe(HEIGHT - 1)
            })

            it("stores the tail when the peer advertises the tail as its head", async () => {
                await syncTail(HEIGHT)

                expect(insertBlock).toHaveBeenCalledTimes(1)
                expect((insertBlock.mock.calls[0][0] as any).number).toBe(HEIGHT)
                expect(getSharedState.lastBlockNumber).toBe(HEIGHT)
            })

            describe("with gossip off, where the catch-up carries the peer's claim", () => {
                afterEach(() => {
                    setSystemTime()
                })

                it("leaves the tail out while the catch-up claims a height past it", async () => {
                    let askedForChild = false
                    await syncTail(0, HEIGHT + 5, () => {
                        askedForChild = true
                    })

                    expect(askedForChild).toBe(true)
                    expect(applyTransactions).not.toHaveBeenCalled()
                    expect(insertBlock).not.toHaveBeenCalled()
                    expect(getSharedState.lastBlockNumber).toBe(HEIGHT - 1)
                })

                it("stores the tail once the catch-up has lapsed", async () => {
                    const t0 = Date.now()
                    setSystemTime(new Date(t0))
                    let askedForChild = false
                    await syncTail(0, HEIGHT + 5, () => {
                        askedForChild = true
                        // The mark lapses while the batch is in flight: the
                        // tail is its only block and has not applied yet, so
                        // nothing renewed the mark in time
                        setSystemTime(new Date(t0 + CATCH_UP_IDLE_MS + 1_000))
                    })

                    expect(askedForChild).toBe(true)
                    expect(insertBlock).toHaveBeenCalledTimes(1)
                    expect((insertBlock.mock.calls[0][0] as any).number).toBe(HEIGHT)
                    expect(getSharedState.lastBlockNumber).toBe(HEIGHT)
                })
            })
        })
    })
})

/** A tx whose hash covers `blobBytes` of signed storage data. */
const coherentTx = (blobBytes: number, nonce: number) => {
    const content: any = {
        type: "storage", from: "0x" + "aa".repeat(32), to: "0x" + "bb".repeat(32), amount: 0, nonce, timestamp: 1,
        data: ["storage", { blob: "x".repeat(blobBytes) }], gcr_edits: [],
        transaction_fee: { network_fee: 0, rpc_fee: 0, additional_fee: 0 },
    }
    const hash = createHash("sha256").update(serializeTransactionContent(content, HEIGHT)).digest("hex")
    return { hash, content }
}

describe("a block whose parent was stored with a wrong failure code", () => {
    const TX = "ab".repeat(32)
    const parent = { number: HEIGHT - 1, hash: "parent-hash", content: { ordered_transactions: [TX] } }
    const storedRow = { hash: TX, status: "failed", attrs: { code: "TX_NONCE_INVALID_LOW" }, blockNumber: HEIGHT - 1 }
    const HONEST = "TX_EXPIRED_REFERENCE_BLOCK_OUT_OF_RANGE"

    it("stops a transaction fetch retry when its absolute deadline expires", async () => {
        const block = makeBlock([makeTx(alice)])
        let stoppedAtDeadline = false
        const peer = {
            identity: "deadline-source",
            longCall: jest.fn(async (_request: any, _secure: boolean, options: any) => {
                const deadline = Date.now() + 100
                setSystemTime(new Date(deadline))
                stoppedAtDeadline = options.stopRetry()
                return { result: 200, response: [makeTx(alice)] }
            }),
        } as any

        try {
            setSystemTime(new Date(1_700_000_000_000))
            const deadline = Date.now() + 50
            await expect(askTxsForBlock(block, peer, deadline)).rejects.toThrow("fetch deadline")
            expect(peer.longCall).toHaveBeenCalledTimes(1)
            expect(stoppedAtDeadline).toBe(true)
        } finally {
            setSystemTime()
        }
    })

    function childNeedingRepair() {
        const child = makeBlock([])
        child.content.parent_results_root = "cd".repeat(32)
        spyOn(Chain, "getBlockByNumber").mockImplementation((async (n: number) =>
            n === HEIGHT - 1 ? parent : null) as any)
        verifyBlock
            .mockResolvedValueOnce({ valid: false, parentResultsMismatch: true, reason: "parent_results_root mismatch" })
            .mockResolvedValueOnce({ valid: true })
        return child
    }

    for (const stage of ["first check", "per-block check", "hash fallback"]) {
        it(`cools down the catch-up source without discrediting it when repair times out at the ${stage}`, async () => {
            if (stage === "per-block check") verifyBlock.mockResolvedValueOnce({ valid: true })
            const child = childNeedingRepair()
            const identity = "cancel-repair-" + stage
            let parentRequests = 0
            const peer = {
                identity,
                connection: { string: "http://source" },
                sync: { block: HEIGHT - 1 },
                gossip: { height: HEIGHT },
                longCall: async (request: any) => {
                    const { message } = request.params[0]
                    if (message === "getBlocks") return { result: 200, response: [child] }
                    if (message === "getBlockTransactions") {
                        if (stage === "hash fallback") return { result: 200, response: [] }
                    }
                    if (message === "getBlockTransactions" || message === "getTxsByHashes") {
                        parentRequests++
                        getSharedState.fastSyncAborted = true
                        return { result: 200, response: [clone(storedRow)] }
                    }
                    return { result: 200, response: [] }
                },
            } as any
            getSharedState.fastSyncCount = 1
            markCatchUp(peer, HEIGHT)
            spyOn(PeerManager.getInstance(), "getAll").mockReturnValue([peer])
            spyOn(BroadcastManager, "broadcastOurSyncData").mockResolvedValue(undefined as any)
            ;(log.warning as any).mockClear()
            ;(log.error as any).mockClear()
            try {
                expect(credibleHeight(peer)).toBe(HEIGHT)
                await fastSync([], "test")
                expect(parentRequests).toBe(1)
                expect(credibleHeight(peer)).toBe(HEIGHT)
                expect(log.warning).toHaveBeenCalledWith(expect.stringContaining(
                    `cooling down peer ${identity} for 60s: batch budget reached`,
                ))
                expect(log.error).not.toHaveBeenCalledWith(expect.stringContaining("[batchDownloadBlocks] Rejecting block"))
                expect(insertBlock).not.toHaveBeenCalled()
            } finally {
                getSharedState.fastSyncAborted = false
                clearDiscreditedHeights()
            }
        })
    }

    for (const stage of ["first check", "per-block check"]) {
        it(`stops the batch and skips fork recovery when repair time expires at the ${stage}`, async () => {
            if (stage === "per-block check") verifyBlock.mockResolvedValueOnce({ valid: true })
            const child = childNeedingRepair()
            const identity = `elapsed-repair-${stage}`
            let now = 1_700_000_000_000
            const nowSpy = spyOn(Date, "now").mockImplementation(() => now)
            let parentRequests = 0
            const peer = {
                identity,
                connection: { string: `http://${identity}` },
                sync: { block: HEIGHT - 1 },
                gossip: { height: HEIGHT },
                longCall: async (request: any) => {
                    const { message } = request.params[0]
                    if (message === "getBlocks") return { result: 200, response: [child] }
                    if (message === "getBlockTransactions" || message === "getTxsByHashes") {
                        parentRequests++
                        now += 31_000
                        return { result: 200, response: [clone(storedRow)] }
                    }
                    return { result: 200, response: [] }
                },
                call: async () => ({ result: 200, response: [] }),
            } as any
            const fallback = {
                identity: `${identity}-next`,
                connection: { string: "http://fallback" },
                sync: { block: HEIGHT },
                gossip: { height: HEIGHT },
                longCall: jest.fn(async (request: any) => {
                    if (request.params[0].message === "getBlocks") {
                        getSharedState.fastSyncAborted = true
                        return { result: 404, response: "missing" }
                    }
                    return { result: 200, response: [] }
                }),
            } as any
            getSharedState.fastSyncCount = 1
            getSharedState.lastBlockNumber = HEIGHT - 1
            getSharedState.syncStatus = false
            markCatchUp(peer, HEIGHT)
            spyOn(PeerManager.getInstance(), "getAll").mockReturnValue([peer, fallback])
            spyOn(Math, "random").mockReturnValue(0)
            spyOn(BroadcastManager, "broadcastOurSyncData").mockResolvedValue(undefined as any)
            ;(log.warning as any).mockClear()
            ;(log.error as any).mockClear()
            try {
                await fastSync([], "test")
                expect(parentRequests).toBe(1)
                expect(fallback.longCall).toHaveBeenCalled()
                expect(log.warning).toHaveBeenCalledWith(expect.stringContaining(
                    `cooling down peer ${identity} for 60s: parent repair unfinished at the batch repair timeout`,
                ))
                expect(log.error).not.toHaveBeenCalledWith(expect.stringContaining("[batchDownloadBlocks] Rejecting block"))
                expect(insertBlock).not.toHaveBeenCalled()
            } finally {
                nowSpy.mockRestore()
                getSharedState.fastSyncAborted = false
                clearDiscreditedHeights()
            }
        })
    }

    async function runMultiBlockRepair(
        identity: string,
        options: { batchSize: 2 | 3; firstFetchMs: number; secondFetchMs?: number; applyMs: number; shortenFirstPage?: boolean },
    ) {
        const tx0 = TX
        const tx = makeTx(alice)
        const tx1 = tx.hash
        const parent0 = { number: HEIGHT - 1, hash: `${identity}-parent-0`, content: { ordered_transactions: [tx0] } }
        const row0 = { ...storedRow, hash: tx0, blockNumber: HEIGHT - 1 }
        const row1 = { ...storedRow, hash: tx1, blockNumber: HEIGHT }
        const { resultsRoot, __resetCommitmentCache: resetCommitmentCache } = await import("../finality/commitments")
        resetCommitmentCache()
        const roots = await Promise.all([
            resultsRoot([tx0], new Map([[tx0, { ...row0, attrs: { code: HONEST } }]]), HEIGHT - 1),
            resultsRoot([tx1], new Map([[tx1, { ...row1, attrs: { code: HONEST } }]]), HEIGHT),
        ])
        const blocks = [0, 1, 2].map(i => {
            const base = makeBlock([])
            return {
                ...base,
                number: HEIGHT + i,
                hash: `${identity}-block-${i}`,
                content: {
                    ...base.content,
                    ordered_transactions: i === 0 ? [tx1] : [],
                    previousHash: i === 0 ? parent0.hash : `${identity}-block-${i - 1}`,
                    parent_results_root: i < 2 ? roots[i] : undefined,
                },
            }
        })
        const insertedBlocks = new Map<number, any>()
        const rows = new Map([[tx0, row0], [tx1, row1]])
        spyOn(Chain, "getBlockByNumber").mockImplementation((async (height: number) =>
            height === HEIGHT - 1 ? parent0 : insertedBlocks.get(height) ?? null) as any)
        const storedRows = (async (hashes: string[]) =>
            hashes.flatMap(hash => rows.has(hash) ? [rows.get(hash)] : [])) as any
        spyOn(Chain, "getTransactionsFromHashes").mockImplementation(storedRows)
        spyOn(Chain, "getTransactionResultsFromHashes").mockImplementation(storedRows)
        spyOn(Chain, "setFailureCodes").mockResolvedValue(undefined)

        const callsByHeight = new Map<number, number>()
        verifyBlock.mockImplementation((async (raw: any) => {
            const height = raw.number
            const count = (callsByHeight.get(height) ?? 0) + 1
            callsByHeight.set(height, count)
            if (height === HEIGHT && count === 1) return { valid: true }
            if ((height === HEIGHT && count === 2) || (height === HEIGHT + 1 && count === 1)) {
                return { valid: false, parentResultsMismatch: true, reason: "parent_results_root mismatch" }
            }
            if (height === HEIGHT + 1 && count === 2) return { valid: true }
            return { valid: true }
        }) as any)

        let now = 1_700_000_000_000
        const nowSpy = spyOn(Date, "now").mockImplementation(() => now)
        let parentRequests = 0
        let firstPage = true
        let childRequestSeen = false
        const peer = {
            identity,
            connection: { string: `http://${identity}` },
            sync: { block: HEIGHT + options.batchSize - 1 },
            gossip: { height: HEIGHT + options.batchSize - 1 },
            longCall: jest.fn(async (request: any) => {
                const { message, data } = request.params[0]
                if (message === "getBlocks") {
                    if (options.shortenFirstPage && firstPage && data.limit === 3) {
                        firstPage = false
                        return { result: 200, response: [clone(blocks[1]), clone(blocks[2])] }
                    }
                    if (data.start === HEIGHT + 1 && data.limit === 2) {
                        return { result: 200, response: [clone(blocks[0]), clone(blocks[1])] }
                    }
                    if (data.start === HEIGHT + 2 && data.limit === 1 && !childRequestSeen) {
                        childRequestSeen = true
                        return { result: 200, response: [clone(blocks[2])] }
                    }
                    getSharedState.fastSyncAborted = true
                    return { result: 404, response: "missing" }
                }
                if (message === "getBlockTransactions") {
                    parentRequests++
                    if (parentRequests === 1) now += options.firstFetchMs
                    else now += options.secondFetchMs ?? 0
                    const parentHash = data.blockHash
                    const row = parentHash === parent0.hash ? row0 : row1
                    return { result: 200, response: [{ ...clone(row), attrs: { code: HONEST } }] }
                }
                if (message === "getTxsByHashes") return { result: 200, response: [clone(tx)] }
                return { result: 200, response: [] }
            }),
            call: jest.fn(async () => ({ result: 200, response: [clone(tx)] })),
        } as any
        const fallback = {
            identity: `${identity}-fallback`,
            connection: { string: "http://fallback" },
            sync: { block: HEIGHT + options.batchSize - 1 },
            gossip: { height: HEIGHT + options.batchSize - 1 },
            longCall: jest.fn(async () => {
                getSharedState.fastSyncAborted = true
                return { result: 404, response: "missing" }
            }),
        } as any
        const oldBatchSize = getSharedState.batchSyncBlockSize
        getSharedState.batchSyncBlockSize = options.batchSize
        getSharedState.fastSyncCount = 1
        getSharedState.lastBlockNumber = HEIGHT - 1
        getSharedState.syncStatus = false
        getSharedState.fastSyncAborted = false
        markCatchUp(peer, HEIGHT + options.batchSize - 1)
        markCatchUp(fallback, HEIGHT + options.batchSize - 1)
        spyOn(PeerManager.getInstance(), "getAll").mockReturnValue([peer, fallback])
        spyOn(Math, "random").mockReturnValue(0)
        spyOn(BroadcastManager, "broadcastOurSyncData").mockResolvedValue(undefined as any)
        applyResult({ successfulTxs: [tx1] })
        insertBlock.mockImplementation((async (inserted: any) => {
            now += options.applyMs
            insertedBlocks.set(inserted.number, inserted)
            getSharedState.lastBlockNumber = inserted.number
            return {}
        }) as any)

        try {
            await fastSync([], "test")
            return { peer, fallback, parentRequests, callsByHeight }
        } finally {
            nowSpy.mockRestore()
            getSharedState.batchSyncBlockSize = oldBatchSize
            getSharedState.fastSyncAborted = false
            clearDiscreditedHeights()
        }
    }

    const expectBatchRepairTimedOut = (identity: string) => {
        expect(log.warning).toHaveBeenCalledWith(expect.stringContaining(
            `cooling down peer ${identity} for 60s: parent repair unfinished at the batch repair timeout`,
        ))
        expect(log.error).not.toHaveBeenCalledWith(expect.stringContaining("[batchDownloadBlocks] Rejecting block"))
        expect(insertBlock).toHaveBeenCalledTimes(1)
        expect((insertBlock.mock.calls[0][0] as any).number).toBe(HEIGHT)
    }

    it("shares the spent repair budget across blocks in one batch", async () => {
        const identity = "shared-repair-budget"
        ;(log.warning as any).mockClear()
        ;(log.error as any).mockClear()

        const result = await runMultiBlockRepair(identity, {
            batchSize: 2,
            firstFetchMs: 20_000,
            secondFetchMs: 6_000,
            applyMs: 5_000,
        })

        expect(result.parentRequests).toBe(2)
        expectBatchRepairTimedOut(identity)
        expect(result.fallback.longCall).toHaveBeenCalledTimes(1)
    })

    it("does not fetch a parent again after the batch budget is already spent", async () => {
        const identity = "spent-repair-budget"
        ;(log.warning as any).mockClear()
        ;(log.error as any).mockClear()

        const result = await runMultiBlockRepair(identity, {
            batchSize: 2,
            firstFetchMs: 29_500,
            applyMs: 500,
        })

        expect(result.parentRequests).toBe(1)
        expect(result.fallback.longCall).toHaveBeenCalledTimes(1)
        expectBatchRepairTimedOut(identity)
    })

    it("keeps one repair budget through shortened-page recursion", async () => {
        const identity = "recursive-repair-budget"
        ;(log.warning as any).mockClear()
        ;(log.error as any).mockClear()

        const result = await runMultiBlockRepair(identity, {
            batchSize: 3,
            firstFetchMs: 20_000,
            secondFetchMs: 6_000,
            applyMs: 5_000,
            shortenFirstPage: true,
        })

        expect(result.peer.longCall.mock.calls
            .filter((call: any[]) => call[0].params[0].message === "getBlocks")
            .slice(0, 2)
            .map((call: any[]) => call[0].params[0].data.limit))
            .toEqual([3, 2])
        expect(result.parentRequests).toBe(2)
        expectBatchRepairTimedOut(identity)
        expect(result.fallback.longCall).toHaveBeenCalledTimes(1)
    })

    for (const endpoint of ["getBlockTransactions", "getTxsByHashes"]) {
        it(`does not retry ${endpoint} when shutdown starts during repair`, async () => {
            const { default: Peer } = await import("@/libs/peer/Peer")
            const child = childNeedingRepair()
            const attempts: string[] = []
            const peer = {
                identity: "shutdown-source",
                connection: { string: "http://source" },
                longCall: Peer.prototype.longCall,
                call: async (request: any) => {
                    const { message } = request.params[0]
                    attempts.push(message)
                    if (message !== endpoint) return { result: 200, response: [] }
                    getSharedState.isShuttingDown = true
                    return { result: 503, response: [] }
                },
            } as any
            expect(await syncBlock(child, peer)).toBe(false)
            expect(attempts).toEqual(endpoint === "getBlockTransactions"
                ? ["getBlockTransactions"]
                : ["getBlockTransactions", "getTxsByHashes"])
        })
    }

    async function syncChild(servedCode: string, source?: any) {
        const { resultsRoot, __resetCommitmentCache } = await import("../finality/commitments")
        __resetCommitmentCache()
        const committed = await resultsRoot(
            [TX],
            new Map([[TX, { ...storedRow, attrs: { code: HONEST } }]]),
            HEIGHT - 1,
        )
        const child = makeBlock([])
        child.content.parent_results_root = committed
        spyOn(Chain, "getBlockByNumber").mockImplementation((async (n: number) =>
            n === HEIGHT - 1 ? parent : null) as any)
        spyOn(Chain, "getTransactionsFromHashes").mockResolvedValue([clone(storedRow)] as any)
        spyOn(Chain, "getTransactionResultsFromHashes").mockResolvedValue([clone(storedRow)] as any)
        const setFailureCodes = spyOn(Chain, "setFailureCodes").mockResolvedValue(undefined)
        setFailureCodes.mockClear()
        // The block verifies on everything but the parent's stored results
        verifyBlock
            .mockResolvedValueOnce({ valid: false, parentResultsMismatch: true, reason: "parent_results_root mismatch" })
            .mockResolvedValueOnce({ valid: true })
            .mockResolvedValueOnce({ valid: true })
        applyResult({})
        const peer = source ?? servingPeer([{ hash: TX, status: "failed", attrs: { code: servedCode } }])

        const synced = await syncBlock(child, peer)
        return { synced, setFailureCodes }
    }

    it("repairs a pushed block while a previous fast sync is aborted", async () => {
        getSharedState.fastSyncAborted = true
        try {
            const { synced, setFailureCodes } = await syncChild(HONEST)
            expect(synced).toBe(true)
            expect(setFailureCodes).toHaveBeenCalledWith(HEIGHT - 1, new Map([[TX, HONEST]]))
        } finally {
            getSharedState.fastSyncAborted = false
        }
    })

    it("repairs the parent after a transient hash fetch failure", async () => {
        const { default: Peer } = await import("@/libs/peer/Peer")
        let attempts = 0
        const { synced, setFailureCodes } = await syncChild(HONEST, {
            identity: "retry-source",
            connection: { string: "http://source" },
            longCall: Peer.prototype.longCall,
            call: async (request: any) => {
                if (request.params[0].message === "getBlockTransactions") {
                    return { result: 200, response: [] }
                }
                if (++attempts === 1) return { result: 503, response: [] }
                return { result: 200, response: [{ hash: TX, status: "failed", attrs: { code: HONEST } }] }
            },
        })
        expect(attempts).toBe(2)
        expect(synced).toBe(true)
        expect(setFailureCodes).toHaveBeenCalledWith(HEIGHT - 1, new Map([[TX, HONEST]]))
    })

    it("rewrites the code to the one the verified block commits to, then stores the block", async () => {
        const { synced, setFailureCodes } = await syncChild(HONEST)

        expect(synced).toBe(true)
        expect((verifyBlock.mock.calls[1] as any[])[2]).toEqual({ skipParentResults: true })
        expect(setFailureCodes).toHaveBeenCalledWith(HEIGHT - 1, new Map([[TX, HONEST]]))
        expect(insertBlock).toHaveBeenCalledTimes(1)
    })

    it("keeps the stored code and rejects the block when the served codes do not give its root", async () => {
        const { synced, setFailureCodes } = await syncChild("TX_EXECUTE_FAILED")

        expect(synced).toBe(false)
        expect(setFailureCodes).not.toHaveBeenCalled()
        expect(insertBlock).not.toHaveBeenCalled()
    })

    for (const [scenario, expectedReplies] of [
        ["repair deadline", 6],
        ["earlier caller deadline", 2],
        ["unrelated fast sync abort followed by repair deadline", 6],
        ["shutdown", 1],
    ] as const) {
        it(`stops substantial partial parent replies on ${scenario}`, async () => {
            // Each reply serves one parent tx whose hash covers 3 MiB: a substantial
            // reply, so only a deadline or shutdown ends the loop.
            const served = Array.from({ length: 20 }, (_, i) => coherentTx(3 * 1024 * 1024 + 1, i + 1))
            const byHash = new Map(served.map(tx => [tx.hash, tx]))
            const hashes = served.map(tx => tx.hash)
            const storedParent = { ...parent, content: { ordered_transactions: hashes } }
            const child = makeBlock([])
            child.content.parent_results_root = "cd".repeat(32)
            spyOn(Chain, "getBlockByNumber").mockImplementation((async (n: number) =>
                n === HEIGHT - 1 ? storedParent : null) as any)
            const write = spyOn(Chain, "setFailureCodes").mockResolvedValue(undefined)
            write.mockClear()
            verifyBlock
                .mockResolvedValueOnce({ valid: false, parentResultsMismatch: true, reason: "parent_results_root mismatch" })
                .mockResolvedValueOnce({ valid: true })

            const realNow = Date.now
            const start = realNow()
            let now = start
            let replies = 0
            const peer = {
                identity: "peer-1",
                longCall: async (request: any) => {
                    const call = request.params[0]
                    if (call.message === "getBlockTransactions") {
                        return { result: 200, response: [] }
                    }
                    now += 5_000
                    replies++
                    if (scenario.startsWith("unrelated")) getSharedState.fastSyncAborted = true
                    if (scenario === "shutdown") getSharedState.isShuttingDown = true
                    return { result: 200, response: [byHash.get(call.data.hashes[0])] }
                },
            } as any
            const deadline = scenario === "earlier caller deadline" ? start + 10_000 : undefined
            Date.now = () => now
            try {
                expect(await syncBlock(child, peer, deadline)).toBe(false)
                expect(replies).toBe(expectedReplies)
                expect(now - start).toBeLessThanOrEqual(30_000)
                expect(write).not.toHaveBeenCalled()
                expect(insertBlock).not.toHaveBeenCalled()
            } finally {
                Date.now = realNow
                getSharedState.fastSyncAborted = false
            }
        })
    }

    it("keeps the stored codes when the parent transaction set is incomplete", async () => {
        const { resultsRoot, __resetCommitmentCache } = await import("../finality/commitments")
        __resetCommitmentCache()
        const other = { ...storedRow, hash: "cd".repeat(32), attrs: { code: HONEST } }
        const parentWithTwo = {
            ...parent,
            content: { ordered_transactions: [TX, other.hash] },
        }
        const committed = await resultsRoot(
            parentWithTwo.content.ordered_transactions,
            new Map([
                [TX, { ...storedRow, attrs: { code: HONEST } }],
                [other.hash, other],
            ]),
            HEIGHT - 1,
        )
        const child = makeBlock([])
        child.content.parent_results_root = committed
        spyOn(Chain, "getBlockByNumber").mockImplementation((async (n: number) =>
            n === HEIGHT - 1 ? parentWithTwo : null) as any)
        spyOn(Chain, "getTransactionsFromHashes").mockResolvedValue([clone(storedRow), clone(other)] as any)
        spyOn(Chain, "getTransactionResultsFromHashes").mockResolvedValue([clone(storedRow), clone(other)] as any)
        const setFailureCodes = spyOn(Chain, "setFailureCodes").mockResolvedValue(undefined)
        setFailureCodes.mockClear()
        verifyBlock
            .mockResolvedValueOnce({ valid: false, parentResultsMismatch: true, reason: "parent_results_root mismatch" })
            .mockResolvedValueOnce({ valid: true })
            .mockResolvedValueOnce({ valid: true })
        applyResult({})

        expect(await syncBlock(child, servingPeer([{ hash: TX, attrs: { code: HONEST } }]))).toBe(false)
        expect(setFailureCodes).not.toHaveBeenCalled()
        expect(insertBlock).not.toHaveBeenCalled()
    })
})

describe("transaction fetch limits", () => {
    const hashes = Array.from({ length: 20 }, (_, i) => `tx-${i}`)
    const block = { number: HEIGHT, hash: "fetch-block", content: { ordered_transactions: hashes } } as any

    it("ends a fetch after repeated small partial replies", async () => {
        ;(log.warning as any).mockClear()
        let replies = 0
        const peer = {
            identity: "peer-1",
            longCall: jest.fn(async (request: any) => {
                if (request.params[0].message === "getBlockTransactions") {
                    return { result: 200, response: [] }
                }
                return { result: 200, response: [{ hash: hashes[replies++] }] }
            }),
        } as any

        const served = await askTxsForBlock(block, peer)
        expect(served.length).toBeLessThan(hashes.length)
        expect(replies).toBeLessThanOrEqual(2)
        expect((log.warning as any).mock.calls.map((call: unknown[]) => String(call[0]))).toContain(
            `Peer peer-1 served 2 small partial replies for block ${HEIGHT}; stopping the fetch`,
        )
    })

    it("counts many small rows without serializing the whole reply", async () => {
        let replies = 0
        const peer = {
            identity: "peer-1",
            longCall: jest.fn(async (request: any) => {
                if (request.params[0].message === "getBlockTransactions") {
                    return { result: 200, response: [] }
                }
                const start = replies++ * 8
                return {
                    result: 200,
                    response: hashes.slice(start, start + 8).map(hash => ({ hash, content: "small" })),
                }
            }),
        } as any
        const stringify = JSON.stringify
        let serializedRowArrays = 0
        JSON.stringify = ((value: any, ...args: any[]) => {
            if (Array.isArray(value) && value.some(row => hashes.includes(row?.hash))) {
                serializedRowArrays++
            }
            return stringify(value, ...args)
        }) as typeof JSON.stringify
        try {
            const served = await askTxsForBlock(block, peer)
            expect(served).toHaveLength(16)
            expect(replies).toBe(2)
            expect(serializedRowArrays).toBe(0)
        } finally {
            JSON.stringify = stringify
        }
    })

    it("counts distinct hashes when checking reply progress", async () => {
        let replies = 0
        const peer = {
            identity: "peer-1",
            longCall: jest.fn(async (request: any) => {
                if (request.params[0].message === "getBlockTransactions") {
                    return { result: 200, response: [] }
                }
                const tx = { hash: hashes[replies++], content: "x".repeat(200 * 1024) }
                return { result: 200, response: Array(20).fill(tx) }
            }),
        } as any

        const served = await askTxsForBlock(block, peer)
        expect(served.length).toBeLessThan(hashes.length)
        expect(replies).toBeLessThanOrEqual(2)
    })

    it("keeps fetching after a small partial reply followed by a substantial one", async () => {
        const big = coherentTx(4 * 1024 * 1024, 2)
        const wanted = [hashes[0], big.hash, ...hashes.slice(2)]
        const bigBlock = { ...block, content: { ordered_transactions: wanted } }
        let replies = 0
        const peer = {
            identity: "peer-1",
            longCall: jest.fn(async (request: any) => {
                if (request.params[0].message === "getBlockTransactions") {
                    return { result: 200, response: [] }
                }
                replies++
                if (replies === 1) {
                    return { result: 200, response: [{ hash: hashes[0] }] }
                }
                return {
                    result: 200,
                    response: replies === 2 ? [big] : hashes.slice(2).map(hash => ({ hash })),
                }
            }),
        } as any

        const served = await askTxsForBlock(bigBlock, peer)
        expect(served.map(tx => tx.hash)).toEqual(wanted)
        expect(replies).toBe(3)
    })

    it("counts only the bytes a served tx's hash covers as progress", async () => {
        // A wanted tx padded past the bound, in its content (no longer its
        // hash) or beside it (unsigned), is still a small reply.
        const small = Array.from({ length: 20 }, (_, i) => coherentTx(10, i + 1))
        const wanted = small.map(tx => tx.hash)
        const padBlock = { ...block, content: { ordered_transactions: wanted } }
        const pad = "x".repeat(4 * 1024 * 1024)
        let replies = 0
        const peer = {
            identity: "peer-1",
            longCall: jest.fn(async (request: any) => {
                if (request.params[0].message === "getBlockTransactions") {
                    return { result: 200, response: [] }
                }
                const tx = small[replies]
                const padded = replies % 2 === 0
                    ? { ...tx, extra: pad }
                    : { ...tx, content: { ...tx.content, data: ["storage", { blob: pad }] } }
                replies++
                return { result: 200, response: [padded] }
            }),
        } as any

        const served = await askTxsForBlock(padBlock, peer)
        expect(served.length).toBeLessThan(wanted.length)
        expect(replies).toBe(2)
    })

    it("ends a fetch at its overall deadline", async () => {
        const realNow = Date.now
        let now = realNow()
        Date.now = () => now
        let replies = 0
        const peer = {
            identity: "peer-1",
            longCall: jest.fn(async (request: any) => {
                if (request.params[0].message === "getBlockTransactions") {
                    return { result: 200, response: [] }
                }
                now += 61_000
                return { result: 200, response: [{ hash: hashes[replies++] }] }
            }),
        } as any
        try {
            await expect(askTxsForBlock(block, peer)).rejects.toThrow("fetch deadline")
            expect(replies).toBe(1)
        } finally {
            Date.now = realNow
        }
    })

    it("checks the deadline after a complete reply", async () => {
        const realNow = Date.now
        let now = realNow()
        Date.now = () => now
        const peer = {
            identity: "peer-1",
            longCall: jest.fn(async () => {
                now += 61_000
                return { result: 200, response: hashes.map(hash => ({ hash })) }
            }),
        } as any
        try {
            await expect(askTxsForBlock(block, peer)).rejects.toThrow("fetch deadline")
        } finally {
            Date.now = realNow
        }
    })
})

describe("rejection handling", () => {
    const coolingDown = () =>
        (log.warning as any).mock.calls
            .map((call: unknown[]) => String(call[0]))
            .filter((line: string) => line.includes("cooling down peer"))

    it("cools down the peer that pushed a rejected block", async () => {
        const tx = makeTx(alice)
        const tampered = clone(tx)
        tampered.content.amount = "999999"
        ;(log.warning as any).mockClear()

        await syncBlock(makeBlock([tx]), servingPeer([tampered]))

        expect(coolingDown().some((line: string) => line.includes("peer-1"))).toBe(true)
    })

    it("rejects a pushed block from an unknown sender without touching a cooldown", async () => {
        hashGCRTables.mockResolvedValue({ ...NATIVE_HASHES, native_subnets_txs: "other" })
        ;(log.warning as any).mockClear()

        const synced = await syncBlock(makeBlock([]), undefined as any)

        expect(synced).toBe(false)
        expect(coolingDown()).toHaveLength(0)
    })

    it("lets a throwing apply through without touching state", async () => {
        const ok = makeTx(alice)
        const other = makeTx(bob)
        applyTransactions.mockImplementation((async () => {
            throw new Error("database went away")
        }) as any)

        const failure = await syncBlock(makeBlock([ok, other]), servingPeer([ok, other])).catch(e => e)

        expect(failure.message).toBe("database went away")
        // Nothing was committed, so nothing is undone
        expect(applyTransactions.mock.calls.filter(call => call[1] === true)).toHaveLength(0)
        expect(deleteAssignedTxsForBlock).not.toHaveBeenCalled()
        expect(insertBlock).not.toHaveBeenCalled()
    })

    it("leaves state alone when the block's insert fails: the edits commit with it or not at all", async () => {
        const tx = makeTx(alice)
        applyResult({ successfulTxs: [tx.hash] })
        insertBlock.mockRejectedValue(new Error("connection reset during insert"))

        const failure = await syncBlock(makeBlock([tx]), servingPeer([tx])).catch(e => e)

        expect(failure.message).toBe("connection reset during insert")
        expect(insertBlock).toHaveBeenCalledTimes(1)
        expect((insertBlock.mock.calls[0] as any[])[3]).toBe(PENDING)
        expect(applyTransactions.mock.calls.filter(call => call[1] === true)).toHaveLength(0)
        expect(deleteAssignedTxsForBlock).not.toHaveBeenCalled()
        expect(getSharedState.syncStatus).toBe(false)
    })

    it("shuts down gracefully, with signing stopped, when the block committed but its follow-up failed", async () => {
        const tx = makeTx(alice)
        applyResult({ successfulTxs: [tx.hash] })
        insertBlock.mockRejectedValue(
            new CommittedBlockFollowUpError(HEIGHT, new Error("side effect failed")),
        )
        const exit = spyOn(process, "exit").mockImplementation((() => {
            throw new Error("process.exit called")
        }) as never)

        try {
            const failure = await syncBlock(makeBlock([tx]), servingPeer([tx])).catch(e => e)
            // The shutdown is reached through a dynamic import
            await new Promise(resolve => setTimeout(resolve, 0))

            expect(exit).not.toHaveBeenCalled()
            expect(failure).toBeInstanceOf(CommittedBlockFollowUpError)
            expect(signingHaltReason()).toContain(`Block ${HEIGHT} committed`)
            expect(gracefulShutdown).toHaveBeenCalledWith("committed_block_follow_up", 1)
            await waitForInFlightBlockApply()
            expect(getSharedState.syncStatus).toBe(false)
        } finally {
            exit.mockRestore()
        }
    })

    it("leaves state alone when a throwing apply had assigned nothing", async () => {
        const tx = makeTx(alice)
        applyTransactions.mockRejectedValue(new Error("database went away"))

        await syncBlock(makeBlock([tx]), servingPeer([tx])).catch(() => undefined)

        expect(applyTransactions.mock.calls.filter(call => call[1] === true)).toHaveLength(0)
        expect(deleteAssignedTxsForBlock).not.toHaveBeenCalled()
    })
})

describe("fast sync with a forked block", () => {
    const peerServing = (identity: string, block: any, txs: any[]) => {
        const handle = async (request: any) => {
            const message = request.params[0].message
            if (message === "getBlocks") {
                return { result: 200, response: [clone(block)] }
            }
            return { result: 200, response: clone(txs) }
        }
        return {
            identity,
            connection: { string: `http://${identity}` },
            status: { online: true },
            sync: { block: HEIGHT },
            longCall: jest.fn(handle),
            call: jest.fn(handle),
        } as any
    }

    it("treats a rejected recovered variant as no source, then syncs the block on the next round", async () => {
        const honest = makeTx(alice)
        const tampered = clone(honest)
        tampered.content.amount = "999999"
        const forkedBlock = makeBlock([honest])
        const variant = { ...makeBlock([honest]), hash: "variant-hash" }

        const primary = peerServing("primary", forkedBlock, [honest])
        const recovery = peerServing("recovery", variant, [tampered])
        spyOn(PeerManager.getInstance(), "getAll").mockReturnValue([primary, recovery])
        spyOn(Math, "random").mockReturnValue(0)
        spyOn(BroadcastManager, "broadcastOurSyncData").mockResolvedValue(undefined as any)
        // The primary's block fails quorum once; the retry finds it accepted
        verifyBlock.mockResolvedValueOnce({ valid: false, reason: "no quorum" } as any)
        applyResult({ successfulTxs: [honest.hash] })
        insertBlock.mockImplementation((async (inserted: any) => {
            getSharedState.lastBlockNumber = inserted.number
            return {}
        }) as any)
        getSharedState.fastSyncCount = 1
        ;(log.warning as any).mockClear()

        await fastSync([], "test")

        expect(insertBlock).toHaveBeenCalledTimes(1)
        expect((insertBlock.mock.calls[0][0] as any).hash).toBe("block-hash")
        expect(applyTransactions).toHaveBeenCalledTimes(1)
        expect(getSharedState.lastBlockNumber).toBe(HEIGHT)
        const cooled = (log.warning as any).mock.calls.map((c: unknown[]) => String(c[0]))
        expect(cooled.some((line: string) => line.includes("peer recovery"))).toBe(true)
    })
})

describe("a peer that serves data the block does not add up to", () => {
    const coolingDown = (identity: string) =>
        (log.warning as any).mock.calls
            .map((call: unknown[]) => String(call[0]))
            .some((line: string) => line.includes(`cooling down peer ${identity}`))

    /** Block attrs are unsigned; these claim more applied txs than the block has. */
    const withLyingAttrs = (block: any) => ({
        ...block,
        attrs: { gcrAppliedTxCount: 7, gcrAppliedTxsHash: "x", gcrAppliedTxs: [] },
    })

    function peerServing(identity: string, block: any, txs: any[], onTxs = () => {}) {
        const handle = async (request: any) => {
            if (request.params[0].message === "getBlocks") {
                return { result: 200, response: [clone(block)] }
            }
            onTxs()
            return { result: 200, response: clone(txs) }
        }
        return {
            identity,
            connection: { string: `http://${identity}` },
            status: { online: true },
            sync: { block: HEIGHT },
            longCall: jest.fn(handle),
            call: jest.fn(handle),
        } as any
    }

    it("is cooled down when it pushes the block, which is refused", async () => {
        const tx = makeTx(alice)
        ;(log.warning as any).mockClear()

        const synced = await syncBlock(withLyingAttrs(makeBlock([tx])), servingPeer([tx]))

        expect(synced).toBe(false)
        expect(insertBlock).not.toHaveBeenCalled()
        expect(coolingDown("peer-1")).toBe(true)
    })

    it("stores the summary this node derives when a copy comes without one, so it never serves an empty one", async () => {
        for (const attrs of [undefined, null, {}]) {
            const tx = makeTx(alice)
            applyResult({ successfulTxs: [tx.hash] })
            insertBlock.mockClear()

            expect(await syncBlock({ ...makeBlock([tx]), attrs }, servingPeer([tx]))).toBe(true)

            const stored = insertBlock.mock.calls[0][0] as any
            expect(stored.attrs.gcrAppliedTxCount).toBe(1)
            expect(stored.attrs.gcrAppliedTxs).toEqual([tx.hash])
            expect(stored.attrs.gcrAppliedTxsHash).toBe(createHash("sha256").update(JSON.stringify([tx.hash])).digest("hex"))
        }
    })

    it("is not retried in a loop: the block is synced from the next peer", async () => {
        const tx = makeTx(alice)
        const block = makeBlock([tx])
        let badServed = 0
        // Names no other test cools down: cooldowns outlive a test
        const bad = peerServing("attrs-mismatch", withLyingAttrs(block), [tx], () => {
            // Bounds the run should the same peer be asked again and again
            if (++badServed >= 3) getSharedState.fastSyncAborted = true
        })
        const good = peerServing("attrs-honest", block, [tx])
        spyOn(PeerManager.getInstance(), "getAll").mockReturnValue([bad, good])
        spyOn(Math, "random").mockReturnValue(0)
        spyOn(BroadcastManager, "broadcastOurSyncData").mockResolvedValue(undefined as any)
        applyResult({ successfulTxs: [tx.hash] })
        insertBlock.mockImplementation((async (inserted: any) => {
            getSharedState.lastBlockNumber = inserted.number
            return {}
        }) as any)
        getSharedState.fastSyncCount = 1
        ;(log.warning as any).mockClear()

        await fastSync([], "test")

        expect(badServed).toBe(1)
        expect(coolingDown("attrs-mismatch")).toBe(true)
        expect(insertBlock).toHaveBeenCalledTimes(1)
        expect(getSharedState.lastBlockNumber).toBe(HEIGHT)
    })

    it("has blocks past the batch it was asked for dropped before any transaction is fetched", async () => {
        const tx = makeTx(alice)
        const block = makeBlock([tx])
        // Linked to the real block, but one past the batch the node asked for
        const appended = {
            ...block,
            number: HEIGHT + 1,
            hash: "appended",
            content: { ...block.content, previousHash: block.hash, ordered_transactions: ["0xmadeup"] },
        }
        const asked: string[] = []
        const handle = async (request: any) => {
            const call = request.params[0]
            if (call.message === "getBlocks") {
                return { result: 200, response: [clone(block), clone(appended)] }
            }
            asked.push(...(call.data?.hashes ?? []))
            return { result: 200, response: clone([tx]) }
        }
        const peer = {
            identity: "appends-blocks",
            connection: { string: "http://appends-blocks" },
            status: { online: true },
            sync: { block: HEIGHT },
            longCall: jest.fn(handle),
            call: jest.fn(handle),
        } as any
        spyOn(PeerManager.getInstance(), "getAll").mockReturnValue([peer])
        spyOn(Math, "random").mockReturnValue(0)
        spyOn(BroadcastManager, "broadcastOurSyncData").mockResolvedValue(undefined as any)
        applyResult({ successfulTxs: [tx.hash] })
        insertBlock.mockImplementation((async (inserted: any) => {
            getSharedState.lastBlockNumber = inserted.number
            return {}
        }) as any)
        getSharedState.fastSyncCount = 1

        await fastSync([], "test")

        expect(asked).toContain(tx.hash)
        expect(asked).not.toContain("0xmadeup")
        expect(getSharedState.lastBlockNumber).toBe(HEIGHT)
    })
})

describe("the tip check on the first sync after a restart", () => {
    const OUR_TIP = "our-tip"
    const GENESIS = "genesis"

    /** A peer at HEIGHT that serves `atTip` as our last block and `block` to sync. */
    function peerAt(identity: string, atTip: any, block: any, txs: any[]) {
        const handle = async (request: any) => {
            const { message, data } = request.params[0]
            if (message === "getBlockByNumber") {
                const number = Number(data.blockNumber)
                if (number === 0) return { result: 200, response: { number: 0, hash: GENESIS } }
                return { result: 200, response: clone(atTip) }
            }
            if (message === "getBlocks") return { result: 200, response: [clone(block)] }
            return { result: 200, response: clone(txs) }
        }
        return {
            identity,
            connection: { string: `http://${identity}` },
            status: { online: true },
            sync: { block: HEIGHT },
            longCall: jest.fn(handle),
            call: jest.fn(handle),
        } as any
    }

    function startFromTip(peers: any[]) {
        spyOn(PeerManager.getInstance(), "getAll").mockReturnValue(peers)
        spyOn(Chain, "getGenesisBlockHash").mockResolvedValue(GENESIS)
        spyOn(Mempool, "cleanMempool").mockResolvedValue(undefined as any)
        spyOn(Math, "random").mockReturnValue(0)
        spyOn(BroadcastManager, "broadcastOurSyncData").mockResolvedValue(undefined as any)
        insertBlock.mockImplementation((async (inserted: any) => {
            getSharedState.lastBlockNumber = inserted.number
            return {}
        }) as any)
        getSharedState.fastSyncCount = 0
        getSharedState.lastBlockHash = OUR_TIP
    }

    const fastSyncCountAtStart = getSharedState.fastSyncCount
    const lastBlockHashAtStart = getSharedState.lastBlockHash
    afterEach(() => {
        getSharedState.fastSyncCount = fastSyncCountAtStart
        getSharedState.lastBlockHash = lastBlockHashAtStart
    })

    it("does not stop on one peer's uncertified word, and syncs from a peer that agrees", async () => {
        const tx = makeTx(alice)
        const block = makeBlock([tx])
        const inventedTip = peerAt("tip-invented", { number: HEIGHT - 1, hash: "invented" }, block, [tx])
        const honest = peerAt("tip-honest", { number: HEIGHT - 1, hash: OUR_TIP }, block, [tx])
        startFromTip([inventedTip, honest])
        applyResult({ successfulTxs: [tx.hash] })
        ;(log.warning as any).mockClear()

        await fastSync([], "test")

        expect(verifyBlockCertificate).toHaveBeenCalledTimes(1)
        expect((log.warning as any).mock.calls.some((c: unknown[]) => String(c[0]).includes("cooling down peer tip-invented"))).toBe(true)
        expect(insertBlock).toHaveBeenCalledTimes(1)
        expect(getSharedState.lastBlockNumber).toBe(HEIGHT)
    })

    it("does not stop when the only peer disagrees without a certificate", async () => {
        const tx = makeTx(alice)
        const block = makeBlock([tx])
        startFromTip([peerAt("tip-invented", { number: HEIGHT - 1, hash: "invented" }, block, [tx])])
        applyResult({ successfulTxs: [tx.hash] })

        await expect(fastSync([], "test")).resolves.toBeDefined()
    })

    it("does not stop on a certified block from another height, and syncs from a peer that agrees", async () => {
        const tx = makeTx(alice)
        const block = makeBlock([tx])
        verifyBlockCertificate.mockResolvedValue({ valid: true })
        const stale = peerAt("tip-stale", { number: HEIGHT - 2, hash: "older-certified" }, block, [tx])
        const honest = peerAt("tip-honest", { number: HEIGHT - 1, hash: OUR_TIP }, block, [tx])
        startFromTip([stale, honest])
        applyResult({ successfulTxs: [tx.hash] })

        await fastSync([], "test")

        expect(verifyBlockCertificate).not.toHaveBeenCalled()
        expect(insertBlock).toHaveBeenCalledTimes(1)
        expect(getSharedState.lastBlockNumber).toBe(HEIGHT)
    })

    it("does not stop on a block whose height is not a number", async () => {
        const tx = makeTx(alice)
        const block = makeBlock([tx])
        verifyBlockCertificate.mockResolvedValue({ valid: true })
        const malformed = peerAt("tip-malformed", { number: { toString: null }, hash: "other" }, block, [tx])
        const honest = peerAt("tip-honest", { number: HEIGHT - 1, hash: OUR_TIP }, block, [tx])
        startFromTip([malformed, honest])
        applyResult({ successfulTxs: [tx.hash] })

        await fastSync([], "test")

        expect(insertBlock).toHaveBeenCalledTimes(1)
    })

    it("still refuses to sync when a peer serves a certified block that differs from our tip", async () => {
        const tx = makeTx(alice)
        const block = makeBlock([tx])
        verifyBlockCertificate.mockResolvedValue({ valid: true })
        startFromTip([peerAt("tip-certified", { number: HEIGHT - 1, hash: "certified" }, block, [tx])])

        await expect(fastSync([], "test")).rejects.toThrow("integrity check failed")
        expect(insertBlock).not.toHaveBeenCalled()
    })
})

describe("the height fast sync works towards", () => {
    it("leaves out a gossip height above our head that no verified block backs", async () => {
        const claimant = {
            identity: "height-claimant",
            connection: { string: "http://height-claimant" },
            status: { online: true },
            sync: { block: HEIGHT - 1 },
            gossip: { height: HEIGHT + 100_000 },
            longCall: jest.fn(async () => {
                // Bounds the run should the claim be followed
                getSharedState.fastSyncAborted = true
                return { result: 200, response: [] }
            }),
            call: jest.fn(async () => ({ result: 200, response: [] })),
        } as any
        spyOn(PeerManager.getInstance(), "getAll").mockReturnValue([claimant])
        spyOn(BroadcastManager, "broadcastOurSyncData").mockResolvedValue(undefined as any)
        getSharedState.fastSyncCount = 1

        const { ourLatestBlock } = await fastSync([], "test")

        expect(claimant.longCall).not.toHaveBeenCalled()
        expect(ourLatestBlock).toBe(HEIGHT - 1)
    })
})

describe("a served batch", () => {
    it("fetches no transactions when its first block does not verify", async () => {
        const tx = makeTx(alice)
        const peer = {
            identity: "unverified-batch",
            connection: { string: "http://unverified-batch" },
            status: { online: true },
            sync: { block: HEIGHT },
            longCall: jest.fn(async () => {
                // One round shows the outcome
                getSharedState.fastSyncAborted = true
                return { result: 200, response: [clone(makeBlock([tx]))] }
            }),
            call: jest.fn(async () => ({ result: 200, response: [clone(tx)] })),
        } as any
        spyOn(PeerManager.getInstance(), "getAll").mockReturnValue([peer])
        spyOn(Math, "random").mockReturnValue(0)
        spyOn(BroadcastManager, "broadcastOurSyncData").mockResolvedValue(undefined as any)
        verifyBlock.mockResolvedValue({ valid: false, reason: "no quorum" } as any)
        getSharedState.fastSyncCount = 1

        await fastSync([], "test")

        expect(peer.longCall).toHaveBeenCalledTimes(1)
        expect(peer.call).not.toHaveBeenCalled()
        expect(insertBlock).not.toHaveBeenCalled()
    })
})

describe("a batch over the peer reply cap", () => {
    it("asks the same peer for fewer blocks instead of dropping it", async () => {
        const tx = makeTx(alice)
        const block = makeBlock([tx])
        const following = { ...makeBlock([]), number: HEIGHT + 1, hash: "following-hash" }
        const asked: number[] = []
        const peer = {
            identity: "oversized-batch-peer",
            connection: { string: "http://oversized-batch-peer" },
            status: { online: true },
            sync: { block: HEIGHT + 1 },
            // As Peer.longCall: a code outside allowedCodes is retried and
            // ends as 400 "Max retries reached"
            longCall: jest.fn(async (request: any, _auth: boolean, options: any = {}) => {
                const { start, limit } = request.params[0].data
                asked.push(limit)
                if (limit > 1) {
                    return (options.allowedCodes ?? []).includes(413)
                        ? { result: 413, response: "reply too large" }
                        : { result: 400, response: "Max retries reached" }
                }
                // One batch shows the outcome
                if (limit === 1 && start === HEIGHT + 1) getSharedState.fastSyncAborted = true
                return { result: 200, response: [clone(start === HEIGHT ? block : following)] }
            }),
            call: jest.fn(async () => ({ result: 200, response: [clone(tx)] })),
        } as any
        spyOn(PeerManager.getInstance(), "getAll").mockReturnValue([peer])
        spyOn(Math, "random").mockReturnValue(0)
        spyOn(BroadcastManager, "broadcastOurSyncData").mockResolvedValue(undefined as any)
        applyResult({ successfulTxs: [tx.hash] })
        insertBlock.mockImplementation((async (inserted: any) => {
            getSharedState.lastBlockNumber = inserted.number
            return {}
        }) as any)
        getSharedState.fastSyncCount = 1

        await fastSync([], "test")

        expect(asked[0]).toBe(2)
        expect(asked.slice(1).every(limit => limit === 1)).toBe(true)
        expect((insertBlock.mock.calls[0][0] as any).number).toBe(HEIGHT)
        expect(getSharedState.lastBlockNumber).toBeGreaterThanOrEqual(HEIGHT)
    })
})

describe("a batch page the peer's byte cap shortened", () => {
    it("asks the same peer again for as many blocks as the page held, from the first", async () => {
        const tx = makeTx(alice)
        const block = makeBlock([tx])
        const following = { ...makeBlock([]), number: HEIGHT + 1, hash: "following-hash" }
        const asked: number[] = []
        const peer = {
            identity: "shortened-page-peer",
            connection: { string: "http://shortened-page-peer" },
            status: { online: true },
            sync: { block: HEIGHT + 1 },
            longCall: jest.fn(async (request: any) => {
                const { start, limit } = request.params[0].data
                asked.push(limit)
                if (limit === 1 && start === HEIGHT + 1) getSharedState.fastSyncAborted = true
                // Two blocks over the byte cap: the page keeps the newest
                if (limit > 1) return { result: 200, response: [clone(following)] }
                return { result: 200, response: [clone(start === HEIGHT ? block : following)] }
            }),
            call: jest.fn(async () => ({ result: 200, response: [clone(tx)] })),
        } as any
        spyOn(PeerManager.getInstance(), "getAll").mockReturnValue([peer])
        spyOn(Math, "random").mockReturnValue(0)
        spyOn(BroadcastManager, "broadcastOurSyncData").mockResolvedValue(undefined as any)
        applyResult({ successfulTxs: [tx.hash] })
        insertBlock.mockImplementation((async (inserted: any) => {
            getSharedState.lastBlockNumber = inserted.number
            return {}
        }) as any)
        getSharedState.fastSyncCount = 1

        await fastSync([], "test")

        expect(asked.slice(0, 2)).toEqual([2, 1])
        expect((insertBlock.mock.calls[0][0] as any).number).toBe(HEIGHT)
        expect(getSharedState.lastBlockNumber).toBeGreaterThanOrEqual(HEIGHT)
    })
})

describe("a fast sync that timed out", () => {
    it("keeps its abort while it holds the lock, when the next fast sync starts", async () => {
        const level = {
            identity: "level-peer",
            connection: { string: "http://level-peer" },
            status: { online: true },
            sync: { block: HEIGHT - 1 },
            longCall: jest.fn(),
            call: jest.fn(),
        } as any
        spyOn(PeerManager.getInstance(), "getAll").mockReturnValue([level])
        spyOn(BroadcastManager, "broadcastOurSyncData").mockResolvedValue(undefined as any)
        getSharedState.fastSyncCount = 1

        // The timed-out run still holds the lock and has not seen its abort yet
        const release = await syncLock.acquire()
        let next: Promise<unknown> = Promise.resolve()
        try {
            getSharedState.fastSyncAborted = true
            next = fastSync([], "test")
            expect(getSharedState.fastSyncAborted).toBe(true)
        } finally {
            release()
        }
        await next
        expect(getSharedState.fastSyncAborted).toBe(false)
        expect(level.longCall).not.toHaveBeenCalled()
    })

    it("stops before applying a batch received after abort", async () => {
        const tx = makeTx(alice)
        const block = makeBlock([tx])
        const following = { ...makeBlock([]), number: HEIGHT + 1, hash: "following-hash" }
        const peer = {
            identity: "aborted-run-peer",
            connection: { string: "http://aborted-run-peer" },
            status: { online: true },
            sync: { block: HEIGHT + 1 },
            longCall: jest.fn(async (request: any) => {
                // The race returns while the first batch is fetched
                getSharedState.fastSyncAborted = true
                const { start } = request.params[0].data
                return { result: 200, response: [clone(start === HEIGHT ? block : following)] }
            }),
            call: jest.fn(async () => ({ result: 200, response: [clone(tx)] })),
        } as any
        spyOn(PeerManager.getInstance(), "getAll").mockReturnValue([peer])
        spyOn(Math, "random").mockReturnValue(0)
        spyOn(BroadcastManager, "broadcastOurSyncData").mockResolvedValue(undefined as any)
        applyResult({ successfulTxs: [tx.hash] })
        insertBlock.mockImplementation((async (inserted: any) => {
            getSharedState.lastBlockNumber = inserted.number
            return {}
        }) as any)
        getSharedState.fastSyncCount = 1
        const batchSizeAtStart = getSharedState.batchSyncBlockSize
        getSharedState.batchSyncBlockSize = 1
        try {
            await fastSync([], "test")
        } finally {
            getSharedState.batchSyncBlockSize = batchSizeAtStart
        }

        expect(peer.longCall).toHaveBeenCalledTimes(1)
        expect(insertBlock).not.toHaveBeenCalled()
        expect(getSharedState.lastBlockNumber).toBe(HEIGHT - 1)
    })
})

const { CATCH_UP_IDLE_MS, clearDiscreditedHeights, credibleHeight, markCatchUp } = await import(
    "src/libs/consensus/v2/routines/networkAheadVeto"
)

describe("fast sync from a peer whose catch-up is live", () => {
    const HEAD = 36

    afterEach(() => {
        clearDiscreditedHeights()
    })

    /** A peer at HEAD claiming `claim`, recording each getBlocks it is asked. */
    const catchUpPeer = (claim: number, serve: (start: number) => any) => {
        const peer = {
            identity: "catch-up-peer",
            connection: { string: "http://catch-up-peer" },
            status: { online: true },
            sync: { block: HEAD },
            gossip: { height: claim },
            asked: [] as { start: number; limit: number }[],
            longCall: jest.fn(async (request: any) => {
                const { start, limit } = request.params[0].data
                peer.asked.push({ start, limit })
                return serve(start)
            }),
            call: jest.fn(async () => ({ result: 200, response: [] })),
        } as any
        spyOn(PeerManager.getInstance(), "getAll").mockReturnValue([peer])
        spyOn(BroadcastManager, "broadcastOurSyncData").mockResolvedValue(undefined as any)
        getSharedState.fastSyncCount = 1
        getSharedState.lastBlockNumber = HEAD
        markCatchUp(peer, claim)
        return peer
    }

    it("asks a validator at 36 behind a claim of 1,000,036 for a full batch, not one block", async () => {
        const peer = catchUpPeer(1_000_036, () => ({ result: 404, response: "error" }))
        expect(credibleHeight(peer)).toBe(HEAD + getSharedState.batchSyncBlockSize)

        await fastSync([], "test")

        expect(getSharedState.batchSyncBlockSize).toBe(100)
        expect(peer.asked[0]).toEqual({ start: HEAD + 100, limit: 100 })
    })

    it("asks for the gap to the claim when it is smaller than a batch", async () => {
        const peer = catchUpPeer(HEAD + 5, () => ({ result: 404, response: "error" }))

        await fastSync([], "test")

        expect(peer.asked[0]).toEqual({ start: HEAD + 5, limit: 5 })
    })

    it("ends the catch-up when the peer has no block in the batch it claims", async () => {
        const peer = catchUpPeer(1_000_036, () => ({ result: 404, response: "error" }))

        await fastSync([], "test")

        expect(peer.asked).toHaveLength(1)
        expect(credibleHeight(peer)).toBe(HEAD)
    })

    it("ends the catch-up when the peer, holding less than it claims, serves blocks we hold", async () => {
        // getBlocks walks down from the batch's top, so a peer below it
        // answers with its own highest blocks
        const held = { ...makeBlock([]), number: HEAD, hash: "held-hash" }
        spyOn(Chain, "getBlockByNumber").mockImplementation((async (n: number) =>
            n === HEAD ? clone(held) : null) as any)
        const peer = catchUpPeer(1_000_036, () => ({ result: 200, response: [clone(held)] }))

        await fastSync([], "test")

        expect(peer.asked[0]).toEqual({ start: HEAD + 100, limit: 100 })
        expect(insertBlock).not.toHaveBeenCalled()
        expect(credibleHeight(peer)).toBe(HEAD)
    })

    it("keeps the catch-up live through a batch that takes longer than CATCH_UP_IDLE_MS, as each block applies", async () => {
        const head = HEIGHT - 1
        const claim = head + 10
        const batch = [0, 1, 2].map(i => {
            const base = makeBlock([])
            return {
                ...base,
                number: HEIGHT + i,
                hash: `batch-hash-${i}`,
                // A served batch is one linked run of blocks
                content: { ...base.content, previousHash: i === 0 ? "parent-hash" : `batch-hash-${i - 1}` },
            }
        })
        const peer = {
            identity: "slow-batch-peer",
            connection: { string: "http://slow-batch-peer" },
            status: { online: true },
            sync: { block: head },
            gossip: { height: claim },
            asked: [] as { start: number; limit: number }[],
            longCall: jest.fn(async (request: any) => {
                const { start, limit } = request.params[0].data
                peer.asked.push({ start, limit })
                spyOn(PeerManager.getInstance(), "getAll").mockImplementation(() => {
                    getSharedState.fastSyncAborted = true
                    return []
                })
                return { result: 200, response: clone(batch) }
            }),
            call: jest.fn(async () => ({ result: 200, response: [] })),
        } as any
        spyOn(PeerManager.getInstance(), "getAll").mockReturnValue([peer])
        spyOn(Math, "random").mockReturnValue(0)
        spyOn(BroadcastManager, "broadcastOurSyncData").mockResolvedValue(undefined as any)
        applyResult({})
        const t0 = Date.now()
        let now = t0
        // Each block applies 20 s after the one before it, 60 s in all
        const liveAtApply: boolean[] = []
        insertBlock.mockImplementation((async (inserted: any) => {
            now += 20_000
            setSystemTime(new Date(now))
            liveAtApply.push(credibleHeight(peer) > getSharedState.lastBlockNumber)
            getSharedState.lastBlockNumber = inserted.number
            return {}
        }) as any)
        getSharedState.fastSyncCount = 1
        const batchSizeAtStart = getSharedState.batchSyncBlockSize
        getSharedState.batchSyncBlockSize = 3
        try {
            setSystemTime(new Date(t0))
            markCatchUp(peer, claim, t0)
            expect(credibleHeight(peer)).toBe(head + 3)

            await fastSync([], "test")

            expect(peer.asked).toEqual([{ start: head + 3, limit: 3 }])
            expect(insertBlock).toHaveBeenCalledTimes(3)
            expect(getSharedState.lastBlockNumber).toBe(head + 3)
            expect(now - t0).toBeGreaterThan(CATCH_UP_IDLE_MS)
            // Live as each block applied and after the batch: one more batch
            // above our head, up to the claim
            expect(liveAtApply).toEqual([true, true, true])
            expect(credibleHeight(peer)).toBe(head + 6)
            // It still lapses CATCH_UP_IDLE_MS after the last block applied
            expect(credibleHeight(peer, now + CATCH_UP_IDLE_MS)).toBe(head + 3)
        } finally {
            getSharedState.batchSyncBlockSize = batchSizeAtStart
            setSystemTime()
        }
    })
})

describe("a sync source that serves one transaction per reply", () => {
    const hashes = Array.from({ length: 40 }, (_, i) => `0x${i.toString(16).padStart(64, "0")}`)
    const blocks = [{ ...makeBlock([]), content: { ...makeBlock([]).content, ordered_transactions: hashes } }]

    function trickling(clock: { now: number }) {
        let replies = 0
        const peer = {
            identity: "trickle-peer",
            call: jest.fn(async (request: any) => {
                replies++
                clock.now += 3_000
                const [first] = request.params[0].data.hashes
                return { result: 200, response: [{ hash: first }] }
            }),
        } as any
        return { peer, replies: () => replies }
    }

    it("retries a busy batch and retains every hash", async () => {
        const peer = {
            identity: "busy-peer",
            call: jest.fn(async (request: any) => {
                const batch = request.params[0].data.hashes
                if (peer.call.mock.calls.length === 1) {
                    return { result: 429, response: "busy", extra: { code: "NODE_CALL_BUSY", retryAfterMs: 1 } }
                }
                return { result: 200, response: batch.map((hash: string) => ({ hash })) }
            }),
        } as any
        const txs = await askTxsForBlocksBatch(blocks as any, peer)
        expect(Object.keys(txs)).toHaveLength(hashes.length)
        expect(peer.call).toHaveBeenCalledTimes(2)
        expect(peer.call.mock.calls[0][1]).toBe(false)
    })

    it("retries an old peer's lost unsigned batch", async () => {
        const peer = {
            identity: "old-peer",
            call: jest.fn(async (request: any) => {
                if (peer.call.mock.calls.length === 1) {
                    return { result: 503, extra: { code: "ECONNRESET", transport: "omni" } }
                }
                return { result: 200, response: request.params[0].data.hashes.map((hash: string) => ({ hash })) }
            }),
        } as any
        const txs = await askTxsForBlocksBatch(blocks as any, peer)
        expect(Object.keys(txs)).toHaveLength(hashes.length)
        expect(peer.call).toHaveBeenCalledTimes(2)
    })

    it("is no longer asked once the fast sync it serves was aborted", async () => {
        const clock = { now: 1_000_000 }
        const now = spyOn(Date, "now").mockImplementation(() => clock.now)
        const { peer, replies } = trickling(clock)
        getSharedState.fastSyncAborted = true
        try {
            const txs = await askTxsForBlocksBatch(blocks as any, peer)
            expect(replies()).toBe(0)
            expect(Object.keys(txs).length).toBe(0)
        } finally {
            getSharedState.fastSyncAborted = false
            now.mockRestore()
        }
    })

    it("stops a source that serves more bytes for a block than its transactions can take", async () => {
        const named = ["a1", "a2", "a3"].map(p => p.repeat(32))
        const pad = "x".repeat(7 * 1024 * 1024)
        const peer = {
            identity: "padding-peer",
            call: jest.fn(async (request: any) => ({
                result: 200,
                response: request.params[0].data.hashes.map((hash: string) => ({ hash, pad })),
            })),
        } as any
        const txs = await askTxsForBlocksBatch([{ content: { ordered_transactions: named } }] as any, peer)
        // 16 MiB for one block: the third 7 MiB object is past it
        expect(Object.keys(txs)).toHaveLength(2)
    })

    it("is no longer asked once the batch's fetch budget is spent", async () => {
        const clock = { now: 1_000_000 }
        const now = spyOn(Date, "now").mockImplementation(() => clock.now)
        const { peer, replies } = trickling(clock)
        try {
            await askTxsForBlocksBatch(blocks as any, peer)
        } finally {
            now.mockRestore()
        }
        // a minute plus 2 ms a hash, at 3 s a reply: 21 replies, not 40
        expect(replies()).toBe(21)
    })
})
