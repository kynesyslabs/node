/**
 * Under `nftValidatorGating` a member forging the list the secretary
 * released takes a staking transaction only on its own verdict: one it has
 * not admitted itself, and that is not of the block its commit lock binds,
 * is judged fresh, as a merge judges it, before the member forges the list.
 */

import { afterEach, beforeEach, describe, expect, it, jest, mock } from "bun:test"

const quietLog = {
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    warning: jest.fn(),
    error: jest.fn(),
    only: jest.fn(),
    custom: jest.fn(),
}
const GATING_ON = { nftValidatorGating: { activationHeight: 0 } }
const sharedState: Record<string, any> = {
    lastBlockNumber: 100,
    referenceBlockRoom: 1,
    publicKeyHex: "self",
    batchSyncTxSize: 1000,
    forkConfig: GATING_ON,
}
// The same module under both of its import paths.
const mockBoth = (path: string, factory: () => unknown) => {
    mock.module(`src/${path}`, factory)
    mock.module(`@/${path}`, factory)
}
mockBoth("utilities/logger", () => ({ __esModule: true, default: quietLog }))
mockBoth("utilities/sharedState", () => ({
    __esModule: true,
    default: sharedState,
    getSharedState: sharedState,
}))
mockBoth("features/metrics/MetricsService", () => ({
    getMetricsService: () => ({
        createCounter: () => undefined,
        incrementCounter: () => undefined,
    }),
}))
mockBoth("model/datasource", () => ({
    __esModule: true,
    default: { getInstance: jest.fn() },
}))
mockBoth("libs/consensus/v2/types/secretaryManager", () => ({
    __esModule: true,
    default: class {
        static lastBlockRef = 100
    },
}))

let accountNonces: Record<string, number> = {}
mockBoth("libs/blockchain/gcr/gcr", () => ({
    __esModule: true,
    default: {
        getAccountNonces: jest.fn(async () => ({ ...accountNonces })),
    },
}))
mockBoth("libs/blockchain/chain", () => ({
    __esModule: true,
    default: {
        getLastBlockNumber: async () => 100,
        getExistingTransactionHashes: async () => new Set<string>(),
    },
}))

type Verdict = { success: boolean; message: string; unreachable?: boolean }
const verdicts = new Map<string, Verdict>()
const handleStakingTx = jest.fn(async (t: { hash: string }, _options?: unknown) =>
    verdicts.get(t.hash) ?? { success: false, message: "no verdict" },
)
mockBoth("libs/network/routines/transactions/handleStakingTx", () => ({
    handleStakingTx,
}))

const { default: Mempool } = await import("src/libs/blockchain/mempool")
const {
    recordSeatVerdict,
    resetSeatAdmissionForTesting,
    seatAdmittedHere,
    SEAT_JUDGE_TIMEOUT_MS,
    SEAT_TXS_JUDGED_PER_BATCH,
} = await import("src/features/staking/seatAdmission")
const mempoolLimits = await import("src/libs/blockchain/mempoolLimits")
const { TLSN_PRESENTATION_CHECKS_PER_BLOCK } = await import("src/utilities/constants")
const { rebuildReleasedSet, takeReleasedSet } = await import("./releasedTxSet")
const { resetRoundTxs } = await import("./roundTxs")

// This node's pool, read and written through the two calls a member makes
// while it rebuilds the list. Served copies are pooled with `rebuild`, which
// passes the staking policy by, as the pool's own receive does.
const pool = new Map<string, any>()
const receiveOptions: unknown[] = []
const mempool = Mempool as any
const real = {
    getTransactionsByHashes: mempool.getTransactionsByHashes,
    receive: mempool.receive,
    lockedHashes: mempool.lockedHashes,
}
let locked = new Set<string>()

const HEIGHT = 101
const account = (i: number) => "0x" + i.toString(16).padStart(64, "0")

function tx(from: number, nonce: number, type = "native") {
    return {
        hash: `0x${from.toString(16).padStart(4, "0")}${nonce.toString(16).padStart(4, "0")}`,
        status: "pending",
        reference_block: 100,
        blockNumber: 100,
        content: {
            reference_block: 100,
            type,
            from: account(from),
            from_ed25519_address: account(from),
            nonce,
            gcr_edits: [{ type: "nonce", account: account(from) }],
        },
    } as any
}

function member(identity: string, serves: any[]) {
    return {
        identity,
        connection: { string: `http://${identity}` },
        call: jest.fn(async (request: any) => {
            const asked: string[] = request.params[0].data.hashes
            const found = serves.filter(t => asked.includes(t.hash))
            return found.length > 0
                ? { result: 200, response: found, require_reply: false, extra: "" }
                : { result: 404, response: [], require_reply: false, extra: "" }
        }),
    } as any
}

