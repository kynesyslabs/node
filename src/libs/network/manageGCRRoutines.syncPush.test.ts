/**
 * syncNewBlock and updateSyncData accept calls only from eligible validators,
 * pre-check block headers and certificates before syncLock, bound concurrent
 * pushes, and cap known-height conflict checks with (number, hash) dedupe.
 */

import { beforeEach, describe, expect, it, jest, mock } from "bun:test"
import { Mutex } from "async-mutex"
import { createHash } from "node:crypto"

const VALIDATOR = "0x" + "aa".repeat(32)
const NON_VALIDATOR = "0x" + "bb".repeat(32)

const state: Record<string, any> = {
    lastBlockNumber: 10,
    lastBlockHash: "h10",
    publicKeyHex: "0x" + "11".repeat(32),
    isInitialized: true,
    inSyncLoop: false,
    syncStatus: true,
    signingAlgorithm: "ed25519",
    shardSize: 4,
    forkConfig: {
        committeeBinding: { activationHeight: null },
        commitLock: { activationHeight: null },
        blockCaps: { activationHeight: null },
        finalityProofs: { activationHeight: null },
        canonicalSigners: { activationHeight: null },
        canonicalBlockSerialization: { activationHeight: null },
    },
    getBlockTimestampTolerance: () => 60,
}

const syncLock = new Mutex()
const eligible = new Set<string>([VALIDATOR])
const isMergePeerEligible = jest.fn(async (sender: string) =>
    eligible.has(sender.toLowerCase()),
)

let certVerdict: { valid: boolean; reason?: string } = { valid: true }
const verifyBlockCertificate = jest.fn(async (_block: unknown) => certVerdict)

let chainBlocks = new Map<number, any>()
const conflictCheck = jest.fn(async (_ours: any, _theirs: any, _sender: string) => false)
const adopt = jest.fn(async (_b: any, _p: any) => "adopted")
const probe = jest.fn((_p: any, _h: number, _hash?: string) => undefined)
const peerUpdate = jest.fn(async (_sender: string, _data: string) => ({
    result: 200,
    message: "Sync data updated",
    syncData: "1:10:h10",
}))

mock.module("src/utilities/logger", () => ({
    __esModule: true,
    default: {
        debug: jest.fn(),
        info: jest.fn(),
        only: jest.fn(),
        warn: jest.fn(),
        warning: jest.fn(),
        error: jest.fn(),
    },
}))
const sharedStateMock = {
    __esModule: true,
    default: { getInstance: () => state },
    getSharedState: state,
}
mock.module("@/utilities/sharedState", () => sharedStateMock)
mock.module("src/utilities/sharedState", () => sharedStateMock)
const realSync = await import("src/libs/blockchain/routines/Sync")
mock.module("src/libs/blockchain/routines/Sync", () => ({
    ...realSync,
    syncLock,
}))
mock.module("src/libs/consensus/mergePeerEligibility", () => ({
    __esModule: true,
    isMergePeerEligible,
}))
mock.module("src/libs/blockchain/chain", () => ({
    __esModule: true,
    default: {
        getBlockByNumber: async (n: number) => chainBlocks.get(n) ?? null,
        getBlockByHash: async (h: string) =>
            [...chainBlocks.values()].find(b => b.hash === h) ?? null,
    },
}))
mock.module("src/libs/peer", () => ({
    Peer: class {
        sync: Record<string, unknown> = {}
    },
    PeerManager: {
        getInstance: () => ({
            getPeers: () => [],
            getPeer: (id: string) =>
                id.toLowerCase() === VALIDATOR
                    ? { identity: VALIDATOR, connection: { string: "http://v1" }, sync: {} }
                    : undefined,
            getOfflinePeer: () => undefined,
            ourSyncDataString: "1:10:h10",
            addPeer: () => [true, ""],
        }),
    },
}))
mock.module("src/libs/consensus/v2/types/secretaryManager", () => ({
    __esModule: true,
    default: { getInstance: () => null },
}))
mock.module("src/libs/gossip/GossipManager", () => ({
    __esModule: true,
    default: { isEnabled: () => false },
}))
const realCommittedBlock = await import("src/libs/consensus/v2/routines/committedBlock")
mock.module("src/libs/consensus/v2/routines/committedBlock", () => ({
    ...realCommittedBlock,
    ADOPT_LOCK_BUDGET_MS: 9_000,
    blockTxSource: async (_b: any, sender: any) => sender,
    adoptCommittedBlock: adopt,
    checkConflictingBlock: conflictCheck,
    scheduleHeightProbe: probe,
}))
const realVerifyBlock = await import("src/libs/blockchain/validation/verifyBlock")
mock.module("src/libs/blockchain/validation/verifyBlock", () => ({
    ...realVerifyBlock,
    verifyBlockCertificate,
    exceedsSignatureLimit: () => false,
    checkTimestampNotAhead: () => ({ valid: true }),
}))
mock.module("src/libs/consensus/v2/commitLock/domain", () => ({
    __esModule: true,
    certificateMessageOf: (b: any) => b.hash,
}))

