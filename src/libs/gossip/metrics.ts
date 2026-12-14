import { getMetricsService } from "src/features/metrics/MetricsService"

let registered = false

export function registerGossipMetrics() {
    if (registered) return
    registered = true
    const m = getMetricsService()
    m.createGauge("gossip_ready", "Gossip layer ready (1) or not (0)", [])
    m.createGauge("gossip_mesh_peers", "Gossipsub subscribers per topic", [
        "topic",
    ])
    m.createHistogram(
        "gossip_block_first_seen_ms",
        "Delay between block timestamp and first local delivery",
        ["source"],
        [100, 250, 500, 1000, 2500, 5000, 10000],
    )
    m.createCounter(
        "gossip_validator_verdicts_total",
        "Topic validator verdicts",
        ["topic", "verdict"],
    )
    m.createCounter(
        "gossip_publish_skipped_total",
        "Publishes skipped because gossip was not ready",
        ["reason"],
    )
    m.createCounter(
        "gossip_heights_records_total",
        "Heights records processed",
        ["result"],
    )
    m.createCounter(
        "gossip_tx_ingest_total",
        "Gossiped transactions handed to the mempool",
        ["result"],
    )
    m.createCounter(
        "gossip_tx_rate_limited_total",
        "Gossiped transactions dropped by rate limiting",
        ["reason"],
    )
    m.createCounter(
        "gossip_sidecar_restarts_total",
        "Sidecar restarts by fault reason",
        ["reason"],
    )
    m.createCounter(
        "gossip_sidecar_relaunch_failures_total",
        "Sidecar launch attempts that failed and were scheduled for retry",
        [],
    )
    m.createCounter(
        "gossip_sidecar_recoveries_total",
        "Sidecar recoveries that ended with a sidecar up again",
        [],
    )
    m.createGauge(
        "gossip_sidecar_degraded",
        "1 while the sidecar is down and being relaunched (node runs on HTTP only)",
        [],
    )
    m.createCounter(
        "gossip_inbound_total",
        "Messages received from the mesh per topic",
        ["topic"],
    )
    m.createCounter(
        "gossip_silence_probe_total",
        "Outcomes of the HTTP cross-check run during gossip silence",
        ["result"],
    )
    m.createCounter(
        "self_identity_seen_total",
        "Messages from another process using this node's identity",
        ["source"],
    )
}

export function recordVerdict(
    topic: "heights" | "blocks" | "txs" | "precommits",
    verdict: "accept" | "reject" | "ignore" | "depth_refusal",
    count = 1,
) {
    try {
        getMetricsService().incrementCounter("gossip_validator_verdicts_total", {
            topic,
            verdict,
        }, count)
    } catch {
        // metrics must never break the message path
    }
}

export function setReadyGauge(ready: boolean) {
    try {
        getMetricsService().setGauge("gossip_ready", ready ? 1 : 0)
    } catch {
        /* ignore */
    }
}

export function setMeshPeersGauge(topic: string, count: number) {
    try {
        getMetricsService().setGauge("gossip_mesh_peers", count, { topic })
    } catch {
        /* ignore */
    }
}

export function countPublishSkipped(reason: string) {
    try {
        getMetricsService().incrementCounter("gossip_publish_skipped_total", {
            reason,
        })
    } catch {
        /* ignore */
    }
}

export function countHeightsRecord(result: string) {
    try {
        getMetricsService().incrementCounter("gossip_heights_records_total", {
            result,
        })
    } catch {
        /* ignore */
    }
}

export function observeBlockFirstSeen(source: "gossip" | "http", delayMs: number) {
    try {
        getMetricsService().observeHistogram(
            "gossip_block_first_seen_ms",
            delayMs,
            { source },
        )
    } catch {
        /* ignore */
    }
}

export function countTxIngest(result: string) {
    try {
        getMetricsService().incrementCounter("gossip_tx_ingest_total", {
            result,
        })
    } catch {
        /* ignore */
    }
}

export function countTxRateLimited(reason: string) {
    try {
        getMetricsService().incrementCounter("gossip_tx_rate_limited_total", {
            reason,
        })
    } catch {
        /* ignore */
    }
}

export function countSidecarRestart(reason: string) {
    try {
        getMetricsService().incrementCounter("gossip_sidecar_restarts_total", {
            reason,
        })
    } catch {
        /* ignore */
    }
}

export function countSidecarRelaunchFailure() {
    try {
        getMetricsService().incrementCounter(
            "gossip_sidecar_relaunch_failures_total",
            {},
        )
    } catch {
        /* ignore */
    }
}

export function countSidecarRecovered() {
    try {
        getMetricsService().incrementCounter("gossip_sidecar_recoveries_total", {})
    } catch {
        /* ignore */
    }
}

export function setSidecarDegradedGauge(degraded: boolean) {
    try {
        getMetricsService().setGauge("gossip_sidecar_degraded", degraded ? 1 : 0)
    } catch {
        /* ignore */
    }
}

export function countInbound(topic: string, n: number) {
    if (n <= 0) return
    try {
        getMetricsService().incrementCounter("gossip_inbound_total", { topic }, n)
    } catch {
        /* ignore */
    }
}

export function countSilenceProbe(result: string) {
    try {
        getMetricsService().incrementCounter("gossip_silence_probe_total", {
            result,
        })
    } catch {
        /* ignore */
    }
}

export function countSelfIdentitySeen(source: string) {
    try {
        getMetricsService().incrementCounter("self_identity_seen_total", {
            source,
        })
    } catch {
        /* ignore */
    }
}
