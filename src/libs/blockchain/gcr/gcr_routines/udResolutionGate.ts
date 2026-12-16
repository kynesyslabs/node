import { UD_MAX_IN_FLIGHT, UD_MISS_CACHE_MAX, UD_MISS_TTL_MS } from "./udRpcBounds"

const pending = new Map<string, Promise<unknown>>()
const misses = new Map<string, { until: number; message: string }>()

/**
 * Runs `resolve` for `domain` with a node-wide limit on distinct domains in
 * flight. Callers asking for a domain already in flight share its result, and
 * a failed resolution is answered from memory for UD_MISS_TTL_MS, so anonymous
 * callers cannot make the node fetch from the RPCs at a rate of their choosing.
 */
export async function gatedResolution<T>(domain: string, resolve: () => Promise<T>, now = Date.now): Promise<T> {
    const miss = misses.get(domain)
    if (miss) {
        if (miss.until > now()) throw new Error(miss.message)
        misses.delete(domain)
    }
    const shared = pending.get(domain)
    if (shared !== undefined) return shared as Promise<T>
    if (pending.size >= UD_MAX_IN_FLIGHT) {
        throw new Error("UD resolution is busy, retry later")
    }
    const run = resolve()
        .catch((error: unknown) => {
            if (misses.size >= UD_MISS_CACHE_MAX) {
                const oldest = misses.keys().next().value
                if (oldest !== undefined) misses.delete(oldest)
            }
            const message = error instanceof Error ? error.message : "UD resolution failed"
            misses.set(domain, { until: now() + UD_MISS_TTL_MS, message })
            throw error
        })
        .finally(() => pending.delete(domain))
    pending.set(domain, run)
    return run
}

export function __resetUdResolutionGate(): void {
    pending.clear()
    misses.clear()
}