// The per-client cap on public reads is covered in publicReadCap tests.
mock.module("./publicReadCap", () => ({
    runPublicRead: (_sender: string, _ip: unknown, read: () => unknown) => read(),
}))
const { BroadcastManager } = await import("../communications/broadcastManager")
const { default: manageGCRRoutines } = await import("./manageGCRRoutines")

function makeBlock(number: number, previousHash = "h10", extra: Record<string, unknown> = {}) {
    const content = {
        previousHash,
        ordered_transactions: [],
        timestamp: Math.floor(Date.now() / 1000),
        ...(extra.content as Record<string, unknown> | undefined),
    }
    const hash =
        typeof extra.hash === "string"
            ? extra.hash
            : createHash("sha256").update(JSON.stringify(content)).digest("hex")
    return {
        number,
        hash,
        proposer: VALIDATOR,
        next_proposer: VALIDATOR,
        status: "confirmed",
        content,
        validation_data: {
            signatures: { [VALIDATOR]: "ab".repeat(64) },
        },
        ...Object.fromEntries(
            Object.entries(extra).filter(([k]) => k !== "content" && k !== "hash"),
        ),
    } as any
}

function deferred<T = void>() {
    let resolve!: (v: T) => void
    const promise = new Promise<T>(r => {
        resolve = r
    })
    return { promise, resolve }
}

beforeEach(() => {
    state.lastBlockNumber = 10
    state.lastBlockHash = "h10"
    state.isInitialized = true
    state.inSyncLoop = false
    eligible.clear()
    eligible.add(VALIDATOR)
    certVerdict = { valid: true }
    chainBlocks = new Map([
        [8, { number: 8, hash: "h8" }],
        [9, { number: 9, hash: "h9" }],
        [10, { number: 10, hash: "h10" }],
    ])
    isMergePeerEligible.mockClear()
    verifyBlockCertificate.mockClear()
    conflictCheck.mockReset()
    conflictCheck.mockImplementation(async () => false)
    adopt.mockReset()
    adopt.mockImplementation(async () => "adopted")
    probe.mockClear()
    peerUpdate.mockClear()
})

