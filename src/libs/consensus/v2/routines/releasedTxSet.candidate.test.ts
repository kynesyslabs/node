/**
 * Two committee members, one of which holds a transaction the other does
 * not when the round forges. Under `releasedTxSet` both forge the list the
 * secretary released, so they sign the same candidate and each accepts the
 * other's proposal. Before the fork each forges the list of its own pool,
 * as it always did.
 *
 * The forging steps are the round's own: judgeBlockTransactions on the
 * member's pool, takeReleasedSet under the fork, createBlock. The vote is
 * the proposeBlockHash handler.
 */

import { afterEach, beforeEach, describe, expect, it, jest, mock } from "bun:test"
import { createHash } from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

const HEIGHT = 101
const NOW = 10_000
const ROUND = 9_990
// Hex keys: the vote handler decodes a signer's key before it checks the signature.
const MEMBER_A = "0x" + "a1".repeat(32)
const MEMBER_B = "0x" + "b2".repeat(32)
const SECRETARY = "0x" + "c3".repeat(32)
const PEERLIST = [MEMBER_A, MEMBER_B, SECRETARY]

interface MemberState {
    identity: string
    pool: Map<string, any>
    identityFile: string
}
let current: MemberState

const quietLog = {
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    warning: jest.fn(),
    error: jest.fn(),
    only: jest.fn(),
    custom: jest.fn(),
}
const sharedState: Record<string, any> = {
    lastBlockNumber: HEIGHT - 1,
    lastBlockHash: "hash-100",
    getBlockTimestampTolerance: () => 60,
    getConsensusTime: () => 10,
    identityFile: "",
    genesisBlockHash: "genesis-a",
    candidateBlock: null,
    publicKeyHex: "",
    signingAlgorithm: "ed25519",
    batchSyncTxSize: 1000,
    forkConfig: {},
}
// The same module under both of its import paths.
const mockBoth = (modulePath: string, factory: () => unknown) => {
    mock.module(`src/${modulePath}`, factory)
    mock.module(`@/${modulePath}`, factory)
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
mockBoth("libs/blockchain/gcr/gcr", () => ({
    __esModule: true,
    default: {
        getAccountNonces: async (accounts: string[]) => Object.fromEntries(accounts.map(a => [a, 0])),
    },
}))
mockBoth("libs/blockchain/mempool", () => ({
    __esModule: true,
    default: {
        getTransactionsByHashes: async (hashes: string[]) =>
            hashes.filter(h => current.pool.has(h)).map(h => structuredClone(current.pool.get(h))),
        receive: async (txs: any[]) => {
            for (const tx of txs) current.pool.set(tx.hash, structuredClone(tx))
            return { success: true, mempool: [] }
        },
    },
}))

// What createBlock needs to forge and sign a candidate without a database.
mockBoth("libs/blockchain/block", () => ({
    __esModule: true,
    default: class {
        number: number | null = null
        hash: string | null = null
        content: any = { ordered_transactions: [], timestamp: null }
        validation_data: any = { signatures: {} }
        next_proposer = ""
    },
}))
mockBoth("libs/crypto/hashing", () => ({
    __esModule: true,
    default: { sha256: (text: string) => createHash("sha256").update(text).digest("hex") },
}))
mockBoth("forks", () => ({
    serializeBlockContent: (content: unknown) => JSON.stringify(content),
}))
mockBoth("libs/blockchain/gcr/gcr_routines/hashGCR", () => ({
    __esModule: true,
    default: async () => ({}),
}))
mock.module("./getCommonValidatorSeed", () => ({
    __esModule: true,
    default: async () => ({ commonValidatorSeed: "next" }),
}))
const sign = jest.fn(async () => ({ signature: new Uint8Array([1, 2, 3]) }))
mockBoth("libs/blockchain/validation/txValidatorPool", () => ({
    __esModule: true,
    default: { getInstance: () => ({ sign, verify: async () => true }) },
}))
mockBoth("libs/blockchain/chain", () => ({
    __esModule: true,
    default: {
        getBlockByNumber: async () => null,
        getExistingTransactionHashes: async () => new Set<string>(),
    },
}))
mockBoth("libs/utils/calibrateTime", () => ({
    getNetworkTimestamp: () => NOW,
}))
mockBoth("libs/blockchain/finality/commitments", () => ({
    buildCommitments: async () => null,
}))

// What the proposeBlockHash handler needs besides the candidate.
mockBoth("libs/network/server_rpc", () => ({
    emptyResponse: { result: 0, response: "", require_reply: false, extra: null },
}))
mock.module("./networkAheadVeto", () => ({ isNetworkAhead: async () => false }))
mock.module("./roundCommittee", () => ({
    __esModule: true,
    default: async () => ({
        members: PEERLIST.map(identity => ({ identity, connection: { string: `http://${identity}` } })),
        seed: "seed",
        frozen: true,
    }),
}))
mock.module("./ensureCandidateBlockFormed", () => ({
    __esModule: true,
    default: async () => Boolean(sharedState.candidateBlock),
}))
mock.module("./getShard", () => ({
    getBoundCommittee: async () => PEERLIST,
    getEligiblePool: async () => PEERLIST,
}))
mockBoth("libs/blockchain/validation/verifyBlock", () => ({
    checkTimestampAgainstParent: () => ({ valid: true }),
    checkTimestampNotAhead: () => ({ valid: true }),
}))
mockBoth("libs/peer/PeerManager", () => ({
    __esModule: true,
    default: { getInstance: () => ({ getPeer: () => undefined }) },
}))

const { judgeBlockTransactions } = await import("./blockTransactions")
const { orderDeterministically } = await import("./deterministicOrder")
const { takeReleasedSet } = await import("./releasedTxSet")
const { resetRoundTxs } = await import("./roundTxs")
const { createBlock } = await import("./createBlock")
const { default: manageProposeBlockHash } = await import("./manageProposeBlockHash")
const { releasedTxSetActive } = await import("@/forks/releasedTxSetGate")

const account = (i: number) => "0x" + i.toString(16).padStart(64, "0")

function tx(from: number, nonce: number) {
    return {
        hash: `0x${from.toString(16).padStart(4, "0")}${nonce.toString(16).padStart(4, "0")}`,
        status: "pending",
        reference_block: HEIGHT - 1,
        blockNumber: HEIGHT - 1,
        content: {
            reference_block: HEIGHT - 1,
            type: "native",
            from: account(from),
            from_ed25519_address: account(from),
            nonce,
            gcr_edits: [{ type: "nonce", account: account(from) }],
        },
    } as any
}

// Every member holds `early`; one member also holds `second` when the round
// forges.
const early = tx(1, 1)
const second = tx(2, 1)

let dir: string
let memberA: MemberState
let memberB: MemberState

function memberState(identity: string, ...txs: any[]): MemberState {
    return {
        identity,
        pool: new Map(txs.map(t => [t.hash, structuredClone(t)])),
        identityFile: path.join(dir, identity, ".demos_identity"),
    }
}

function servedBy(identity: string, ...txs: any[]) {
    return {
        identity,
        connection: { string: `http://${identity}` },
        call: jest.fn(async () => ({ result: 200, response: txs, require_reply: false, extra: "" })),
    } as any
}

/**
 * One member's forging steps for the round, as consensusRoutine runs them:
 * its own pool judged, the released list taken under the fork, the block
 * created and signed. Leaves the member's candidate in the shared state.
 */
async function forge(member: MemberState, released: string[], sources: any[] = []): Promise<any> {
    current = member
    fs.mkdirSync(path.dirname(member.identityFile), { recursive: true })
    sharedState.identityFile = member.identityFile
    sharedState.publicKeyHex = member.identity
    sharedState.candidateBlock = null

    const pooled = [...member.pool.values()].map(t => structuredClone(t))
    const own = await judgeBlockTransactions(orderDeterministically(pooled), HEIGHT, {
        capped: true,
        osDenominationActive: false,
    })
    const round = { ownTxSet: null as string[] | null, resolveTxSet: () => released }
    // Each member is a node of its own: it holds only the rows of its own round
    resetRoundTxs()
    const judged = releasedTxSetActive(HEIGHT)
        ? (await takeReleasedSet(HEIGHT, own, round, async () => null, () => sources)).txs
        : own
    if (!judged) return null
    return await createBlock(judged.txs, "seed", "hash-100", HEIGHT, PEERLIST, ROUND)
}

beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "demos-released-set-"))
    memberA = memberState(MEMBER_A, early, second)
    memberB = memberState(MEMBER_B, early)
    sharedState.forkConfig = {
        releasedTxSet: { activationHeight: 0 },
        blockCaps: { activationHeight: 0 },
        nonceIntegrity: { activationHeight: 0 },
    }
})

afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true })
})

describe("members whose pools differ when the round forges", () => {
    it("sign the same candidate and accept each other's proposal: the second transaction did not reach the secretary", async () => {
        const released = [early.hash]

        const blockA = await forge(memberA, released)
        const blockB = await forge(memberB, released)

        expect(blockA.content.ordered_transactions).toEqual([early.hash])
        expect(blockB.hash).toBe(blockA.hash)
        // Member B answers member A's proposal with its own signature merged in
        const vote = await manageProposeBlockHash(blockA.hash, blockA.validation_data, memberA.identity)
        expect(vote.result).toBe(200)
        expect(Object.keys((vote.extra as any).signatures).sort()).toEqual([MEMBER_A, MEMBER_B])
        // The transaction the list left out stays pooled for the next block
        expect(memberA.pool.has(second.hash)).toBe(true)
    })

    it("sign the same candidate and accept each other's proposal: the second transaction reached the secretary", async () => {
        const released = [early.hash, second.hash]
        const secretary = servedBy(SECRETARY, second)

        const blockA = await forge(memberA, released)
        const blockB = await forge(memberB, released, [secretary])

        expect(blockB.content.ordered_transactions).toEqual([early.hash, second.hash])
        expect(blockB.hash).toBe(blockA.hash)
        expect(secretary.call).toHaveBeenCalledTimes(1)
        const vote = await manageProposeBlockHash(blockA.hash, blockA.validation_data, memberA.identity)
        expect(vote.result).toBe(200)
    })

    it("a member that cannot get a listed transaction signs nothing, and the others still agree", async () => {
        const released = [early.hash, second.hash]

        const blockA = await forge(memberA, released)
        const blockB = await forge(memberB, released, [servedBy(SECRETARY)])

        expect(blockA.content.ordered_transactions).toEqual([early.hash, second.hash])
        expect(blockB).toBeNull()
        expect(sharedState.candidateBlock).toBeNull()
    })

    it("each forge the list of their own pool before the fork, as they always did", async () => {
        sharedState.forkConfig = {}

        const blockA = await forge(memberA, [early.hash])
        const blockB = await forge(memberB, [early.hash])

        expect(blockA.content.ordered_transactions).toEqual([early.hash, second.hash])
        expect(blockB.content.ordered_transactions).toEqual([early.hash])
    })
})
