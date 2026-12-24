/**
 * A block's peerlist only adds the peers PeerManager accepts: addPeer returns
 * [added, reason], and a refused peer must not be reported as merged.
 */

import { afterEach, describe, expect, it, jest, mock, spyOn } from "bun:test"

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

// Same import order as Sync.verification.test.ts: Sync and PeerManager import
// each other through the chain modules.
await import("../chain")
await import("../gcr/handleGCR")
const { default: PeerManager } = await import("@/libs/peer/PeerManager")
const { default: peerClass } = await import("@/libs/peer/Peer")
const { PEERS_PER_HOST_MAX } = await import("@/libs/peer/peerTableLimits")
const { mergePeerlist } = await import("./Sync")

const listed = (identity: string) => ({
    identity,
    connection: { string: `http://${identity}.example:53550` },
    sync: { status: true, block: 1, block_hash: "h1" },
    status: { online: true, timestamp: 0, ready: true },
    verification: { status: false, message: null, timestamp: null },
})

afterEach(() => {
    mock.restore()
})

describe("mergePeerlist", () => {
    it("reports only the peers PeerManager accepted", async () => {
        const peerman = PeerManager.getInstance()
        spyOn(peerman, "getPeers").mockReturnValue([])
        spyOn(peerman, "addPeer").mockImplementation(((peer: { identity: string }) =>
            peer.identity === "accepted"
                ? [true, ""]
                : [false, "URL already bound to another identity"]) as any)

        const merged = await mergePeerlist({
            content: { peerlist: [listed("accepted"), listed("refused")] },
        } as any)

        expect(merged).toEqual(["accepted"])
    })

    it("enforces the per-host bound and refuses address changes for existing peers", async () => {
        const peerman = PeerManager.getInstance()
        for (const p of peerman.getPeers()) peerman.removeOnlinePeer(p.identity)
        for (const id of Object.keys(peerman.getOfflinePeers())) peerman.removeOfflinePeer(id)
        peerman.resetAddressChanges()

        const existingId = "0x" + "ab".repeat(32)
        const existingUrl = "http://existing.example:53550"
        expect(peerman.addPeer(new peerClass(existingUrl, existingId), true, true)[0]).toBe(true)

        const host = "203.0.113.77"
        const entries = [
            {
                ...listed("0x" + "AB".repeat(32)),
                connection: { string: "http://changed.example:53550" },
            },
            ...Array.from({ length: PEERS_PER_HOST_MAX + 2 }, (_, i) => ({
                ...listed("0x" + (i + 1).toString(16).padStart(64, "0")),
                connection: { string: `http://${host}:${15_000 + i}` },
            })),
        ]

        const merged = await mergePeerlist({
            content: { peerlist: entries },
        } as any)

        expect(peerman.getPeer(existingId)?.connection.string).toBe(existingUrl)
        expect(merged).toHaveLength(PEERS_PER_HOST_MAX)
    })
})
