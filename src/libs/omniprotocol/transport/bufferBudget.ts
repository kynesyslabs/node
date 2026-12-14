import {
    OMNI_BUFFER_BUDGET_BYTES,
    OMNI_BUFFER_BUDGET_PER_IP_BYTES,
    OMNI_PARTIAL_FRAME_MIN_BYTES_PER_SECOND,
    OMNI_PARTIAL_FRAME_MIN_MS,
    OMNI_UNSENT_BUDGET_BYTES,
    OMNI_UNSENT_BUDGET_PER_IP_BYTES,
} from "../constants"

/**
 * Bytes Omni connections hold in partial frames, node-wide and per source
 * IP. Each connection reports what it holds after every read; the budget
 * says whether the node or that IP is past its limit.
 */
export class BufferBudget {
    private total = 0
    private readonly perIp = new Map<string, number>()

    constructor(
        readonly nodeLimit: number,
        readonly ipLimit: number,
    ) {}

    /**
     * Move one connection from `ip` from holding `previous` bytes to `bytes`.
     * Returns true when the node or the IP is now past its budget.
     */
    update(ip: string, previous: number, bytes: number): boolean {
        const delta = bytes - previous
        this.total = Math.max(0, this.total + delta)
        const held = Math.max(0, (this.perIp.get(ip) ?? 0) + delta)
        if (held === 0) this.perIp.delete(ip)
        else this.perIp.set(ip, held)
        return this.total > this.nodeLimit || held > this.ipLimit
    }

    heldBy(ip: string): number {
        return this.perIp.get(ip) ?? 0
    }

    heldTotal(): number {
        return this.total
    }
}

export const omniBufferBudget = new BufferBudget(
    OMNI_BUFFER_BUDGET_BYTES,
    OMNI_BUFFER_BUDGET_PER_IP_BYTES,
)

/** Reply bytes Omni connections have written but the kernel has not sent. */
export const omniUnsentBudget = new BufferBudget(
    OMNI_UNSENT_BUDGET_BYTES,
    OMNI_UNSENT_BUDGET_PER_IP_BYTES,
)

/** How long a frame of `frameBytes` may take to arrive once it has started. */
export function partialFrameDeadlineMs(frameBytes: number): number {
    return Math.max(
        OMNI_PARTIAL_FRAME_MIN_MS,
        Math.ceil((frameBytes / OMNI_PARTIAL_FRAME_MIN_BYTES_PER_SECOND) * 1000),
    )
}
