import {
    MEMPOOL_MAX_GAPPED_BYTES,
    MEMPOOL_MAX_GAPPED_PER_SENDER,
} from "@/utilities/constants"

/**
 * The last nonce of `account`'s executable chain: the confirmed nonce, then
 * each next nonce that is pending. A tx past it + 1 waits on a nonce nobody
 * has sent, so it cannot apply and never pays.
 */
export function executableChainEnd(confirmedNonce: number, pendingNonces: Iterable<number>): number {
    const pending = new Set(pendingNonces)
    let end = confirmedNonce
    while (pending.has(end + 1)) end++
    return end
}

/**
 * Why `nonce` is not pooled beside `account`'s pending nonces, or null: it
 * is past the end of the executable chain and the sender already holds
 * MEMPOOL_MAX_GAPPED_PER_SENDER such txs.
 */
export function gappedSenderRefusal(
    nonce: number,
    confirmedNonce: number,
    pendingNonces: readonly number[],
): string | null {
    const end = executableChainEnd(confirmedNonce, pendingNonces)
    if (nonce <= end + 1) return null
    const waiting = pendingNonces.filter(n => n > end + 1).length
    if (waiting < MEMPOOL_MAX_GAPPED_PER_SENDER) return null
    return (
        `Nonce ${nonce} waits on nonce ${end + 1}, and this sender already has ` +
        `${MEMPOOL_MAX_GAPPED_PER_SENDER} pending transactions waiting on earlier nonces`
    )
}

type Entry = { bytes: number }

/**
 * The waiting txs this node pooled, by hash, with their bytes. A hash stays
 * until a prune finds it gone from the pool; one whose gap was filled since
 * counts until it leaves, which can only refuse a later waiting tx early.
 * Bounded: an entry is added only while the total is under
 * MEMPOOL_MAX_GAPPED_BYTES.
 */
export class GappedTxs {
    private readonly entries = new Map<string, Entry>()
    private total = 0

    constructor(private readonly maxBytes = MEMPOOL_MAX_GAPPED_BYTES) {}

    has(hash: string): boolean {
        return this.entries.has(hash)
    }

    get bytes(): number {
        return this.total
    }

    get hashes(): string[] {
        return [...this.entries.keys()]
    }

    /**
     * Why a waiting tx of `bytes` is not pooled, or null. Over the budget,
     * the hashes no longer pooled (`stillPooled` answers which are) are
     * dropped first.
     */
    async refusal(
        bytes: number,
        stillPooled: (hashes: string[]) => Promise<Set<string>>,
    ): Promise<string | null> {
        if (this.total + bytes <= this.maxBytes) return null
        const pooled = await stillPooled(this.hashes)
        for (const hash of this.hashes) {
            if (!pooled.has(hash)) this.forget(hash)
        }
        if (this.total + bytes <= this.maxBytes) return null
        return (
            `The pool holds its limit of ${this.maxBytes} bytes of transactions ` +
            "waiting on earlier nonces; send the earlier nonces first"
        )
    }

    note(hash: string, bytes: number): void {
        if (this.entries.has(hash)) return
        this.entries.set(hash, { bytes })
        this.total += bytes
    }

    forget(hash: string): void {
        const entry = this.entries.get(hash)
        if (!entry) return
        this.entries.delete(hash)
        this.total -= entry.bytes
    }

    clear(): void {
        this.entries.clear()
        this.total = 0
    }
}
