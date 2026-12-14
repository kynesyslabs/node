import {
    OMNI_FAILED_AUTH_PER_IP,
    OMNI_FAILED_AUTH_TRACKED_IPS,
    OMNI_FAILED_AUTH_WINDOW_MS,
} from "../constants"

/**
 * Failed auth blocks per source IP in a fixed window, across connections:
 * the per-connection count resets with every reconnect.
 */
export class AuthFailureCounter {
    private readonly windows = new Map<string, { start: number; count: number }>()

    constructor(
        readonly limit = OMNI_FAILED_AUTH_PER_IP,
        readonly windowMs = OMNI_FAILED_AUTH_WINDOW_MS,
        readonly maxTracked = OMNI_FAILED_AUTH_TRACKED_IPS,
    ) {}

    /** Counts one failure from `ip`; true once the IP is past its limit. */
    note(ip: string, now = Date.now()): boolean {
        let entry = this.windows.get(ip)
        if (!entry || now - entry.start >= this.windowMs) {
            this.windows.delete(ip)
            entry = { start: now, count: 0 }
            this.windows.set(ip, entry)
            // Map order is insertion order: the first key is the oldest window
            while (this.windows.size > this.maxTracked) {
                this.windows.delete(this.windows.keys().next().value!)
            }
        }
        entry.count++
        return entry.count > this.limit
    }

    tracked(): number {
        return this.windows.size
    }
}

export const omniAuthFailures = new AuthFailureCounter()
