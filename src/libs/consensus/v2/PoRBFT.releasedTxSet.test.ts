/**
 * The round's forging steps as consensusRoutine runs them, up to the
 * candidate. Before `releasedTxSet` a member forges what its own pool gave
 * and reports the phases it always did. Under the fork it also reports
 * phase 4 and forges the list the secretary released with it.
 */

import { afterAll, afterEach, beforeEach, describe, expect, it, mock, spyOn } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

const HEAD = 7
const HEIGHT = HEAD + 1
const NOW = 1_700_000_000
const SECRETARY = "0x" + "c3".repeat(32)
const PEERLIST = [SECRETARY, "0x" + "a1".repeat(32), "0x" + "b2".repeat(32), "0x" + "d4".repeat(32)]

/** The candidate as it stood when the round reached the vote. */
let candidate: any = null
const reachedVote = new Error("the round reached the vote")

const realSync = await import("@/libs/blockchain/routines/Sync")
const realCommitted = await import("./routines/committedBlock")
mock.module("@/libs/blockchain/routines/Sync", () => ({
    ...realSync,
    fastSync: async () => ({ latestChainBlock: HEAD, ourLatestBlock: HEAD }),
    waitForPeerStatus: async () => true,
    unreconciledGcrBlockNumber: () => null,
    assertNoUnreconciledGcrState: async () => undefined,
}))
mock.module("./routines/committedBlock", () => ({
    ...realCommitted,
    adoptBeforeRetry: async () => false,
    recordFailedRound: () => undefined,
    probeCommitteeForHeight: () => undefined,
}))
mock.module("./routines/getCommonValidatorSeed", () => ({
    __esModule: true,
    default: async () => ({ commonValidatorSeed: "seed", lastBlockNumber: HEAD }),
}))
mock.module("./routines/mergeMempools", () => ({ mergeMempools: async () => undefined }))
/** What each round kept as failed, to leave its pool with the block. */
const failedOfRounds: string[][] = []
// A copy: the module's own bindings are the ones replaced below
const realReleasedTxSet = { ...(await import("./routines/releasedTxSet")) }
mock.module("./routines/releasedTxSet", () => ({
    ...realReleasedTxSet,
    failedOfRound: (...args: Parameters<typeof realReleasedTxSet.failedOfRound>) => {
        const failed = realReleasedTxSet.failedOfRound(...args)
        failedOfRounds.push(failed.map(f => f.txhash))
        return failed
    },
}))
/** The block our commit lock binds at this height, as a retry finds it; null for no lock. */
let lockedBlock: { hash: string; round: number; txs: any[] } | null = null
const realCandidate = await import("./commitLock/candidate")
mock.module("./commitLock/candidate", () => ({
    ...realCandidate,
    gatherRetryCandidates: async () => ({
        locked: lockedBlock,
        bound: null,
        committed: [],
        options: lockedBlock
            ? [
                  {
                      origin: "lock",
                      hash: lockedBlock.hash,
                      round: lockedBlock.round,
                      sources: [],
                      variants: [{ timestamp: lockedBlock.round, peerlist: PEERLIST }],
                  },
              ]
            : [],
    }),
    rebuildTransactions: async () => ({
        txs: (lockedBlock?.txs ?? []).map(t => structuredClone(t)),
        failedTxs: [],
        nonce: { nonceAccounts: new Set<string>(), startFilterNonces: {}, projectedEndNonces: {} },
        held: [],
    }),
}))
mock.module("src/libs/utils/calibrateTime", () => ({ getNetworkTimestamp: () => NOW }))
// What createBlock needs to forge and sign a candidate without a database.
for (const prefix of ["src", "@"]) {
    mock.module(`${prefix}/libs/blockchain/gcr/gcr_routines/hashGCR`, () => ({
        __esModule: true,
        default: async () => ({}),
    }))
    mock.module(`${prefix}/libs/blockchain/finality/commitments`, () => ({
        FinalityCommitmentError: class extends Error {},
        buildCommitments: async () => null,
    }))
}
// The round ends where the vote would start: the candidate is read there.
mock.module("./routines/networkAheadVeto", () => ({
    isNetworkAhead: async () => {
        candidate = getSharedState.candidateBlock
        throw reachedVote
    },
}))

