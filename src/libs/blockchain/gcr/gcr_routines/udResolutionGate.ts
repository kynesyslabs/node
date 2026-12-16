import {
    UD_HIT_CACHE_MAX,
    UD_HIT_TTL_MS,
    UD_MAX_IN_FLIGHT,
    UD_MAX_IN_FLIGHT_PER_CLIENT,
    UD_MISS_CACHE_MAX,
    UD_MISS_TTL_MS,
} from "./udRpcBounds"
import type { UdCaller, UdLane } from "./udResolutionGate.types"

/** A caller that names no lane: admission's pool, without a per-client key. */
export const DEFAULT_UD_CALLER: Readonly<UdCaller> = Object.freeze({ lane: "admission" })

interface Flight {
    run: Promise<unknown>
}

const pending = new Map<string, Flight>()
const misses = new Map<string, { until: number; message: string }>()
const hits = new Map<string, { until: number; value: unknown }>()
const laneInFlight: Record<Exclude<UdLane, "consensus">, number> = { public: 0, admission: 0 }
const clientInFlight = new Map<string, number>()

function remember<V>(cache: Map<string, V>, max: number, domain: string, entry: V): void {
    cache.delete(domain)
    if (cache.size >= max) {
        const oldest = cache.keys().next().value
        if (oldest !== undefined) cache.delete(oldest)
    }
    cache.set(domain, entry)
}

function busyRefusal(caller: UdCaller): string | null {
    if (caller.lane === "consensus") return null
    const key = `${caller.lane}:${caller.client ?? ""}`
    if (caller.client !== undefined && (clientInFlight.get(key) ?? 0) >= UD_MAX_IN_FLIGHT_PER_CLIENT) {
        return "UD resolution: this client already has a lookup in flight, retry later"
    }
    return laneInFlight[caller.lane] >= UD_MAX_IN_FLIGHT ? "UD resolution is busy, retry later" : null
}

/** Takes the caller's pool slots for one run; the returned function gives them back. */
function holdSlots(caller: UdCaller): () => void {
    if (caller.lane === "consensus") return () => undefined
    const lane = caller.lane
    laneInFlight[lane]++
    const key = caller.client === undefined ? undefined : `${lane}:${caller.client}`
    if (key !== undefined) clientInFlight.set(key, (clientInFlight.get(key) ?? 0) + 1)
    return () => {
        laneInFlight[lane]--
        if (key === undefined) return
        const left = (clientInFlight.get(key) ?? 1) - 1
        if (left > 0) clientInFlight.set(key, left)
        else clientInFlight.delete(key)
    }
}

/**
 * Runs `resolve` for `domain` under the caller's pool. Callers asking for a
 * domain already in flight share its result, whichever pool started it. The
 * anonymous node call and RPC or gossip admission each have their own small
 * pool with a per-client limit, so one client cannot hold the lookups others
 * need; merge and rebuild checks take no slot, since the identity proof-check
 * budget and the block caps already bound them, and they neither read nor
 * write the failure memory. Outside consensus a failure is answered from memory
 * for UD_MISS_TTL_MS, and the anonymous node call answers a resolved domain
 * from memory for UD_HIT_TTL_MS, so anonymous callers cannot make the node
 * fetch from the RPCs at a rate of their choosing.
 */
export async function gatedResolution<T>(
    domain: string,
    resolve: () => Promise<T>,
    now = Date.now,
    caller: UdCaller = DEFAULT_UD_CALLER,
): Promise<T> {
    if (caller.lane === "public") {
        const hit = hits.get(domain)
        if (hit && hit.until > now()) return hit.value as T
    }
    if (caller.lane !== "consensus") {
        const miss = misses.get(domain)
        if (miss) {
            if (miss.until > now()) throw new Error(miss.message)
            misses.delete(domain)
        }
    }
    const shared = pending.get(domain)
    if (shared !== undefined) return shared.run as Promise<T>
    const refusal = busyRefusal(caller)
    if (refusal) throw new Error(refusal)

    const release = holdSlots(caller)
    // An async wrapper turns a synchronous throw into a rejection, so the
    // slots are given back on that path too.
    const run = (async () => resolve())()
    const settled = run
        .then(value => {
            remember(hits, UD_HIT_CACHE_MAX, domain, { until: now() + UD_HIT_TTL_MS, value })
            misses.delete(domain)
            return value
        })
        .catch((error: unknown) => {
            // A merge check is not limited by a pool, so one of its RPC blips
            // must not refuse every other caller of the domain for the TTL.
            if (caller.lane !== "consensus") {
                const message = error instanceof Error ? error.message : "UD resolution failed"
                remember(misses, UD_MISS_CACHE_MAX, domain, { until: now() + UD_MISS_TTL_MS, message })
            }
            throw error
        })
        .finally(() => {
            pending.delete(domain)
            release()
        })
    pending.set(domain, { run: settled })
    return settled
}

export function __resetUdResolutionGate(): void {
    pending.clear()
    misses.clear()
    hits.clear()
    clientInFlight.clear()
    laneInFlight.public = 0
    laneInFlight.admission = 0
}
