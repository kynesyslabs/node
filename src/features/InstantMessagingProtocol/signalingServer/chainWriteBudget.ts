/**
 * Admission for the transactions the signalling server writes for relayed
 * messages. Each one is signed by the node, fee-free, and queued behind the
 * node-wide nonce lock, so a registered client must not be able to make the
 * node write them without bound. A message is admitted only if its sender,
 * its connection's address and the node each have a token, and while fewer
 * than `maxOutstanding` writes are queued or running. Sender IDs are free
 * keys, so the address bucket is the one a client cannot reset.
 *
 * Operator-local only: nothing here feeds block validity or state.
 */

export interface ChainWriteLimits {
    perSenderPerSecond: number
    perSenderBurst: number
    perAddressPerSecond: number
    perAddressBurst: number
    nodePerSecond: number
    nodeBurst: number
    maxOutstanding: number
}

export const IM_CHAIN_WRITE_LIMITS: ChainWriteLimits = {
    perSenderPerSecond: 2,
    perSenderBurst: 10,
    perAddressPerSecond: 4,
    perAddressBurst: 20,
    nodePerSecond: 16,
    nodeBurst: 32,
    maxOutstanding: 16,
}

export const CHAIN_WRITE_BUSY = "Node busy: too many messages, retry shortly"

/** Buckets kept per kind; the least recently used one makes room. */
const MAX_TRACKED = 10_000

interface Bucket {
    tokens: number
    at: number
}

export interface ChainWriteLease {
    /** Frees the outstanding slot. Safe to call more than once. */
    release(): void
}

export class ChainWriteBudget {
    private readonly senders = new Map<string, Bucket>()
    private readonly addresses = new Map<string, Bucket>()
    private node: Bucket
    private outstanding = 0

    constructor(
        private readonly limits: ChainWriteLimits = IM_CHAIN_WRITE_LIMITS,
        private readonly now: () => number = () => performance.now(),
    ) {
        this.node = { tokens: limits.nodeBurst, at: now() }
    }

    /** A lease for one write, or null; nothing is charged on a refusal. */
    admit(senderId: string, address: string): ChainWriteLease | null {
        if (this.outstanding >= this.limits.maxOutstanding) return null
        const t = this.now()
        const l = this.limits
        const sender = this.bucket(this.senders, senderId, l.perSenderBurst, l.perSenderPerSecond, t)
        const addr = this.bucket(this.addresses, address, l.perAddressBurst, l.perAddressPerSecond, t)
        refill(this.node, l.nodeBurst, l.nodePerSecond, t)
        if (sender.tokens < 1 || addr.tokens < 1 || this.node.tokens < 1) return null
        sender.tokens -= 1
        addr.tokens -= 1
        this.node.tokens -= 1
        this.outstanding += 1
        let held = true
        return {
            release: () => {
                if (!held) return
                held = false
                this.outstanding -= 1
            },
        }
    }

    private bucket(map: Map<string, Bucket>, key: string, burst: number, perSecond: number, t: number): Bucket {
        let b = map.get(key)
        if (b) {
            map.delete(key)
            refill(b, burst, perSecond, t)
        } else {
            b = { tokens: burst, at: t }
            if (map.size >= MAX_TRACKED) map.delete(map.keys().next().value as string)
        }
        map.set(key, b)
        return b
    }
}

function refill(b: Bucket, burst: number, perSecond: number, t: number): void {
    b.tokens = Math.min(burst, b.tokens + ((t - b.at) * perSecond) / 1000)
    b.at = t
}