const { getSharedState } = await import("src/utilities/sharedState")
const { cloneDefaultForkConfig } = await import("@/forks/forkConfig")
/* eslint-disable @typescript-eslint/naming-convention -- classes, read once the module mocks are in place */
const { default: Mempool } = await import("src/libs/blockchain/mempool")
const { default: Chain } = await import("src/libs/blockchain/chain")
const { default: GCR } = await import("@/libs/blockchain/gcr/gcr")
const { default: TxValidatorPool } = await import("src/libs/blockchain/validation/txValidatorPool")
const { default: SecretaryManager } = await import("./types/secretaryManager")
/* eslint-enable @typescript-eslint/naming-convention */
const { emptyValidationPhase } = await import("./types/validationStatusTypes")
const { heldRoundTxs, noteUntakenTxs, resetRoundTxs, roundTxHashes } = await import("./routines/roundTxs")
const { consensusRoutine } = await import("./PoRBFT")

const account = (i: number) => "0x" + i.toString(16).padStart(64, "0")

function tx(from: number, nonce: number) {
    return {
        hash: `0x${from.toString(16).padStart(4, "0")}${nonce.toString(16).padStart(4, "0")}`,
        status: "pending",
        reference_block: HEAD,
        blockNumber: HEAD,
        content: {
            reference_block: HEAD,
            type: "native",
            from: account(from),
            from_ed25519_address: account(from),
            nonce,
            gcr_edits: [{ type: "nonce", account: account(from) }],
        },
    } as any
}

const a1 = tx(1, 1)
const a2 = tx(1, 2)
const b1 = tx(2, 1)
// Waits on a nonce its sender has not sent: no block takes it yet
const c2 = tx(3, 2)

let pool: Map<string, any>
/** The phases this member reported to the secretary, in order. */
let reported: number[]
/** What the secretary's phase 4 release carries; undefined for no list. */
let released: string[] | undefined
/** What this node held for the round when it reported phase 4: hashes kept pooled, rows in memory. */
let heldAtPhase4: { kept: string[]; rows: string[] } | null
let manager: InstanceType<typeof SecretaryManager>
let dir: string

const removeFromPool = spyOn(Mempool, "removeTransactionsByHashes").mockImplementation(async () => undefined as any)
const spies = [
    spyOn(process, "exit").mockImplementation((() => {
        throw new Error("process.exit called")
    }) as never),
    spyOn(Mempool, "capPoolSenders").mockImplementation(async () => []),
    spyOn(Mempool, "getMempool").mockImplementation(
        async () => [...pool.values()].map(t => structuredClone(t)) as any,
    ),
    spyOn(Mempool, "getTransactionsByHashes").mockImplementation(
        async (hashes: string[]) => hashes.filter(h => pool.has(h)).map(h => structuredClone(pool.get(h))) as any,
    ),
    removeFromPool,
    spyOn(Chain, "getExistingTransactionHashes").mockImplementation(async () => new Set<string>()),
    spyOn(Chain, "getLastBlockHash").mockImplementation(async () => "hash-7"),
    spyOn(Chain, "getBlockByNumber").mockImplementation(async () => null as any),
    spyOn(GCR, "getAccountNonces").mockImplementation(
        async (accounts: string[]) => Object.fromEntries(accounts.map(a => [a, 0])) as any,
    ),
    spyOn(TxValidatorPool, "getInstance").mockImplementation(
        () => ({ sign: async () => ({ signature: new Uint8Array([1, 2, 3]) }) }) as any,
    ),
]
afterAll(() => spies.forEach(spy => spy.mockRestore()))

/** The forks under which a round forges the released list. */
const RULE = ["blockCaps", "nonceIntegrity", "releasedTxSet"]

function forks(scheduled: string[]) {
    const config = cloneDefaultForkConfig() as unknown as Record<string, { activationHeight: number | null }>
    for (const name of Object.keys(config)) {
        config[name].activationHeight = scheduled.includes(name) ? 0 : null
    }
    return config as any
}

/**
 * A round of `secretaryKey` at `timestamp`. As a member, the secretary
 * answers every phase we report; as the secretary, we release our own list.
 */
function openRound(secretaryKey = SECRETARY, timestamp = NOW) {
    (SecretaryManager as any).instances.clear()
    manager = SecretaryManager.getInstance(HEIGHT, true)
    const members = PEERLIST.map(identity => ({
        identity,
        connection: { string: `http://${identity.slice(2, 6)}` },
        isLocalNode: false,
        call: async () => ({ result: 404, response: [], require_reply: false, extra: "" }),
    }))
    manager.initializeShard = async () => {
        manager.shard = {
            CVSA: "seed",
            members,
            validationPhases: {},
            secretaryKey,
            blockRef: HEIGHT,
        } as any
        manager.ourValidatorPhase = structuredClone(emptyValidationPhase)
        manager.blockTimestamp = timestamp
        manager.boundCommittee = [...PEERLIST]
        return members as any
    }
    manager.resolveMergedPeerlist = async () => PEERLIST
    manager.sendOurValidatorPhaseToSecretary = async () => {
        const phase = manager.ourValidatorPhase.currentPhase
        reported.push(phase)
        if (phase === 4) {
            const kept = [...roundTxHashes(HEIGHT)]
            heldAtPhase4 = { kept, rows: heldRoundTxs(kept).map(t => t.hash) }
        }
        if (phase === 4 && !manager.checkIfWeAreSecretary()) {
            await manager.receiveGreenLight(timestamp, phase, undefined, released)
        }
        return timestamp as any
    }
}

beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "demos-round-list-"))
    pool = new Map([a1, a2, b1, c2].map(t => [t.hash, t]))
    reported = []
    released = undefined
    heldAtPhase4 = null
    lockedBlock = null
    failedOfRounds.length = 0
    candidate = null
    removeFromPool.mockClear()
    resetRoundTxs()
    realReleasedTxSet.__resetOwnListReleases()
    getSharedState.setShardSizeFromGenesis(4)
    getSharedState.lastBlockNumber = HEAD
    getSharedState.lastBlockHash = "hash-7"
    getSharedState.genesisBlockHash = "genesis-a"
    getSharedState.identityFile = path.join(dir, ".demos_identity")
    getSharedState.keypair = { publicKey: new Uint8Array(32).fill(0xa1), privateKey: new Uint8Array(64) } as any
    getSharedState.candidateBlock = null
    getSharedState.syncStatus = true
    getSharedState.inConsensusLoop = false
    openRound()
})

afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true })
    getSharedState.inConsensusLoop = false
    getSharedState.candidateBlock = null
})

describe("the block a member forges in a round", () => {
    // The hash this pool, parent, peerlist and timestamp gave before the fork
    // was added. It changes only with what a candidate's hash covers.
    const CANDIDATE_BEFORE_THE_FORK = "a0b128d28f174518ea7588f455019629165159da02758f44402cb3d77bdfe7e7"

    it("is the one its own pool gives before the fork, with no phase 4", async () => {
        getSharedState.forkConfig = forks(["blockCaps"])

        await consensusRoutine()

        expect(reported).toEqual([1, 3])
        expect(candidate.content.ordered_transactions).toEqual([a1.hash, a2.hash, b1.hash])
        expect(candidate.hash).toBe(CANDIDATE_BEFORE_THE_FORK)
        expect(manager.ownTxSet).toBeNull()
    }, 30000)

    it("is the same candidate when the fork is scheduled without blockCaps", async () => {
        getSharedState.forkConfig = forks(["releasedTxSet"])

        await consensusRoutine()

        expect(reported).toEqual([1, 3])
        expect(candidate.hash).toBe(CANDIDATE_BEFORE_THE_FORK)
    }, 30000)

    it("is the same candidate when the fork is scheduled without nonceIntegrity", async () => {
        getSharedState.forkConfig = forks(["blockCaps", "releasedTxSet"])

        await consensusRoutine()

        expect(reported).toEqual([1, 3])
        expect(candidate.hash).toBe(CANDIDATE_BEFORE_THE_FORK)
    }, 30000)

    it("is the same candidate under the fork when the secretary released the list our pool gave", async () => {
        getSharedState.forkConfig = forks(RULE)
        released = [a1.hash, a2.hash, b1.hash]

        await consensusRoutine()

        expect(reported).toEqual([1, 3, 4])
        expect(manager.ownTxSet).toEqual(released)
        expect(candidate.hash).toBe(CANDIDATE_BEFORE_THE_FORK)
    }, 30000)

    it("is the released list under the fork when our pool gave another", async () => {
        getSharedState.forkConfig = forks(RULE)
        released = [a1.hash, b1.hash]

        await consensusRoutine()

        expect(reported).toEqual([1, 3, 4])
        // Our own list is what we reported with, the released one what we forged
        expect(manager.ownTxSet).toEqual([a1.hash, a2.hash, b1.hash])
        expect(candidate.content.ordered_transactions).toEqual([a1.hash, b1.hash])
        expect(candidate.hash).not.toBe(CANDIDATE_BEFORE_THE_FORK)
    }, 30000)

    it("holds the rows of its own list for the round from its phase 4 report until the round ends", async () => {
        getSharedState.forkConfig = forks(RULE)
        released = [a1.hash, b1.hash]

        await consensusRoutine()

        const ownList = [a1.hash, a2.hash, b1.hash]
        expect(heldAtPhase4).toEqual({ kept: ownList, rows: ownList })
        // The round is over: the pool decides about them again
        expect(roundTxHashes(HEIGHT).size).toBe(0)
        expect(heldRoundTxs(ownList)).toEqual([])
    }, 30000)

    it("is not forged under the fork when our rules do not give the released list", async () => {
        getSharedState.forkConfig = forks(RULE)
        // c2 waits on a nonce: our own judgement leaves it out
        released = [a1.hash, a2.hash, b1.hash, c2.hash]

        await consensusRoutine()

        expect(candidate).toBeNull()
        expect(getSharedState.candidateBlock).toBeNull()
        // It still reports its last phase, naming what it could not forge, so
        // the round ends on its reports instead of the secretary's timeout
        expect(reported).toEqual([1, 3, 4, 6])
        expect(manager.untakenTxs).toEqual([c2.hash])
    }, 30000)

    it("is not forged under the fork when the phase 4 release carried no list", async () => {
        getSharedState.forkConfig = forks(RULE)
        released = undefined

        await consensusRoutine()

        expect(candidate).toBeNull()
        expect(reported).toEqual([1, 3, 4, 6])
        expect(manager.untakenTxs).toEqual([])
    }, 30000)

    it("names nothing in its last report when it forged the released list", async () => {
        getSharedState.forkConfig = forks(RULE)
        released = [a1.hash, b1.hash]

        await consensusRoutine()

        expect(candidate.content.ordered_transactions).toEqual(released)
        expect(manager.untakenTxs).toEqual([])
    }, 30000)
})

