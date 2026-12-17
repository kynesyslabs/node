/**
 * A verified hello proves a key, not a seat: only a seed or a validator gets
 * its advertised gossip address dialled.
 */
import { describe, expect, it, mock } from "bun:test"

const SEED = "0x" + "11".repeat(32)
const VALIDATOR = "0x" + "22".repeat(32)
const OUTSIDER = "0x" + "33".repeat(32)
mock.module("src/libs/peer", () => ({
    PeerManager: { getInstance: () => ({ getSeedPeers: () => [{ identity: SEED }] }) },
}))
mock.module("src/libs/consensus/mergePeerEligibility", () => ({
    isMergePeerEligible: async (key: string) => key === VALIDATOR,
}))

const { mayDialGossipOf } = await import("./gossipDialGate")

describe("mayDialGossipOf", () => {
    it("dials seeds and validators only", async () => {
        expect(await mayDialGossipOf(SEED)).toBe(true)
        expect(await mayDialGossipOf(SEED.slice(2).toUpperCase())).toBe(true)
        expect(await mayDialGossipOf(VALIDATOR)).toBe(true)
        expect(await mayDialGossipOf(OUTSIDER)).toBe(false)
        expect(await mayDialGossipOf(undefined)).toBe(false)
    })
})