describe("syncNewBlock and updateSyncData validation", () => {
    it("refuses unauthenticated and non-validator syncNewBlock calls", async () => {
        const block = makeBlock(11)

        const anon = await manageGCRRoutines("", {
            method: "syncNewBlock",
            params: [block],
        })
        expect(anon.result).toBe(401)
        expect(adopt).not.toHaveBeenCalled()
        expect(verifyBlockCertificate).not.toHaveBeenCalled()

        const outsider = await manageGCRRoutines(NON_VALIDATOR, {
            method: "syncNewBlock",
            params: [block],
        })
        expect(outsider.result).toBe(401)
        expect(adopt).not.toHaveBeenCalled()
        expect(verifyBlockCertificate).not.toHaveBeenCalled()
    })

    it("refuses unauthenticated and non-validator updateSyncData calls", async () => {
        const anon = await manageGCRRoutines("", {
            method: "updateSyncData",
            params: ["1:10:h10"],
        })
        expect(anon.result).toBe(401)

        const outsider = await manageGCRRoutines(NON_VALIDATOR, {
            method: "updateSyncData",
            params: ["1:10:h10"],
        })
        expect(outsider.result).toBe(401)
    })

    it("rejects a block with an invalid hash or failing certificate before taking syncLock", async () => {
        const badHash = makeBlock(11, "h10", { hash: "deadbeef" })
        const resHash = await manageGCRRoutines(VALIDATOR, {
            method: "syncNewBlock",
            params: [badHash],
        })
        expect(resHash.result).toBe(400)
        expect(verifyBlockCertificate).not.toHaveBeenCalled()
        expect(adopt).not.toHaveBeenCalled()

        certVerdict = { valid: false, reason: "insufficient verified committee signatures" }
        const lockSpy = jest.spyOn(syncLock, "runExclusive")
        try {
            const resCert = await manageGCRRoutines(VALIDATOR, {
                method: "syncNewBlock",
                params: [makeBlock(11)],
            })
            expect(resCert.result).toBe(400)
            expect(verifyBlockCertificate).toHaveBeenCalledTimes(1)
            expect(lockSpy).not.toHaveBeenCalled()
            expect(adopt).not.toHaveBeenCalled()
        } finally {
            lockSpy.mockRestore()
        }
    })

    it("bounds concurrent syncNewBlock pushes when one is already in flight", async () => {
        const hold = deferred<string>()
        adopt.mockImplementationOnce(async () => hold.promise)
        const lockSpy = jest.spyOn(syncLock, "runExclusive")

        try {
            const block = makeBlock(11, "h10", { content: { timestamp: 200 } })
            const other = makeBlock(11, "h10", { content: { timestamp: 201 } })
            const burst = Array.from({ length: 8 }, (_, i) =>
                manageGCRRoutines(VALIDATOR, {
                    method: "syncNewBlock",
                    params: [i < 4 ? block : other],
                }),
            )

            // Wait until the single admitted push reaches adoptCommittedBlock
            for (let i = 0; i < 50 && adopt.mock.calls.length === 0; i++) {
                await new Promise(r => setTimeout(r, 5))
            }
            expect(adopt).toHaveBeenCalledTimes(1)
            expect(lockSpy).toHaveBeenCalledTimes(1)

            hold.resolve("adopted")
            const replies = await Promise.all(burst)
            // Copies of the block in flight are told it is being processed,
            // so their senders do not retry; another block is busy.
            const processing = replies.filter(r => r.response === "Block is being processed")
            const busy = replies.filter(r => r.result === 503)
            expect(replies[0].result).toBe(200)
            expect(processing).toHaveLength(3)
            expect(busy).toHaveLength(4)
        } finally {
            hold.resolve("adopted")
            lockSpy.mockRestore()
        }
    })

    it("syncs a valid validator push at head + 1", async () => {
        const res = await manageGCRRoutines(VALIDATOR, {
            method: "syncNewBlock",
            params: [makeBlock(11)],
        })
        expect(res.result).toBe(200)
        expect((res.response as any)?.result).toBe(200)
        expect((res.response as any)?.message).toBe("Block synced successfully")
        expect(adopt).toHaveBeenCalledTimes(1)
    })

    it("caps concurrent known-height conflict checks and dedupes by (number, hash)", async () => {
        const gates = [deferred<boolean>(), deferred<boolean>()]
        let active = 0
        let peak = 0
        let calls = 0
        conflictCheck.mockImplementation(async () => {
            const idx = calls++
            active++
            peak = Math.max(peak, active)
            try {
                return await (gates[idx]?.promise ?? Promise.resolve(false))
            } finally {
                active--
            }
        })

        // Same (number, hash) burst: deduped to 1
        const dupA = makeBlock(9, "h8", { content: { previousHash: "h8", timestamp: 100 } })
        const dupChecks = Array.from({ length: 5 }, () =>
            BroadcastManager.checkBlockAtKnownHeight(VALIDATOR, dupA),
        )
        // Distinct (number, hash) burst: capped at 2 total in flight
        const distinct = [
            makeBlock(8, "h7", { content: { previousHash: "h7", timestamp: 101 } }),
            makeBlock(8, "h7", { content: { previousHash: "h7", timestamp: 102 } }),
            makeBlock(9, "h8", { content: { previousHash: "h8", timestamp: 103 } }),
            makeBlock(10, "h9", { content: { previousHash: "h9", timestamp: 104 } }),
        ]
        const moreChecks = distinct.map(b =>
            BroadcastManager.checkBlockAtKnownHeight(VALIDATOR, b),
        )

        for (let i = 0; i < 50 && calls < 2; i++) {
            await new Promise(r => setTimeout(r, 5))
        }
        expect(peak).toBeLessThanOrEqual(2)
        expect(calls).toBe(2)

        gates.forEach(g => g.resolve(false))
        await Promise.all([...dupChecks, ...moreChecks])
        expect(calls).toBe(2)
    })

    it("caps known-height push bursts routed through manageGCRRoutines", async () => {
        const gates = [deferred<boolean>(), deferred<boolean>()]
        let calls = 0
        let active = 0
        let peak = 0
        conflictCheck.mockImplementation(async () => {
            const idx = calls++
            active++
            peak = Math.max(peak, active)
            try {
                return await (gates[idx]?.promise ?? Promise.resolve(false))
            } finally {
                active--
            }
        })

        const burst = Array.from({ length: 10 }, (_, i) =>
            manageGCRRoutines(VALIDATOR, {
                method: "syncNewBlock",
                params: [
                    makeBlock(9, "h8", {
                        content: { previousHash: "h8", timestamp: 200 + i },
                    }),
                ],
            }),
        )
        const replies = await Promise.all(burst)
        expect(replies.every(r => r.result === 200)).toBe(true)

        for (let i = 0; i < 50 && calls < 2; i++) {
            await new Promise(r => setTimeout(r, 5))
        }
        expect(peak).toBeLessThanOrEqual(2)
        expect(calls).toBe(2)

        gates.forEach(g => g.resolve(false))
        await new Promise(r => setTimeout(r, 20))
        expect(calls).toBe(2)
    })

    it("accepts updateSyncData from an eligible validator", async () => {
        const res = await manageGCRRoutines(VALIDATOR, {
            method: "updateSyncData",
            params: ["1:10:h10"],
        })
        expect(res.result).toBe(200)
    })

    it("refuses non-validator syncNewBlock over OmniProtocol handleNodeCall", async () => {
        const { handleNodeCall } = await import(
            "src/libs/omniprotocol/protocol/handlers/control"
        )
        const { encodeNodeCallRequest, decodeNodeCallResponse } = await import(
            "src/libs/omniprotocol/serialization/control"
        )
        const payload = encodeNodeCallRequest({
            method: "gcr_routine",
            params: [{ method: "syncNewBlock", params: [makeBlock(11)] }],
        })

        const outsiderReply = decodeNodeCallResponse(
            (await handleNodeCall({
                message: { payload },
                context: {
                    isAuthenticated: true,
                    peerIdentity: NON_VALIDATOR,
                    remoteAddress: "198.51.100.1",
                },
            } as any)) as Buffer,
        )
        expect(outsiderReply.status).toBe(401)
        expect(adopt).not.toHaveBeenCalled()

        const validatorReply = decodeNodeCallResponse(
            (await handleNodeCall({
                message: { payload },
                context: {
                    isAuthenticated: true,
                    peerIdentity: VALIDATOR,
                    remoteAddress: "198.51.100.2",
                },
            } as any)) as Buffer,
        )
        expect(validatorReply.status).toBe(200)
        expect(adopt).toHaveBeenCalledTimes(1)
    })
})
