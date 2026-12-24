// Dedup by confirmed block hash only; unverified variants keep their own message IDs.
export const BLOCKS_TOPIC = "demos/blocks/1"
export const PRECOMMITS_TOPIC = "demos/precommits/1"
const MAX_VERIFIED = 2048
const PRECOMMIT_MAX_DEPTH = 1
const PRECOMMIT_HASH_MAX_LENGTH = 128
const PRECOMMIT_SIGNER_MAX_LENGTH = 256
const PRECOMMIT_SIGNATURE_MAX_LENGTH = 10 * 1024
const PRECOMMIT_MAX_JSON_OVERHEAD = 64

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

/**
 * The block hash the message names in its top-level "hash" member (the last
 * one, as JSON.parse keeps), when it is 64 lowercase hex, or null. One pass
 * that skips string contents and nested values; escapes in the name or the
 * value make it null, which only skips the dedup (the node still judges).
 */
export function topLevelHash(data) {
    let depth = 0
    let found = null
    let expectKey = false
    let pendingKey = null
    for (let i = 0; i < data.length; i++) {
        const byte = data[i]
        if (byte === 34) {
            let end = i + 1
            let escaped = false
            while (end < data.length && data[end] !== 34) {
                if (data[end] === 92) {
                    escaped = true
                    end++
                }
                end++
            }
            if (end >= data.length) return null
            if (depth === 1) {
                const text = escaped ? null : new TextDecoder().decode(data.subarray(i + 1, end))
                if (expectKey) {
                    // An escaped name may spell "hash": no hash can be told.
                    if (text === null) return null
                    pendingKey = text
                    expectKey = false
                } else if (pendingKey === "hash") {
                    found = text !== null && /^[0-9a-f]{64}$/.test(text) ? text : null
                    pendingKey = null
                } else {
                    pendingKey = null
                }
            }
            i = end
        } else if (byte === 123 || byte === 91) {
            if (depth === 1) {
                if (pendingKey === "hash") found = null
                pendingKey = null
            }
            depth++
            if (depth === 1) expectKey = byte === 123
        } else if (byte === 125 || byte === 93) {
            depth--
        } else if (depth === 1 && byte === 44) {
            expectKey = true
            if (pendingKey === "hash") found = null
            pendingKey = null
        }
    }
    return found
}

export function txDepthValidator(rawDepth, onTooDeep) {
    const maxDepth = Number(rawDepth)
    if (!Number.isSafeInteger(maxDepth) || maxDepth < 1) {
        throw new Error("Missing or invalid GOSSIP_TX_ENVELOPE_DEPTH")
    }
    return (_peer, msg) => objectDepthVerdict(msg.data, maxDepth, onTooDeep)
}

/**
 * Shallow shape check for precommit messages: flat JSON object with the five
 * precommit fields, bounded field lengths, and bounded JSON overhead.
 */
export function validatePrecommitShape(_peer, msg) {
    const data = msg?.data
    if (!(data instanceof Uint8Array) || data.length === 0) return "reject"
    if (objectDepthVerdict(data, PRECOMMIT_MAX_DEPTH) !== "accept") return "reject"
    let r
    try {
        r = JSON.parse(new TextDecoder().decode(data))
    } catch {
        return "reject"
    }
    if (typeof r !== "object" || r === null || Array.isArray(r) || Object.keys(r).length !== 5) {
        return "reject"
    }
    const valid =
        Object.hasOwn(r, "height") && Number.isSafeInteger(r.height) && r.height >= 1 &&
        Object.hasOwn(r, "round") && Number.isSafeInteger(r.round) && r.round >= 1 &&
        Object.hasOwn(r, "hash") && typeof r.hash === "string" && r.hash.length > 0 && r.hash.length <= PRECOMMIT_HASH_MAX_LENGTH &&
        Object.hasOwn(r, "signer") && typeof r.signer === "string" && r.signer.length > 0 && r.signer.length <= PRECOMMIT_SIGNER_MAX_LENGTH &&
        Object.hasOwn(r, "signature") && typeof r.signature === "string" && r.signature.length > 0 && r.signature.length <= PRECOMMIT_SIGNATURE_MAX_LENGTH
    if (!valid) return "reject"
    if (data.length > Buffer.byteLength(JSON.stringify(r)) + PRECOMMIT_MAX_JSON_OVERHEAD) return "reject"
    return "accept"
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
            // Confirmed blocks are deduped by hash, read without parsing the
            // message: a flat object of many short members costs JSON.parse
            // about 100 ms a MiB, paid here before the node ever sees it.
            const hash = topLevelHash(msg.data)
            if (hash !== null && this.verified.has(hash)) {
                this.remember(hash)
                return "ignore"
            }
        }
        return "accept"
    }
}