const pay = tx(1, 1)
const stake = tx(9, 1, "validatorStake")
const challenge = tx(8, 1, "validatorChallenge")
const hashesOf = (set: { txs: { txs: { hash: string }[] } | null }) => set.txs?.txs.map(t => t.hash)
const judgedHashes = () => handleStakingTx.mock.calls.map(c => (c[0] as { hash: string }).hash)

beforeEach(() => {
    pool.clear()
    receiveOptions.length = 0
    verdicts.clear()
    locked = new Set()
    resetRoundTxs()
    resetSeatAdmissionForTesting()
    handleStakingTx.mockClear()
    sharedState.forkConfig = GATING_ON
    sharedState.lastBlockNumber = HEIGHT - 1
    accountNonces = { [account(1)]: 0, [account(8)]: 0, [account(9)]: 0 }
    mempool.getTransactionsByHashes = async (hashes: string[]) =>
        hashes.filter(h => pool.has(h)).map(h => structuredClone(pool.get(h)))
    mempool.receive = async (txs: any[], _returnDiff?: boolean, options?: unknown) => {
        receiveOptions.push(options)
        for (const t of txs) pool.set(t.hash, structuredClone(t))
        return { success: true, mempool: [] }
    }
    mempool.lockedHashes = () => new Set(locked)
})

afterEach(() => {
    mempool.getTransactionsByHashes = real.getTransactionsByHashes
    mempool.receive = real.receive
    mempool.lockedHashes = real.lockedHashes
    mempoolLimits.__resetMempoolLimits()
    jest.useRealTimers()
})