describe("a member bound by a commit lock", () => {
    const LOCKED = [...RULE, "committeeBinding", "commitLock"]

    /** The candidate this member prevotes for `list` in the round at `timestamp`. */
    async function prevoted(list: string[], timestamp: number) {
        candidate = null
        reported = []
        getSharedState.candidateBlock = null
        released = list
        openRound(SECRETARY, timestamp)
        await consensusRoutine()
        return candidate
    }

    it("prevotes its locked block again when it cannot forge the list of the next attempt", async () => {
        getSharedState.forkConfig = forks(LOCKED)
        // Attempt 1 prevoted the block of the list [a1, b1] and locked on it
        const first = await prevoted([a1.hash, b1.hash], NOW)
        expect(first.content.ordered_transactions).toEqual([a1.hash, b1.hash])
        lockedBlock = { hash: first.hash, round: NOW, txs: [a1, b1] }

        // Attempt 2: the secretary's new list names a transaction we cannot get
        const second = await prevoted([a1.hash, b1.hash, "0x" + "ee".repeat(32)], NOW + 1)

        expect(second?.hash).toBe(first.hash)
        expect(second.validation_data.round).toBe(NOW + 1)
        // The list step ran first and did not end the attempt
        expect(reported).toEqual([1, 3, 4])
        expect(manager.untakenTxs).toEqual(["0x" + "ee".repeat(32)])
    }, 30000)

    it("prevotes its locked block again when the next attempt's release carried no list", async () => {
        getSharedState.forkConfig = forks(LOCKED)
        const first = await prevoted([a1.hash, b1.hash], NOW)
        lockedBlock = { hash: first.hash, round: NOW, txs: [a1, b1] }

        const second = await prevoted(undefined as any, NOW + 1)

        expect(second?.hash).toBe(first.hash)
        expect(reported).toEqual([1, 3, 4])
    }, 30000)

    it("prevotes its locked block, not the list, when it could forge the list as well", async () => {
        getSharedState.forkConfig = forks(LOCKED)
        const first = await prevoted([a1.hash, b1.hash], NOW)
        lockedBlock = { hash: first.hash, round: NOW, txs: [a1, b1] }

        const second = await prevoted([a1.hash, a2.hash, b1.hash], NOW + 1)

        expect(second?.hash).toBe(first.hash)
    }, 30000)

    it("without a lock prevotes nothing for a list it cannot forge, and reports its last phase", async () => {
        getSharedState.forkConfig = forks(LOCKED)

        const none = await prevoted([a1.hash, "0x" + "ee".repeat(32)], NOW)

        expect(none).toBeNull()
        expect(reported).toEqual([1, 3, 4, 6])
    }, 30000)
})

