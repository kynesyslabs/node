/** Pure liveness judgement for the gossip sidecar, evaluated once per heights tick. */

export const STATS_STALE_MS = 5_000
/** Stale stats are judged even on a late tick once they are this old. */
export const STATS_STALE_HARD_CAP_MS = 15_000
export const TICK_LATE_TOLERANCE_MS = 2_000
/** Every staked node publishes heights each second; this long with nothing inbound is silence. */
export const INBOUND_SILENCE_MS = 10_000

export type SidecarHealthVerdict =
    | { kind: "ok" }
    | { kind: "deferred"; reason: "late_tick" }
    | { kind: "fault"; reason: "stats_stalled" | "stats_stalled_hard" }
    | { kind: "silent" }

export interface SidecarHealthInputs {
    now: number
    /** Milliseconds this tick fired after its scheduled time. */
    tickLateMs: number
    lastStatsAt: number
    lastInboundAt: number
    /** Subscribers on the heights topic from the latest stats. */
    heightsSubscribers: number
    /** True when the child process has already exited. */
    processExited: boolean
}

export function judgeSidecarHealth(
    input: SidecarHealthInputs,
): SidecarHealthVerdict {
    if (input.processExited) return { kind: "ok" }

    const staleMs = input.now - input.lastStatsAt
    if (staleMs > STATS_STALE_HARD_CAP_MS) {
        return { kind: "fault", reason: "stats_stalled_hard" }
    }
    if (staleMs > STATS_STALE_MS) {
        if (input.tickLateMs > TICK_LATE_TOLERANCE_MS) {
            return { kind: "deferred", reason: "late_tick" }
        }
        return { kind: "fault", reason: "stats_stalled" }
    }

    if (
        input.heightsSubscribers >= 1 &&
        input.now - input.lastInboundAt > INBOUND_SILENCE_MS &&
        input.tickLateMs <= TICK_LATE_TOLERANCE_MS
    ) {
        return { kind: "silent" }
    }
    return { kind: "ok" }
}

/** Whether to dial known peers again: the sidecar holds no connection and the last attempt is old enough. */
export function shouldRedial(input: {
    now: number
    connections: number | undefined
    lastRedialAt: number
}): boolean {
    return input.connections === 0 && input.now - input.lastRedialAt >= INBOUND_SILENCE_MS
}

/** Sliding-window restart budget: the restart that exceeds it is refused. */
export class RestartBudget {
    private readonly stamps: number[] = []
    constructor(
        private readonly max: number,
        private readonly windowMs: number,
    ) {}

    /** Record a restart; returns false when the budget is exhausted. */
    take(now: number): boolean {
        while (this.stamps.length > 0 && now - this.stamps[0] > this.windowMs) {
            this.stamps.shift()
        }
        if (this.stamps.length >= this.max) return false
        this.stamps.push(now)
        return true
    }

    used(now: number): number {
        return this.stamps.filter(t => now - t <= this.windowMs).length
    }
}

export const RELAUNCH_BACKOFF_BASE_MS = 1_000
export const RELAUNCH_BACKOFF_CAP_MS = 60_000

/**
 * Wait before relaunch attempt `index` (0 = the first try of a recovery).
 * Exponential with jitter in [d/2, d]: the floor keeps a failing host from
 * being hammered, the spread keeps validators that lost their sidecars to
 * the same load spike from relaunching in lockstep.
 */
export function relaunchDelayMs(
    index: number,
    random: () => number = Math.random,
    baseMs = RELAUNCH_BACKOFF_BASE_MS,
    capMs = RELAUNCH_BACKOFF_CAP_MS,
): number {
    if (index <= 0) return 0
    const exp = Math.min(capMs, baseMs * 2 ** Math.min(index - 1, 30))
    const half = exp / 2
    return Math.round(half + half * Math.min(1, Math.max(0, random())))
}
