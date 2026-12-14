import { describe, expect, it, mock } from "bun:test"

// A signed heights record that names a new URL for a known validator: the
// record is not proof that its key serves there, so the entry keeps its URL
// and the node says hello to the new one; the hello reply moves it.

const quiet = () => undefined
const logger = { default: { info: quiet, warning: quiet, warn: quiet, error: quiet, debug: quiet, custom: quiet, only: quiet } }
mock.module("src/utilities/logger", () => logger)
mock.module("@/utilities/logger", () => logger)
const sharedState = { publicKeyHex: "0x" + "00".repeat(32), lastBlockNumber: 10, exposedUrl: "", subsystems: {} }
mock.module("@/utilities/sharedState", () => ({ getSharedState: sharedState }))
mock.module("src/utilities/sharedState", () => ({ getSharedState: sharedState }))
mock.module("src/config", () => ({
    Config: { getInstance: () => ({ gossip: { enabled: true } }) },
    isLoopbackHost: () => false,
    parseNodeUrl: (url: string) => new URL(url),
}))

const VALIDATOR = "0x" + "a1".repeat(32)
const HELD_URL = "http://validator.example:53550"
const NEW_URL = "http://elsewhere.example:53550"
const held = { identity: VALIDATOR, connection: { string: HELD_URL }, sync: {}, status: {}, gossip: null as unknown }
const added: unknown[] = []
const hellos: Array<{ identity: string; url: string }> = []
class FakePeer {
    connection: { string: string }
    constructor(url: string, readonly identity: string) {
        this.connection = { string: url }
    }
}
mock.module("src/libs/peer", () => ({
    Peer: FakePeer,
    PeerManager: {
        getInstance: () => ({
            getPeer: (key: string) => (key === VALIDATOR ? held : undefined),
            addPeer: (peer: unknown) => {
                added.push(peer)
                return [true, ""]
            },
            updatePeerLastSeen: quiet,
        }),
        sayHelloToPeer: async (peer: FakePeer) => {
            hellos.push({ identity: peer.identity, url: peer.connection.string })
            return "unreachable"
        },
    },
}))
mock.module("src/libs/communications/broadcastManager", () => ({
    BroadcastManager: { handleUpdatePeerSyncData: async () => ({ result: 200 }) },
}))
mock.module("src/libs/peer/identityLiveness", () => ({ reportTwin: quiet, twinSeenWithin: () => false }))
mock.module("src/libs/network/txSubmission", () => ({ retryUnpublishedTxs: async () => undefined }))
mock.module("./records", () => ({ buildHeightsRecord: async () => ({}), isHeightsRecordShape: () => false, isCanonicalPubkey: () => true }))
mock.module("./validators", () => ({
    validateBlockMessage: async () => ({ result: "ignore" }),
    applyingBlocks: new Set<string>(),
    confirmBlock: quiet,
    validateHeightsMessage: async () => ({ result: "ignore" }),
    validateTxMessage: async () => ({ result: "reject" }),
}))
mock.module("src/libs/consensus/stakedSet", () => ({
    isSelfStaked: async () => false,
    onSelfStakeChange: () => quiet,
    getStakedSet: async () => new Set<string>(),
}))
mock.module("./metrics", () => ({
    registerGossipMetrics: quiet,
    countHeightsRecord: quiet,
    countPublishSkipped: quiet,
    setMeshPeersGauge: quiet,
    setReadyGauge: quiet,
    countTxIngest: quiet,
    countSidecarRestart: quiet,
    countSidecarRelaunchFailure: quiet,
    countSidecarRecovered: quiet,
    setSidecarDegradedGauge: quiet,
    countInbound: quiet,
    recordVerdict: quiet,
    countSilenceProbe: quiet,
}))

const { GossipManager } = await import("./GossipManager")

describe("a heights record naming a new URL for a known validator", () => {
    it("keeps the held URL and says hello to the new one", async () => {
        const manager: any = Object.create(GossipManager.prototype)
        manager.helloAttempts = new Map()
        manager.dial = quiet
        await manager.applyHeightsRecord({
            pubkey: VALIDATOR,
            peerId: "peer-1",
            addrs: [],
            seq: 1,
            height: 10,
            headHash: "ab".repeat(32),
            url: NEW_URL,
        })

        expect(held.connection.string).toBe(HELD_URL)
        expect(added).toEqual([])
        expect(hellos).toEqual([{ identity: VALIDATOR, url: NEW_URL }])
    })
})
