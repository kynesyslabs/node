export type AdmitResult = "admitted" | "replayed" | "full"

export const DEFAULT_MAX_ENTRIES_PER_SENDER = 128
export const DEFAULT_MAX_SENDERS = 2_048
export const DEFAULT_MAX_RESERVED_ENTRIES_PER_SENDER = 1_024

/**
 * Remembers which authenticated messages have been accepted while their
 * timestamps are still inside the freshness window, so each is accepted once.
 *
 * Replay state is kept per sender key. Each sender tracks its own seen
 * digests, present (`timestamp <= now`) and future (`timestamp > now`) entry
 * heaps, and eviction floor, so entries from one sender never evict another
 * sender's entries or raise another sender's floor, and future-dated entries
 * do not count toward evicting present ones. When a sender exceeds its own
 * entry bound, its earliest entry in that bucket is evicted and raises that
 * sender's floor to that timestamp, refusing anything from that sender at or
 * below it so early eviction never reopens a replay.
 *
 * The number of unreserved sender keys with live records is capped at
 * `maxSenders`. Live records are never dropped; a new unreserved sender is
 * refused ("full") while all unreserved slots hold live records. Reserved
 * senders are admitted regardless of the unreserved sender cap and use the
 * reserved per-sender entry bound.
 *
 * Records expire by timestamp, not by arrival. A per-sender expiry min-heap
 * tracks each sender's earliest live timestamp so expired entries, floors,
 * and sender slots are pruned in timestamp order.
 */
export class ReplayCache {
    private readonly sendersMap = new Map<string, SenderState>()
    /** Earliest live timestamp per sender for O(log n) expiration pruning. */
    private readonly expiryHeap = new MinHeap<SenderExpiry>()
    private unreservedSenders = 0
    private totalEntries = 0
    private seq = 0

    constructor(
        private readonly windowMs: number,
        private readonly maxEntriesPerSender = DEFAULT_MAX_ENTRIES_PER_SENDER,
        private readonly maxSenders = DEFAULT_MAX_SENDERS,
        private readonly maxReservedEntriesPerSender = maxEntriesPerSender,
    ) {}

    get size(): number {
        return this.totalEntries
    }

    get senders(): number {
        return this.sendersMap.size
    }

    /**
     * "admitted" when this message is new and is now recorded; "replayed"
     * when it was seen before or falls under the sender's floor; "full" when
     * an unreserved sender holds no slot and none is free.
     */
    admit(
        identity: string,
        digest: string,
        timestamp: number,
        now = Date.now(),
        reserved = false,
    ): AdmitResult {
        this.prune(now)

        let sender = this.sendersMap.get(identity)
        if (sender) {
            if (reserved && !sender.reserved) {
                sender.reserved = true
                this.unreservedSenders--
            }
            this.promoteFutureEntries(sender, now)
            if (sender.floor !== undefined && timestamp <= sender.floor) {
                return "replayed"
            }
            if (sender.seen.has(digest)) return "replayed"
        } else {
            if (!reserved && this.unreservedSenders >= this.maxSenders) {
                return "full"
            }
            sender = {
                identity,
                reserved,
                seen: new Set<string>(),
                presentHeap: new MinHeap<SenderEntry>(),
                futureHeap: new MinHeap<SenderEntry>(),
                floor: undefined,
                nextExpiry: timestamp,
            }
            this.sendersMap.set(identity, sender)
            if (!reserved) this.unreservedSenders++
            this.pushExpiry(identity, timestamp)
        }

        const entry: SenderEntry = { digest, timestamp, seq: this.seq++ }
        sender.seen.add(digest)
        this.totalEntries++

        const limit = this.entryLimit(sender)
        if (timestamp > now) {
            sender.futureHeap.push(entry)
            while (sender.futureHeap.size > limit) {
                this.evictEarliest(sender, sender.futureHeap)
            }
        } else {
            sender.presentHeap.push(entry)
            while (sender.presentHeap.size > limit) {
                this.evictEarliest(sender, sender.presentHeap)
            }
        }

        if (timestamp < sender.nextExpiry) {
            sender.nextExpiry = timestamp
            this.pushExpiry(identity, timestamp)
        }
        return "admitted"
    }

    private entryLimit(sender: SenderState): number {
        return sender.reserved
            ? this.maxReservedEntriesPerSender
            : this.maxEntriesPerSender
    }

    private prune(now: number): void {
        const cutoff = now - this.windowMs
        for (
            let top = this.expiryHeap.peek();
            top && top.timestamp < cutoff;
            top = this.expiryHeap.peek()
        ) {
            this.expiryHeap.pop()
            const sender = this.sendersMap.get(top.identity)
            if (!sender || top.timestamp !== sender.nextExpiry) continue

            this.pruneSender(sender, cutoff)
            const next = this.earliestTimestamp(sender)
            if (next === undefined) {
                this.removeSender(sender)
            } else {
                sender.nextExpiry = next
                this.pushExpiry(sender.identity, next)
            }
        }
    }