describe("what a member's own judgement failed", () => {
    // Older than the deep window: no block takes it, and our judgement fails it
    const base = tx(5, 1)
    const stale = { ...base, hash: "0x00050001", reference_block: -1000, content: { ...base.content, reference_block: -1000 } }

    it("still leaves its pool with the block when it forges the released list", async () => {
        getSharedState.forkConfig = forks(RULE)
        pool.set(stale.hash, stale)
        released = [a1.hash, b1.hash]

        await consensusRoutine()

        expect(candidate.content.ordered_transactions).toEqual(released)
        // With c2, which waits on a nonce and is kept pooled by its code
        expect(failedOfRounds).toEqual([[stale.hash, c2.hash]])
    }, 30000)

    it("is what the round kept before the fork, once", async () => {
        getSharedState.forkConfig = forks(["blockCaps"])
        pool.set(stale.hash, stale)

        await consensusRoutine()

        expect(failedOfRounds).toEqual([[stale.hash, c2.hash]])
    }, 30000)
})

describe("the list the secretary makes at a height it tries again", () => {
    it("leaves out what a member reported it could not forge, and holds the rows it released", async () => {
        getSharedState.forkConfig = forks(RULE)
        openRound(getSharedState.publicKeyHex, NOW)
        await consensusRoutine()
        expect(manager.ownTxSet).toEqual([a1.hash, a2.hash, b1.hash])
        expect(heldAtPhase4).toEqual({ kept: manager.ownTxSet, rows: manager.ownTxSet })

        // A member's last report of that attempt named a2
        noteUntakenTxs(HEIGHT, [a2.hash])
        candidate = null
        openRound(getSharedState.publicKeyHex, NOW + 1)
        await consensusRoutine()

        expect(manager.ownTxSet).toEqual([a1.hash, b1.hash])
        expect(candidate.content.ordered_transactions).toEqual([a1.hash, b1.hash])
        // a2 is left out, not removed: it stays pooled for a later block
        expect(removeFromPool.mock.calls.every(([hashes]) => hashes.length === 0)).toBe(true)
    }, 30000)

    it("is its whole pool again as a member's report at another height says nothing here", async () => {
        getSharedState.forkConfig = forks(RULE)
        noteUntakenTxs(HEIGHT - 1, [a2.hash])
        openRound(getSharedState.publicKeyHex, NOW)

        await consensusRoutine()

        expect(manager.ownTxSet).toEqual([a1.hash, a2.hash, b1.hash])
    }, 30000)
})

describe("the block the secretary forges at a height it tries again", () => {
    /** One attempt as the secretary; returns what it forged and what it released. */
    async function attempt(n: number) {
        candidate = null
        openRound(getSharedState.publicKeyHex, NOW + n)
        await consensusRoutine()
        return { forged: candidate?.content.ordered_transactions as string[], released: manager.ownTxSet }
    }

    it("holds the list of its pool for two attempts, then no transaction, and its pool is left as it was", async () => {
        getSharedState.forkConfig = forks(RULE)
        const ownList = [a1.hash, a2.hash, b1.hash]
        const forged: string[][] = []
        const releasedLists: (string[] | null)[] = []

        // Each attempt is a round of its own, with a later secretary timestamp
        for (let n = 0; n < 4; n++) {
            const made = await attempt(n)
            forged.push(made.forged)
            releasedLists.push(made.released)
        }

        expect(forged).toEqual([ownList, ownList, [], []])
        // What a member reporting phase 4 is answered with is what we forged
        expect(releasedLists).toEqual(forged)
        expect(reported).toEqual([1, 3, 4, 1, 3, 4, 1, 3, 4, 1, 3, 4])
        expect(removeFromPool.mock.calls.every(([hashes]) => hashes.length === 0)).toBe(true)
    }, 30000)

    it("leaves out what a member could not forge on the second attempt, and holds no transaction on the third", async () => {
        getSharedState.forkConfig = forks(RULE)

        const first = await attempt(0)
        // A member's last report of the first attempt named a2
        noteUntakenTxs(HEIGHT, [a2.hash])
        const second = await attempt(1)
        const third = await attempt(2)

        expect(first.forged).toEqual([a1.hash, a2.hash, b1.hash])
        expect(second.forged).toEqual([a1.hash, b1.hash])
        expect(third.forged).toEqual([])
        expect(third.released).toEqual([])
    }, 30000)

    it("is what another secretary releases when we are a member at that height again", async () => {
        getSharedState.forkConfig = forks(RULE)
        for (let n = 0; n < 3; n++) await attempt(n)
        expect(candidate.content.ordered_transactions).toEqual([])

        // Only the list we release ourselves is counted: a member forges what it is given
        candidate = null
        released = [a1.hash, a2.hash, b1.hash]
        openRound(SECRETARY, NOW + 3)
        await consensusRoutine()

        expect(candidate.content.ordered_transactions).toEqual(released)
    }, 30000)
})
