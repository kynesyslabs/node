// Dedup by confirmed block hash only; unverified variants keep their own message IDs.
export const BLOCKS_TOPIC = "demos/blocks/1"
const MAX_VERIFIED = 2048

function objectDepthVerdict(data, maxDepth, onTooDeep) {
    let i = data[0] === 239 && data[1] === 187 && data[2] === 191 ? 3 : 0
    while (i < data.length && (data[i] === 32 || data[i] === 9 || data[i] === 10 || data[i] === 13)) i++
    if (data[i] !== 123) return "reject"
    let depth = 0
    let inString = false
    let escaped = false
    for (; i < data.length; i++) {
        const byte = data[i]
        if (inString) {
            if (escaped) escaped = false
            else if (byte === 92) escaped = true
            else if (byte === 34) inString = false
        } else if (byte === 34) inString = true
        else if (byte === 123 || byte === 91) {
            if (++depth > maxDepth) {
                onTooDeep?.()
                return "ignore"
            }
        } else if (byte === 125 || byte === 93) depth--
    }
    return "accept"
}

export function txDepthValidator(rawDepth, onTooDeep) {
    const maxDepth = Number(rawDepth)
    if (!Number.isSafeInteger(maxDepth) || maxDepth < 1) {
        throw new Error("Missing or invalid GOSSIP_TX_ENVELOPE_DEPTH")
    }
    return (_peer, msg) => objectDepthVerdict(msg.data, maxDepth, onTooDeep)
}

/**
 * Block messages one peer may relay to us: a burst, then two a second. A peer
 * relays each new block once, so this only binds a peer sending fresh junk
 * blocks, which the node would otherwise parse and hash at no cost to it.
 */
export const SOURCE_BLOCK_BURST = 16
export const SOURCE_BLOCKS_PER_SEC = 2
const MAX_SOURCES = 1024

export class BlockPolicy {
    verified = new Map()
    sources = new Map() // peer -> { tokens, at }, oldest use first

    constructor(now = Date.now, { burst = SOURCE_BLOCK_BURST, perSec = SOURCE_BLOCKS_PER_SEC } = {}) {
        this.now = now
        this.burst = burst
        this.perSec = perSec
    }

    // A token from `peer`'s bucket, or false when it has none left.
    takeFromSource(peer) {
        const key = String(peer)
        const now = this.now()
        const entry = this.sources.get(key) ?? { tokens: this.burst, at: now }
        this.sources.delete(key)
        entry.tokens = Math.min(this.burst, entry.tokens + (Math.max(0, now - entry.at) / 1000) * this.perSec)
        entry.at = now
        this.sources.set(key, entry)
        if (this.sources.size > MAX_SOURCES) this.sources.delete(this.sources.keys().next().value)
        if (entry.tokens < 1) return false
        entry.tokens -= 1
        return true
    }

    // Called only by the trusted local IPC client after the block is stored or applied.
    remember(hash) {
        if (typeof hash !== "string" || !/^[0-9a-f]{64}$/.test(hash)) return
        this.verified.delete(hash)
        this.verified.set(hash, true)
        if (this.verified.size > MAX_VERIFIED) {
            this.verified.delete(this.verified.keys().next().value)
        }
    }

    // Runs after the topic size bound (limits.js), so the parse is bounded.
    validate(peer, msg) {
        if (!this.takeFromSource(peer)) return "ignore"
        if (objectDepthVerdict(msg.data, 64) !== "accept") return "ignore"
        if (this.verified.size > 0) {
            try {
                // Confirmed blocks are deduped by hash.
                const block = JSON.parse(new TextDecoder().decode(msg.data))
                const hash = block?.hash
                if (this.verified.has(hash)) {
                    this.remember(hash)
                    return "ignore"
                }
            } catch {
                // Preserve the application's verdict for malformed new blocks.
            }
        }
        return "accept"
    }
}