describe("a released list naming a staking transaction", () => {
    it("is refused when the served stake fails this member's fresh judgement", async () => {
        verdicts.set(stake.hash, { success: false, message: "NFT proof could not be verified" })
        const taken = await rebuildReleasedSet(HEIGHT, [pay.hash, stake.hash], [
            member("secretary", [pay, stake]),
        ])
        expect(taken.txs).toBeNull()
        expect(taken.untaken).toEqual([stake.hash])
        expect(judgedHashes()).toEqual([stake.hash])
        expect(handleStakingTx.mock.calls[0][1]).toEqual({ fresh: true, lane: "list" })
        expect(receiveOptions).toEqual([{ rebuild: true, listChecks: { started: 0 }, tlsnListChecks: { remaining: TLSN_PRESENTATION_CHECKS_PER_BLOCK } }])
        expect(seatAdmittedHere(stake.hash)).toBe(false)
    })

    it("is refused when no Solana endpoint answers for the stake", async () => {
        verdicts.set(stake.hash, {
            success: false,
            unreachable: true,
            message: "no Solana endpoint answered",
        })
        const taken = await rebuildReleasedSet(HEIGHT, [stake.hash], [
            member("secretary", [stake]),
        ])
        expect(taken.txs).toBeNull()
        expect(taken.untaken).toEqual([stake.hash])
        expect(seatAdmittedHere(stake.hash)).toBe(false)
    })

    it("is refused when a stake's verdict is not back within SEAT_JUDGE_TIMEOUT_MS", async () => {
        // Fake timers: the list is refused without waiting the 6 s.
        jest.useFakeTimers()
        handleStakingTx.mockImplementationOnce(() => new Promise<Verdict>(() => {}))
        const pending = rebuildReleasedSet(HEIGHT, [stake.hash], [
            member("secretary", [stake]),
        ])
        // The judgement's timer is set before the verdict is asked for
        // (mempool.ts:1386-1397).
        for (let i = 0; i < 1000 && handleStakingTx.mock.calls.length === 0; i++) {
            await Promise.resolve()
        }
        expect(judgedHashes()).toEqual([stake.hash])
        // Declared by bun 1.4's runtime, not by the installed bun-types.
        const timers = jest as unknown as { advanceTimersByTime(ms: number): void }
        timers.advanceTimersByTime(SEAT_JUDGE_TIMEOUT_MS)
        const taken = await pending
        expect(taken.txs).toBeNull()
        expect(taken.untaken).toEqual([stake.hash])
        expect(seatAdmittedHere(stake.hash)).toBe(false)
    })

    it("is refused when it names more unadmitted stakes than SEAT_TXS_JUDGED_PER_BATCH", async () => {
        // judgeSeatTransactions judges the SEAT_TXS_JUDGED_PER_BATCH lowest
        // hashes (mempool.ts:1376-1380) and releasedSeatRefusals refuses the
        // rest (mempool.ts:1353-1354). The tx with the highest hash is listed
        // first, so the batch is taken by hash, not by position on the list.
        const stakes = Array.from({ length: SEAT_TXS_JUDGED_PER_BATCH + 1 }, (_, i) =>
            tx(0x20 + i, 1, "validatorStake"),
        )
        stakes[0].hash = "0xffff0001"
        const [beyond, ...within] = stakes
        for (const t of stakes) {
            accountNonces[t.content.from] = 0
            verdicts.set(t.hash, { success: true, message: "ok" })
        }
        const taken = await rebuildReleasedSet(
            HEIGHT,
            stakes.map(t => t.hash),
            [member("secretary", stakes)],
        )
        expect(taken.txs).toBeNull()
        expect(taken.untaken).toEqual([beyond.hash])
        expect(judgedHashes().sort()).toEqual(within.map(t => t.hash).sort())
        expect(seatAdmittedHere(beyond.hash)).toBe(false)
        for (const t of within) expect(seatAdmittedHere(t.hash)).toBe(true)
    })

    it("is taken once the fresh judgement passes, and the stake is then admitted here", async () => {
        verdicts.set(stake.hash, { success: true, message: "ok" })
        const taken = await rebuildReleasedSet(HEIGHT, [pay.hash, stake.hash], [
            member("secretary", [pay, stake]),
        ])
        expect(hashesOf(taken)).toEqual([pay.hash, stake.hash])
        expect(taken.untaken).toEqual([])
        expect(judgedHashes()).toEqual([stake.hash])
        expect(seatAdmittedHere(stake.hash)).toBe(true)
    })

    it("judges a stake already pooled here that this member never admitted", async () => {
        // A row an earlier attempt fetched, or one kept across a restart.
        pool.set(stake.hash, structuredClone(stake))
        verdicts.set(stake.hash, { success: false, message: "NFT proof could not be verified" })
        const taken = await rebuildReleasedSet(HEIGHT, [stake.hash], [])
        expect(taken.txs).toBeNull()
        expect(taken.untaken).toEqual([stake.hash])
        expect(judgedHashes()).toEqual([stake.hash])
    })

    it("does not judge again a stake this member admitted itself", async () => {
        pool.set(stake.hash, structuredClone(stake))
        recordSeatVerdict(stake.hash, { success: true })
        const taken = await rebuildReleasedSet(HEIGHT, [stake.hash], [])
        expect(hashesOf(taken)).toEqual([stake.hash])
        expect(handleStakingTx).not.toHaveBeenCalled()
    })

    it("leaves the txs of the block its commit lock binds unjudged", async () => {
        locked = new Set([stake.hash])
        verdicts.set(stake.hash, { success: false, message: "NFT proof could not be verified" })
        const taken = await rebuildReleasedSet(HEIGHT, [stake.hash], [
            member("secretary", [stake]),
        ])
        expect(hashesOf(taken)).toEqual([stake.hash])
        expect(handleStakingTx).not.toHaveBeenCalled()
    })

    it("judges a validatorChallenge the same way", async () => {
        verdicts.set(challenge.hash, { success: false, message: "challenge evidence could not be verified" })
        const refused = await rebuildReleasedSet(HEIGHT, [challenge.hash], [
            member("secretary", [challenge]),
        ])
        expect(refused.txs).toBeNull()
        expect(refused.untaken).toEqual([challenge.hash])
        expect(judgedHashes()).toEqual([challenge.hash])

        resetRoundTxs()
        verdicts.set(challenge.hash, { success: true, message: "ok" })
        const taken = await rebuildReleasedSet(HEIGHT, [challenge.hash], [
            member("secretary", [challenge]),
        ])
        expect(hashesOf(taken)).toEqual([challenge.hash])
    })

    it("reads no verdict before nftValidatorGating", async () => {
        sharedState.forkConfig = {}
        verdicts.set(stake.hash, { success: false, message: "NFT proof could not be verified" })
        const taken = await rebuildReleasedSet(HEIGHT, [stake.hash], [
            member("secretary", [stake]),
        ])
        expect(hashesOf(taken)).toEqual([stake.hash])
        expect(handleStakingTx).not.toHaveBeenCalled()
    })
})

