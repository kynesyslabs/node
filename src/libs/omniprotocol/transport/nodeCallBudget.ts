import ipaddr from "ipaddr.js"
import {
    UNSIGNED_NODE_CALL_CONNECTION_BYTES,
    UNSIGNED_NODE_CALL_IP_BYTES,
    UNSIGNED_NODE_CALL_IP_WINDOW_MS,
    UNSIGNED_NODE_CALL_TRACKED_IPS,
} from "../constants"

/** Group IPv6 sources by /64 so address rotation cannot refresh the burst. */
function budgetIpKey(ip: string): string {
    try {
        const address = ipaddr.process(ip)
        if (address.kind() === "ipv4") return ip.includes(":") ? address.toString() : ip
        return `v6:${address.toByteArray().slice(0, 8).map(byte => byte.toString(16).padStart(2, "0")).join("")}`
    } catch {
        return ip
    }
}

/** Refills continuously; an idle bucket never gains more than one full budget. */
export class ByteTokenBucket {
    private tokens: number
    private lastRefill: number | null = null

    constructor(private readonly capacity: number) {
        this.tokens = capacity
    }

    available(now: number): number {
        if (this.lastRefill !== null) {
            this.tokens = Math.min(this.capacity, this.tokens +
                Math.max(0, now - this.lastRefill) * this.capacity / UNSIGNED_NODE_CALL_IP_WINDOW_MS)
        }
        this.lastRefill = now
        return this.tokens
    }

    consume(bytes: number): void {
        this.tokens -= bytes
    }
}

/** Counts announced NODE_CALL payload bytes from untrusted connections. */
export class NodeCallBudget {
    private readonly ips = new Map<string, { bucket: ByteTokenBucket; lastSeen: number }>()

    reset(): void {
        this.ips.clear()
    }

    accept(ip: string, connection: ByteTokenBucket, bytes: number, now = Date.now()): boolean {
        const key = budgetIpKey(ip)
        let entry = this.ips.get(key)
        if (!entry) {
            if (this.ips.size >= UNSIGNED_NODE_CALL_TRACKED_IPS) {
                for (const [key, value] of this.ips) {
                    if (now - value.lastSeen >= UNSIGNED_NODE_CALL_IP_WINDOW_MS) this.ips.delete(key)
                }
            }
            if (this.ips.size >= UNSIGNED_NODE_CALL_TRACKED_IPS) return false
            entry = { bucket: new ByteTokenBucket(UNSIGNED_NODE_CALL_IP_BYTES), lastSeen: now }
            this.ips.set(key, entry)
        }
        entry.lastSeen = now
        if (bytes > connection.available(now) || bytes > entry.bucket.available(now)) return false
        connection.consume(bytes)
        entry.bucket.consume(bytes)
        return true
    }

    retryAfterMs(ip: string, connection: ByteTokenBucket, bytes: number, now = Date.now()): number {
        const source = this.ips.get(budgetIpKey(ip))?.bucket
        if (!source) return UNSIGNED_NODE_CALL_IP_WINDOW_MS
        const shortfall = Math.max(bytes - connection.available(now), bytes - source.available(now))
        return Math.max(50, Math.min(UNSIGNED_NODE_CALL_IP_WINDOW_MS,
            Math.ceil(shortfall * UNSIGNED_NODE_CALL_IP_WINDOW_MS / UNSIGNED_NODE_CALL_IP_BYTES)))
    }
}

export const newNodeCallConnectionBucket = () => new ByteTokenBucket(UNSIGNED_NODE_CALL_CONNECTION_BYTES)

export const nodeCallBudget = new NodeCallBudget()
