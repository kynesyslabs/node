import { expect, it, spyOn } from "bun:test"
import { MetricsCollector } from "./MetricsCollector"
import { MetricsService } from "./MetricsService"

it("reports only current peer_info labels on each collection", async () => {
    const peer = {
        identity: "0123456789abcdef",
        connection: { string: "http://node.example" },
    }
    const peers = [peer]
    let online = true
    const manager = {
        getOnlinePeers: async () => (online ? peers : []),
        getOfflinePeers: () => ({}),
        getAll: () => peers,
    }

    const service = MetricsService.getInstance({ enabled: true })
    const collector = MetricsCollector.getInstance() as unknown as {
        registerAdditionalMetrics(): void
        collectPeerMetrics(): Promise<void>
    }
    collector.registerAdditionalMetrics()
    const gauge = service.getRegistry().getSingleMetric("demos_peer_info")!

    // Initialize GCR before loading PeerManager to avoid a circular import.
    await import("@/libs/blockchain/gcr/gcr")
    const peerModule = await import("@/libs/peer/PeerManager")
    const getInstance = spyOn(peerModule.default, "getInstance").mockReturnValue(
        manager as unknown as import("@/libs/peer/PeerManager").default,
    )
    try {
        await collector.collectPeerMetrics()
        for (let i = 1; i <= 100; i++) {
            peer.connection.string = `http://node.example:${i}`
            await collector.collectPeerMetrics()
        }
        expect((await gauge.get()).values).toHaveLength(1)

        online = false
        await collector.collectPeerMetrics()
        expect((await gauge.get()).values).toMatchObject([
            {
                labels: {
                    peer_id: peer.identity,
                    url: peer.connection.string,
                    status: "offline",
                },
                value: 1,
            },
        ])

        peers.pop()
        await collector.collectPeerMetrics()
        expect((await gauge.get()).values).toHaveLength(0)
    } finally {
        getInstance.mockRestore()
    }
})
