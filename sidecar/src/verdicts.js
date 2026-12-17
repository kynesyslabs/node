// The node's verdict decides what the sidecar forwards; a peer loses score on rejects.

/** How long a held message waits for the node's verdict, at most. */
export const VERDICT_TIMEOUT_MS = 3_000

const RESULTS = new Set(["accept", "reject", "ignore"])

/** Messages held, in gossipsub's cache, for the node's verdict: at most `caps[topic]` per topic. */
export class Verdicts {
    #pending = new Map()
    held = new Map() // counts per topic, and per `${topic} ${source}`
    connected = false // a node is connected and has said hello

    // `report` is gossipsub's reportMessageValidationResult. A throw is logged:
    // out of a timer or a gossipsub event it ends the sidecar.
    constructor(report, caps, timeoutMs = VERDICT_TIMEOUT_MS, log = () => {}) {
        this.report = (id, source, result) => {
            try {
                report(id, source, result)
            } catch (e) {
                log(`reporting ${result} on message ${id} failed: ${e?.message ?? e}`)
            }
        }
        this.caps = caps
        this.timeoutMs = timeoutMs
    }

    // Called with (topic, source, bytes) when the node calls a held message
    // stale: ignored, but its relaying peer pays extra for it.
    onStale = () => {}

    // Holds a message for the node's verdict (true), or answers it `ignore` at
    // once (false). A source holds at most an eighth of the topic's cap, at least 1.
    hold(topic, id, source, bytes = 0) {
        const cap = this.caps[topic] ?? 0, key = `${topic} ${source}`
        const held = this.held.get(topic) ?? 0, mine = this.held.get(key) ?? 0
        if (!this.connected || held >= cap || mine >= Math.max(1, cap >> 3)) {
            this.report(id, source, "ignore")
            return false
        }
        const timer = setTimeout(() => this.settle(id, "ignore"), this.timeoutMs)
        this.#pending.set(id, { topic, key, source, bytes, timer })
        this.held.set(topic, held + 1).set(key, mine + 1)
        return true
    }

    /** The verdict on a held message, once; anything but accept or reject is ignore. */
    settle(id, result, stale = false) {
        const entry = this.#pending.get(id)
        if (!this.#pending.delete(id)) return
        clearTimeout(entry.timer)
        const mine = this.held.get(entry.key) - 1
        this.held.set(entry.topic, this.held.get(entry.topic) - 1)
        mine ? this.held.set(entry.key, mine) : this.held.delete(entry.key)
        const verdict = RESULTS.has(result) ? result : "ignore"
        if (stale && verdict === "ignore") this.onStale(entry.topic, entry.source, entry.bytes)
        this.report(id, entry.source, verdict)
    }

    /** Messages the node has not judged are not forwarded. */
    disconnect() {
        this.connected = false
        for (const id of [...this.#pending.keys()]) this.settle(id, "ignore")
    }
}

/**
 * Gossipsub peer scoring on `topics`. Each message the node answers `reject` (or the
 * size bound refuses) adds 1 to the sender's count on its topic (P4); counts decay by
 * 0.997 a second and score minus the sum of their squares. The protocol penalty (P7)
 * keeps the library default (weight -10, threshold 0, decay 0.2). P1, P2, P3, P3b and
 * IP colocation (P6) carry no weight; P5 is 0. One reject prunes the sender; below -10
 * no gossip, below -50 no publish, below -80 all it sends is dropped: nine the node
 * rejects on one topic, or twenty it rejects within a minute however spread (worst -95).
 */
export function peerScoring(topics) {
    const params = {
        topicWeight: 1,
        timeInMeshWeight: 0,
        firstMessageDeliveriesWeight: 0,
        meshMessageDeliveriesWeight: 0,
        meshFailurePenaltyWeight: 0,
        invalidMessageDeliveriesWeight: -1,
        invalidMessageDeliveriesDecay: 0.997,
    }
    return {
        scoreParams: {
            topics: Object.fromEntries(topics.map((topic) => [topic, { ...params }])),
            IPColocationFactorWeight: 0,
        },
        scoreThresholds: {
            gossipThreshold: -10,
            publishThreshold: -50,
            graylistThreshold: -80,
        },
    }
}

/**
 * Keeps a peer's score record across a reconnect while gossipsub retains it.
 * False, and nothing changed, if `score` has no addPeer or no peerStats Map.
 */
export function keepScoreOnReconnect(score) {
    if (typeof score?.addPeer !== "function" || !(score.peerStats instanceof Map)) return false
    const addPeer = score.addPeer.bind(score)
    score.addPeer = (id) => {
        const stats = score.peerStats.get(id)
        if (stats?.connected !== false) return addPeer(id)
        stats.connected = true
        stats.expire = 0
    }
    return true
}
