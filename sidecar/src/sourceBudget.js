/**
 * Messages and bytes one directly connected peer may hand us on a topic
 * before the node sees them: token buckets refilled per second, a burst on
 * top. Keyed by the propagation source, which a sender cannot mint the way
 * it mints message authors.
 */
const MAX_SOURCES = 1024

export class SourceBudget {
    sources = new Map() // peer -> { messages, bytes, at }, oldest use first

    constructor({ messagesPerSec, messageBurst, bytesPerSec, byteBurst }, now = Date.now) {
        this.spec = { messagesPerSec, messageBurst, bytesPerSec, byteBurst }
        this.now = now
    }

    /** Charges one message of `bytes` to `peer`; false, charging nothing, when it has not that much left. */
    take(peer, bytes) {
        const entry = this.#refilled(peer)
        if (entry.messages < 1 || entry.bytes < bytes) return false
        entry.messages -= 1
        entry.bytes -= bytes
        return true
    }

    /**
     * Takes `bytes` from `peer` after the fact, into debt down to one burst, so
     * a peer that keeps sending what the node ignores waits for the refill.
     */
    drain(peer, bytes) {
        const entry = this.#refilled(peer)
        entry.bytes = Math.max(-this.spec.byteBurst, entry.bytes - bytes)
    }

    #refilled(peer) {
        const key = String(peer)
        const now = this.now()
        const { messagesPerSec, messageBurst, bytesPerSec, byteBurst } = this.spec
        const entry = this.sources.get(key) ?? { messages: messageBurst, bytes: byteBurst, at: now }
        this.sources.delete(key)
        const elapsed = Math.max(0, now - entry.at) / 1000
        entry.messages = Math.min(messageBurst, entry.messages + elapsed * messagesPerSec)
        entry.bytes = Math.min(byteBurst, entry.bytes + elapsed * bytesPerSec)
        entry.at = now
        this.sources.set(key, entry)
        if (this.sources.size > MAX_SOURCES) this.sources.delete(this.sources.keys().next().value)
        return entry
    }
}

/**
 * Per relaying peer on the transaction topic: the node's per-origin rates
 * (src/libs/gossip/topics.ts, TXS_ORIGIN_*) with a smaller byte burst, so one
 * peer cannot keep the node parsing near-limit messages.
 */
/**
 * What a transaction message the node ignored as stale (its reference block
 * outside the node's window) costs its relaying peer on top of its size. An
 * honest relay sends few, and only while the node lags; a peer sending
 * nothing else gets a fifth of the byte rate.
 */
export const TX_STALE_PENALTY = 4

export const TX_SOURCE_BUDGET = {
    messagesPerSec: 200,
    messageBurst: 1000,
    bytesPerSec: 5 * 1024 * 1024,
    byteBurst: 16 * 1024 * 1024,
}