// nftValidatorGating activated at A binds from the block applied on tip A,
// block A + 1 (src/forks/forkConfig.ts:379-380, nftGatingActive), as the
// stake's apply reads it (GCRValidatorStakeRoutines.ts:93-94,109). The node
// forging block HEIGHT stands on tip HEIGHT - 1 (set in beforeEach).
describe("the staking txs of a released list at the nftValidatorGating boundary", () => {
    const gatingFrom = (activationHeight: number) => {
        sharedState.forkConfig = { nftValidatorGating: { activationHeight } }
    }
    const viaRebuild = () =>
        rebuildReleasedSet(HEIGHT, [pay.hash, stake.hash], [member("secretary", [pay, stake])])
    // The secretary's list is the one this member judged from its own pool.
    const viaOwnList = () => {
        const own = {
            txs: [structuredClone(pay), structuredClone(stake)],
            failedTxs: [],
            nonce: {},
        } as any
        const listed = [pay.hash, stake.hash]
        const taken = takeReleasedSet(
            HEIGHT,
            own,
            { ownTxSet: null, resolveTxSet: () => listed, checkIfWeAreSecretary: () => false },
            async () => undefined,
            () => [],
        )
        return { own, taken }
    }

    it("refuses a stake whose verdict fails on the first gated block, on both paths", async () => {
        gatingFrom(HEIGHT - 1)
        verdicts.set(stake.hash, { success: false, message: "NFT proof could not be verified" })

        const rebuilt = await viaRebuild()
        expect(rebuilt.txs).toBeNull()
        expect(rebuilt.untaken).toEqual([stake.hash])

        resetRoundTxs()
        handleStakingTx.mockClear()
        const ownList = await viaOwnList().taken
        expect(ownList.txs).toBeNull()
        expect(ownList.untaken).toEqual([stake.hash])
        expect(judgedHashes()).toEqual([stake.hash])
        expect(seatAdmittedHere(stake.hash)).toBe(false)
    })

    it("takes a stake whose verdict passes on the first gated block, on both paths", async () => {
        gatingFrom(HEIGHT - 1)
        verdicts.set(stake.hash, { success: true, message: "ok" })
        const { own, taken } = viaOwnList()
        const ownList = await taken
        expect(ownList.txs).toBe(own)
        expect(ownList.untaken).toEqual([])
        expect(judgedHashes()).toEqual([stake.hash])
        expect(seatAdmittedHere(stake.hash)).toBe(true)

        // Admitted now, so the rebuilt list takes it without a new read.
        resetRoundTxs()
        handleStakingTx.mockClear()
        const rebuilt = await viaRebuild()
        expect(hashesOf(rebuilt)).toEqual([pay.hash, stake.hash])
        expect(handleStakingTx).not.toHaveBeenCalled()

        resetRoundTxs()
        resetSeatAdmissionForTesting()
        const fresh = await viaRebuild()
        expect(hashesOf(fresh)).toEqual([pay.hash, stake.hash])
        expect(judgedHashes()).toEqual([stake.hash])
    })

    it("judges the list by its own block, not by this node's tip", async () => {
        verdicts.set(stake.hash, { success: false, message: "NFT proof could not be verified" })
        // Block HEIGHT is gated; this node's tip is behind HEIGHT - 1.
        gatingFrom(HEIGHT - 1)
        sharedState.lastBlockNumber = HEIGHT - 3
        const behind = await Mempool.releasedSeatRefusals([structuredClone(stake)], HEIGHT)
        expect([...behind.keys()]).toEqual([stake.hash])
        expect(judgedHashes()).toEqual([stake.hash])

        // Block HEIGHT is not gated; this node's tip is already HEIGHT.
        handleStakingTx.mockClear()
        gatingFrom(HEIGHT)
        sharedState.lastBlockNumber = HEIGHT
        const ahead = await Mempool.releasedSeatRefusals([structuredClone(stake)], HEIGHT)
        expect(ahead.size).toBe(0)
        expect(handleStakingTx).not.toHaveBeenCalled()
    })

    it("reads no verdict for the block applied on the activation tip itself", async () => {
        // Activated at HEIGHT: block HEIGHT is applied on tip HEIGHT - 1,
        // still under the rules before the fork.
        gatingFrom(HEIGHT)
        verdicts.set(stake.hash, { success: false, message: "NFT proof could not be verified" })
        expect(hashesOf(await viaRebuild())).toEqual([pay.hash, stake.hash])
        resetRoundTxs()
        const { own, taken } = viaOwnList()
        expect((await taken).txs).toBe(own)
        expect(handleStakingTx).not.toHaveBeenCalled()
    })

    it("leaves both paths as they were with nftValidatorGating off", async () => {
        sharedState.forkConfig = {}
        verdicts.set(stake.hash, { success: false, message: "NFT proof could not be verified" })
        expect(hashesOf(await viaRebuild())).toEqual([pay.hash, stake.hash])
        resetRoundTxs()
        const { own, taken } = viaOwnList()
        expect((await taken).txs).toBe(own)
        expect(handleStakingTx).not.toHaveBeenCalled()
    })
})
