/**
 * Under committeeBinding a round draws its bound committee once, from the
 * seed's own block, and hands that same list to getShard. A committee that
 * cannot be resolved aborts the round instead of reaching the routine's
 * fatal error path.
 */

import { beforeEach, describe, expect, jest, test } from "bun:test"
import { mockSecretaryDeps } from "./secretaryManager.testMocks"

const OUR_KEY = "0x" + "aa".repeat(32)
const SECRETARY = "0x" + "11".repeat(32)
const MEMBER = "0x" + "22".repeat(32)

const sharedState: Record<string, any> = {
    lastBlockNumber: 101,
    lastBlockHash: "hash-101",
    publicKeyHex: OUR_KEY,
    shardSize: 4,
    forkConfig: { committeeBinding: { activationHeight: 0 } },
}

let committee: string[] | Error = []
const boundCalls: unknown[][] = []
const shardCalls: unknown[][] = []

mockSecretaryDeps(sharedState)
jest.mock("../routines/getCommonValidatorSeed", () => ({
    __esModule: true,
    default: async () => ({ commonValidatorSeed: "seed", lastBlockNumber: 100 }),
}))

const member = (identity: string, block = 100) => ({
    identity,
    connection: { string: `http://${identity.slice(2, 6)}` },
    sync: { block, block_hash: `hash-${block}` },
})
let shardMembers = () => [member(SECRETARY), member(OUR_KEY), member(MEMBER)]

const mergeCalls: unknown[][] = []
const validateCalls: unknown[][] = []
const realPeerlistMerge = await import("../routines/peerlistMerge")
jest.mock("../routines/peerlistMerge", () => ({
    ...realPeerlistMerge,
    freezeLocalSyncObservations: () => {},
    computeMergedPeerlist: async (...args: unknown[]) => {
        mergeCalls.push(args)
        return []
    },
    validateMergedPeerlist: async (...args: unknown[]) => {
        validateCalls.push(args)
        return args[1]
    },
    evidenceRelease: async (...args: unknown[]) => {
        evidenceCalls.push(args)
        return release
    },
}))
const evidenceCalls: unknown[][] = []
const releaseChecks: unknown[][] = []
let release: { peers: string[]; reports: unknown[] } = { peers: [], reports: [] }
const realEvidence = await import("../routines/peerlistEvidence")
jest.mock("../routines/peerlistEvidence", () => ({
    ...realEvidence,
    validateRelease: async (...args: unknown[]) => {
        releaseChecks.push(args)
        return (args[1] as { peers: string[] }).peers
    },
}))

const realGetShard = await import("../routines/getShard")
jest.mock("../routines/getShard", () => ({
    ...realGetShard,
    __esModule: true,
    default: async (...args: unknown[]) => {
        shardCalls.push(args)
        return shardMembers()
    },
    getCommitteeFloor: () => 3,
    getBoundCommittee: async (...args: unknown[]) => {
        boundCalls.push(args)
        if (committee instanceof Error) throw committee
        return committee
    },
}))

const secretaryModule = await import("./secretaryManager")
const managers = secretaryModule.default
const HEAD_ALIGN_WAIT_MS = secretaryModule.HEAD_ALIGN_WAIT_MS
const abortError = secretaryModule.AbortConsensusError

beforeEach(() => {
    (managers as any).instances.clear()
    boundCalls.length = 0
    shardCalls.length = 0
    mergeCalls.length = 0
    validateCalls.length = 0
    committee = [SECRETARY, OUR_KEY, MEMBER, "0x" + "33".repeat(32)]
    shardMembers = () => [member(SECRETARY), member(OUR_KEY), member(MEMBER)]
    sharedState.lastBlockNumber = 101
    sharedState.lastBlockHash = "hash-101"
    sharedState.forkConfig.committeeBinding.activationHeight = 0
})

