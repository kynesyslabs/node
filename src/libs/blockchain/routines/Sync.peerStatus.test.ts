/**
 * The round start waits for peers to reach our tip. Their heights are
 * self-reported, so once a quorum holds the tip one late peer costs at most
 * a short grace, not the whole timeout.
 */

import { afterEach, beforeAll, describe, expect, it, jest, mock, spyOn } from "bun:test"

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

// Same import order as Sync.verification.test.ts: Sync and PeerManager import
// each other through the chain modules.
await import("../chain")
await import("../gcr/handleGCR")
const { default: PeerManager } = await import("@/libs/peer/PeerManager")
const { getSharedState } = await import("@/utilities/sharedState")
const { waitForPeerStatus } = await import("./Sync")

const TIP = 50
const TIP_HASH = "tip-hash"

function peer(identity: string, block: number, hash = TIP_HASH) {
    return {
        identity,
        status: { online: true },
        sync: { status: false, block, block_hash: hash },
    }
}

beforeAll(() => {
    if (!getSharedState.hasShardSize) getSharedState.setShardSizeFromGenesis(4)
})

afterEach(() => {
    mock.restore()
})

function withPeers(peers: unknown[]) {
    getSharedState.lastBlockNumber = TIP
    getSharedState.lastBlockHash = TIP_HASH
    spyOn(PeerManager.getInstance(), "getPeers").mockImplementation(() => peers as never)
}

describe("waitForPeerStatus", () => {
    it("returns at once when every awaited peer holds our tip", async () => {
        withPeers([peer("a", TIP), peer("b", TIP), peer("c", TIP)])
        const started = Date.now()
        expect(await waitForPeerStatus(false)).toBe(true)
        expect(Date.now() - started).toBeLessThan(500)
    })

    it("stops waiting for one lagging peer shortly after a quorum holds the tip", async () => {
        // shardSize 4: a quorum of 3 is us and two others
        withPeers([peer("a", TIP), peer("b", TIP), peer("late", TIP - 1)])
        const started = Date.now()
        expect(await waitForPeerStatus(false)).toBe(true)
        const waited = Date.now() - started
        expect(waited).toBeGreaterThanOrEqual(1_000)
        expect(waited).toBeLessThan(5_000)
    })

    it("aborts the round when a peer is ahead", async () => {
        withPeers([peer("a", TIP), { ...peer("b", TIP + 1), sync: { status: true, block: TIP + 1, block_hash: "x" } }])
        expect(await waitForPeerStatus(false)).toBe(false)
    })
})
