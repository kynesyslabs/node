import { RPCResponse } from "@kynesyslabs/demosdk/types"
import { withCallerPageCap } from "src/libs/blockchain/readPage"

// The shape finalityShared's refusal gives; importing it from there would
// load the chain modules into the handler registry's import cycle.
export const BUSY: RPCResponse = {
    result: 503,
    response: { error: "busy", retryAfterSeconds: 1 },
    extra: { reason: "busy" },
    require_reply: false,
}

/**
 * A node-wide limit on replies of one kind being built at once. Anonymous
 * callers can ask for segments and proofs as often as the per-IP POST quota
 * allows, and each holds megabytes while it is built; past the limit a call
 * is answered 503 busy at once.
 */
export class InFlightCap {
    private running = 0

    constructor(readonly max: number) {}

    async run(work: () => Promise<RPCResponse>): Promise<RPCResponse> {
        if (this.running >= this.max) {
            return { ...BUSY }
        }
        this.running++
        try {
            return await work()
        } finally {
            this.running--
        }
    }
}

/**
 * In-flight limits per caller and node-wide, for replies of megabytes each.
 * A caller is its authenticated key, else its address; a validator is a
 * caller like any other, so one validator's burst cannot hold the memory of
 * many replies at once. A call past a limit waits its turn (a waiting call
 * holds no reply), so a node reading us from several routines at once is
 * served in order; past the waiting room, or after `waitMs`, it is answered
 * 503 busy.
 */
export class KeyedInFlightCap {
    private sharedRunning = 0
    private sharedWaiting = 0
    private running = 0
    private readonly byKey = new Map<string, number>()
    private readonly waiting: Array<{ key: string; go: () => void }> = []
    private readonly waitingByKey = new Map<string, number>()

    constructor(
        readonly perKey: number,
        readonly max: number,
        readonly waitPerKey: number,
        readonly waitMax: number,
        readonly waitMs: number,
        private readonly sharedLimits?: { active: number; waiting: number },
    ) {}

    private limitsFor(key: string) {
        return key.startsWith("trusted:") ? undefined : this.sharedLimits
    }

    private fits(key: string): boolean {
        const limits = this.limitsFor(key)
        if (limits && this.sharedRunning >= limits.active) {
            return false
        }
        return this.running < this.max && (this.byKey.get(key) ?? 0) < this.perKey
    }

    private take(key: string): void {
        this.running++
        if (this.limitsFor(key)) this.sharedRunning++
        this.byKey.set(key, (this.byKey.get(key) ?? 0) + 1)
    }

    private release(key: string): void {
        this.running--
        if (this.limitsFor(key)) this.sharedRunning--
        const left = (this.byKey.get(key) ?? 1) - 1
        if (left > 0) this.byKey.set(key, left)
        else this.byKey.delete(key)
        // Wake the first waiter that now fits, in arrival order
        const next = this.waiting.findIndex(w => this.fits(w.key))
        if (next >= 0) this.waiting.splice(next, 1)[0].go()
    }

    private async turn(key: string): Promise<boolean> {
        if (this.fits(key)) {
            this.take(key)
            return true
        }
        const queued = this.waitingByKey.get(key) ?? 0
        if (this.waiting.length >= this.waitMax || queued >= this.waitPerKey) {
            return false
        }
        const limits = this.limitsFor(key)
        if (limits && this.sharedWaiting >= limits.waiting) return false
        if (limits) this.sharedWaiting++
        this.waitingByKey.set(key, queued + 1)
        try {
            return await new Promise<boolean>(resolve => {
                const entry = {
                    key,
                    go: () => {
                        clearTimeout(timer)
                        this.take(key)
                        resolve(true)
                    },
                }
                const timer = setTimeout(() => {
                    const at = this.waiting.indexOf(entry)
                    if (at >= 0) this.waiting.splice(at, 1)
                    resolve(false)
                }, this.waitMs)
                this.waiting.push(entry)
            })
        } finally {
            if (limits) this.sharedWaiting--
            const left = (this.waitingByKey.get(key) ?? 1) - 1
            if (left > 0) this.waitingByKey.set(key, left)
            else this.waitingByKey.delete(key)
        }
    }

    async run(key: string, work: () => Promise<RPCResponse>): Promise<RPCResponse> {
        if (!(await this.turn(key))) return { ...BUSY }
        try {
            return await work()
        } finally {
            this.release(key)
        }
    }
}

/** The caller a keyed cap counts: the proven sender, else the address. */
export function callerKey(sender: string, clientIP?: string): string {
    return sender ? `key:${sender.toLowerCase().replace(/^0x/, "")}` : `ip:${clientIP ?? "unknown"}`
}

/**
 * Shared by getBlocks, Omni block pages, getTransactions, getTxsByHashes,
 * RPC block, header, previous-hash and block transaction lookups, and the
 * get_last_block and get_block_by_number MCP tools, getTransactionHistory
 * and getMempool. Each page is capped at READ_PAGE_MAX_BYTES or
 * TX_REPLY_MAX_BYTES, and at PUBLIC_READ_PAGE_MAX_BYTES for a caller other
 * than a validator. Two per caller and 16 in all
 * bound what they hold to about 200 MiB; up to 8 more per caller wait up to
 * 10 s for their turn. Four of the slots are kept for validators.
 */
/** A keyed cap whose reads run under the caller's page byte cap (withCallerPageCap). */
export class PageReadCap extends KeyedInFlightCap {
    override run(key: string, work: () => Promise<RPCResponse>): Promise<RPCResponse> {
        return super.run(key, () => withCallerPageCap(key, work))
    }
}

export const pageReads = new PageReadCap(2, 16, 8, 256, 10_000, {
    // Callers other than validators (keys from trustedCallerKey) share 12
    // active slots, so outsiders holding them cannot stall block sync.
    active: 12,
    waiting: 192,
})

/** Keep subnet and account history reads from occupying block sync slots. */
export const l2psHistoryReads = new PageReadCap(2, 8, 8, 256, 10_000, {
    // Only trusted peers (including validators) use the trusted: prefix. IP callers and
    // other signing keys share six active slots and 192 waiting positions,
    // leaving two active slots and 64 waiting positions for trusted peers.
    active: 6,
    waiting: 192,
})

/** Keep atomic Work status and receipt reads bounded per caller and node-wide. */
export const atomicWorkReads = new KeyedInFlightCap(2, 8, 4, 64, 10_000)

/** getBlockSegment: up to 8 MiB of block content each. */
export const segmentBuilds = new InFlightCap(4)
/**
 * getTransactionProof: a block's result leaves each, read once per block and
 * then held. Two per caller; callers other than validators share six slots.
 */
export const transactionProofBuilds = new KeyedInFlightCap(2, 8, 4, 64, 10_000, {
    active: 6,
    waiting: 48,
})