describe("SecretaryManager.initializeShard under committeeBinding", () => {
    test("draws the committee once from the seed's block and shares it with getShard", async () => {
        // The tip already moved to 101 while the round was set up for 100.
        sharedState.lastBlockNumber = 100
        sharedState.lastBlockHash = "hash-100"
        const manager = managers.getInstance(101, true)

        await manager.initializeShard("seed", 100)

        expect(boundCalls).toEqual([[100, "seed"]])
        expect(manager.boundCommittee).toEqual(committee as string[])
        expect(shardCalls).toEqual([["seed", 100, committee]])
        expect(manager.shard.secretaryKey).toBe(SECRETARY)
    })

    test("aborts the round when the committee cannot be resolved", async () => {
        committee = new Error("block 100 not found")
        const manager = managers.getInstance(101, true)

        const failure = await manager.initializeShard("seed", 100).catch(e => e)

        expect(failure).toBeInstanceOf(abortError)
        expect(failure.message).toContain("block 100 not found")
        expect(shardCalls).toHaveLength(0)
    })

    test("aborts the round when the chain defines no committee", async () => {
        committee = []
        const manager = managers.getInstance(101, true)

        const failure = await manager.initializeShard("seed", 100).catch(e => e)

        expect(failure).toBeInstanceOf(abortError)
        expect(failure.message).toContain("No bound committee for block 101")
        expect(shardCalls).toHaveLength(0)
    })

    test("draws no bound committee before the fork", async () => {
        sharedState.forkConfig.committeeBinding.activationHeight = null
        sharedState.lastBlockNumber = 100
        sharedState.lastBlockHash = "hash-100"
        const manager = managers.getInstance(101, true)

        await manager.initializeShard("seed", 100)

        expect(boundCalls).toHaveLength(0)
        expect(manager.boundCommittee).toBeNull()
        expect(shardCalls).toEqual([["seed", 100, undefined]])
    })
})

describe("SecretaryManager peerlist voters", () => {
    beforeEach(() => {
        sharedState.lastBlockNumber = 100
        sharedState.lastBlockHash = "hash-100"
    })

    test("under committeeBinding, the bound committee votes, not the live shard", async () => {
        const manager = managers.getInstance(101, true)
        await manager.initializeShard("seed", 100)
        // Three members are live; the committee holds four.
        expect(manager.shard.members).toHaveLength(3)

        await manager.ensureMergedPeerlist()
        await manager.receiveMergedPeerlist([])

        expect(mergeCalls).toEqual([[101, committee]])
        expect(validateCalls).toEqual([[101, [], committee]])
    })

    test("before the fork, the live shard votes", async () => {
        sharedState.forkConfig.committeeBinding.activationHeight = null
        const manager = managers.getInstance(101, true)
        await manager.initializeShard("seed", 100)

        await manager.ensureMergedPeerlist()

        expect(mergeCalls).toEqual([[101, [SECRETARY, OUR_KEY, MEMBER]]])
    })
})