    private pruneSender(sender: SenderState, cutoff: number): void {
        this.pruneHeap(sender, sender.presentHeap, cutoff)
        this.pruneHeap(sender, sender.futureHeap, cutoff)
        if (sender.floor !== undefined && sender.floor < cutoff) {
            sender.floor = undefined
        }
    }

    private pruneHeap(
        sender: SenderState,
        heap: MinHeap<SenderEntry>,
        cutoff: number,
    ): void {
        for (
            let top = heap.peek();
            top && top.timestamp < cutoff;
            top = heap.peek()
        ) {
            heap.pop()
            if (sender.seen.delete(top.digest)) this.totalEntries--
        }
    }

    private promoteFutureEntries(sender: SenderState, now: number): void {
        let promoted = false
        for (
            let top = sender.futureHeap.peek();
            top && top.timestamp <= now;
            top = sender.futureHeap.peek()
        ) {
            sender.futureHeap.pop()
            sender.presentHeap.push(top)
            promoted = true
        }
        if (promoted) {
            const limit = this.entryLimit(sender)
            while (sender.presentHeap.size > limit) {
                this.evictEarliest(sender, sender.presentHeap)
            }
        }
    }

    private evictEarliest(
        sender: SenderState,
        heap: MinHeap<SenderEntry>,
    ): void {
        const entry = heap.pop()
        if (!entry) return
        if (sender.seen.delete(entry.digest)) this.totalEntries--
        if (sender.floor === undefined || entry.timestamp > sender.floor) {
            sender.floor = entry.timestamp
        }
    }

    private earliestTimestamp(sender: SenderState): number | undefined {
        let earliest = sender.floor
        const present = sender.presentHeap.peek()?.timestamp
        if (present !== undefined && (earliest === undefined || present < earliest)) {
            earliest = present
        }
        const future = sender.futureHeap.peek()?.timestamp
        if (future !== undefined && (earliest === undefined || future < earliest)) {
            earliest = future
        }
        return earliest
    }

    private removeSender(sender: SenderState): void {
        if (!sender.reserved) this.unreservedSenders--
        this.sendersMap.delete(sender.identity)
    }

    private pushExpiry(identity: string, timestamp: number): void {
        this.expiryHeap.push({ identity, timestamp, seq: this.seq++ })
        if (this.expiryHeap.size > 2 * this.sendersMap.size + 64) {
            this.expiryHeap.reset(
                [...this.sendersMap.values()].map(sender => ({
                    identity: sender.identity,
                    timestamp: sender.nextExpiry,
                    seq: this.seq++,
                })),
            )
        }
    }
}

interface SenderEntry {
    digest: string
    timestamp: number
    seq: number
}

interface SenderExpiry {
    identity: string
    timestamp: number
    seq: number
}

interface SenderState {
    readonly identity: string
    reserved: boolean
    readonly seen: Set<string>
    readonly presentHeap: MinHeap<SenderEntry>
    readonly futureHeap: MinHeap<SenderEntry>
    floor: number | undefined
    nextExpiry: number
}

/** Binary min-heap by timestamp, ties broken by insertion. */
class MinHeap<T extends { timestamp: number; seq: number }> {
    private items: T[] = []

    get size(): number {
        return this.items.length
    }

    peek(): T | undefined {
        return this.items[0]
    }

    push(item: T): void {
        const items = this.items
        items.push(item)
        let i = items.length - 1
        while (i > 0) {
            const parent = (i - 1) >> 1
            if (!less(items[i], items[parent])) break
            ;[items[i], items[parent]] = [items[parent], items[i]]
            i = parent
        }
    }

    pop(): T | undefined {
        const items = this.items
        const top = items[0]
        const last = items.pop()
        if (items.length > 0 && last !== undefined) {
            items[0] = last
            this.siftDown(0)
        }
        return top
    }

    reset(items: T[]): void {
        this.items = items
        for (let i = (items.length >> 1) - 1; i >= 0; i--) this.siftDown(i)
    }

    private siftDown(i: number): void {
        const items = this.items
        for (;;) {
            const left = 2 * i + 1
            const right = left + 1
            let smallest = i
            if (left < items.length && less(items[left], items[smallest])) smallest = left
            if (right < items.length && less(items[right], items[smallest])) smallest = right
            if (smallest === i) return
            ;[items[i], items[smallest]] = [items[smallest], items[i]]
            i = smallest
        }
    }
}

function less(a: { timestamp: number; seq: number }, b: { timestamp: number; seq: number }): boolean {
    return a.timestamp < b.timestamp || (a.timestamp === b.timestamp && a.seq < b.seq)
}