describe("SecretaryManager secretary choice", () => {
    const FOURTH = "0x" + "33".repeat(32)
    const FIFTH = "0x" + "44".repeat(32)

    beforeEach(() => {
        sharedState.lastBlockNumber = 100
        sharedState.lastBlockHash = "hash-100"
    })

    test("the head of the draw is secretary while it holds our tip", async () => {
        shardMembers = () => [member(SECRETARY), member(MEMBER), member(OUR_KEY), member(FOURTH)]
        const manager = managers.getInstance(101, true)
        await manager.initializeShard("seed", 100)
        expect(manager.shard.secretaryKey).toBe(SECRETARY)
        expect([...manager.behindMembers]).toEqual([])
    })

    test("a head of the draw one block behind is passed over for the next member that holds our tip", async () => {
        shardMembers = () => [member(SECRETARY, 99), member(MEMBER), member(OUR_KEY), member(FOURTH)]
        const manager = managers.getInstance(101, true)
        const started = Date.now()
        await manager.initializeShard("seed", 100)
        expect(Date.now() - started).toBeGreaterThanOrEqual(HEAD_ALIGN_WAIT_MS - 100)
        expect(manager.shard.secretaryKey).toBe(MEMBER)
        expect(manager.shard.members.map(m => m.identity)).toContain(SECRETARY)
    }, 10_000)

    test("a head whose report arrives during the wait stays secretary", async () => {
        const head = member(SECRETARY, 99)
        shardMembers = () => [head, member(MEMBER), member(OUR_KEY), member(FOURTH)]
        setTimeout(() => (head.sync = { block: 100, block_hash: "hash-100" }), 300)
        const manager = managers.getInstance(101, true)
        await manager.initializeShard("seed", 100)
        expect(manager.shard.secretaryKey).toBe(SECRETARY)
        expect(manager.behindMembers.has(SECRETARY)).toBe(false)
    }, 10_000)

    test("a head of the draw on another block at our height is passed over too", async () => {
        shardMembers = () => [
            { ...member(SECRETARY), sync: { block: 100, block_hash: "other-100" } },
            member(MEMBER),
            member(OUR_KEY),
            member(FOURTH),
        ]
        const manager = managers.getInstance(101, true)
        await manager.initializeShard("seed", 100)
        expect(manager.shard.secretaryKey).toBe(MEMBER)
    }, 10_000)

    test("members behind our tip are not waited for, and leave that set once they report", async () => {
        shardMembers = () => [member(MEMBER), member(SECRETARY, 99), member(OUR_KEY), member(FOURTH)]
        const manager = managers.getInstance(101, true)
        await manager.initializeShard("seed", 100)
        expect([...manager.behindMembers]).toEqual([SECRETARY])
        // Still asked to vote: its report may only have been in flight.
        expect(manager.unresponsiveMembers.has(SECRETARY)).toBe(false)
        expect(manager.getWaitingMembers()).not.toContain(SECRETARY)
        await manager.receiveValidatorPhase(SECRETARY, 1)
        expect(manager.behindMembers.has(SECRETARY)).toBe(false)
    })

    test("a secretary gone offline is replaced by the next member that holds our tip", async () => {
        const offline = { ...member(MEMBER), connect: async () => false }
        shardMembers = () => [member(SECRETARY, 99), offline, member(FIFTH), member(OUR_KEY)]
        const manager = managers.getInstance(101, true)
        await manager.initializeShard("seed", 100)
        expect(manager.shard.secretaryKey).toBe(MEMBER)
        await manager.handleSecretaryGoneOffline()
        expect(manager.shard.secretaryKey).toBe(FIFTH)
    }, 10_000)
})

describe("SecretaryManager peerlist under committeeEvidence", () => {
    beforeEach(() => {
        sharedState.lastBlockNumber = 100
        sharedState.lastBlockHash = "hash-100"
        sharedState.forkConfig.committeeEvidence = { activationHeight: 0 }
        evidenceCalls.length = 0
        releaseChecks.length = 0
        mergeCalls.length = 0
        validateCalls.length = 0
        release = { peers: [MEMBER], reports: [{ member: OUR_KEY }, { member: SECRETARY }, { member: MEMBER }] }
    })

    test("the secretary releases the list with its reports, and a member checks the release alone", async () => {
        const manager = managers.getInstance(101, true)
        await manager.initializeShard("seed", 100)

        expect(await manager.ensureMergedPeerlist()).toEqual([MEMBER])
        expect(manager.peerlistPayload()).toEqual(release as never)
        expect(evidenceCalls).toEqual([[101, committee]])
        expect(mergeCalls).toHaveLength(0)

        const member = managers.getInstance(101, true)
        await member.initializeShard("seed", 100)
        await member.receiveMergedPeerlist(release)
        expect(releaseChecks).toEqual([[101, release, committee]])
        expect(validateCalls).toHaveLength(0)
        expect(member.mergedPeerlist).toEqual([MEMBER])
    })

    test("a secretary with fewer than a quorum of reports ends the attempt", async () => {
        release = { peers: [], reports: [{ member: OUR_KEY }, { member: MEMBER }] }
        const manager = managers.getInstance(101, true)
        await manager.initializeShard("seed", 100)
        manager.shard.secretaryKey = OUR_KEY
        await expect(manager.resolveMergedPeerlist()).rejects.toThrow("2 signed peerlist reports")
    })
})
