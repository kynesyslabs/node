/**
 * Bounds on the peer tables. Any key with a reachable URL can join through a
 * hello, and every peer table lookup scans the tables, so without bounds one
 * host could grow them until each heights record, hello and recheck stalls
 * the main thread. Staked validators are never refused or evicted; other
 * keys share the room below.
 */

/** Online entries for keys that are not staked validators. */
export const ONLINE_NON_VALIDATOR_MAX = 512

/**
 * Online entries for any key while the validator set has not been read: room
 * for the validators to be found during boot, but not without bound. The
 * excess over ONLINE_NON_VALIDATOR_MAX is trimmed once the set is known.
 */
export const ONLINE_UNKNOWN_SET_MAX = 2 * ONLINE_NON_VALIDATOR_MAX

/** Offline entries kept for a later hello; the oldest other key goes first. */
export const OFFLINE_PEERS_MAX = 256

/** How long a key that is not a staked validator stays in the offline table. */
export const OFFLINE_PEER_TTL_MS = 30 * 60_000

/** Hellos one offline recheck has in flight at a time. */
export const OFFLINE_RECHECK_CONCURRENCY = 8

export const PEER_TABLE_FULL = "Peer table full: only staked validators are added"

/** The keys to drop so `offlineSince` keeps `max` entries, oldest first, never a kept key. */
export function offlineOverflow(
    offlineSince: ReadonlyMap<string, number>,
    max: number,
    kept: (identity: string) => boolean,
): string[] {
    const excess = offlineSince.size - max
    if (excess <= 0) return []
    return [...offlineSince]
        .filter(([identity]) => !kept(identity))
        .sort((a, b) => a[1] - b[1])
        .slice(0, excess)
        .map(([identity]) => identity)
}

/** The keys offline for longer than `ttlMs`, never a kept key. */
export function offlineExpired(
    offlineSince: ReadonlyMap<string, number>,
    now: number,
    ttlMs: number,
    kept: (identity: string) => boolean,
): string[] {
    return [...offlineSince]
        .filter(([identity, since]) => now - since > ttlMs && !kept(identity))
        .map(([identity]) => identity)
}

/** Runs `work` on every item with at most `limit` in flight. */
export async function forEachBounded<T>(
    items: readonly T[],
    limit: number,
    work: (item: T) => Promise<unknown>,
): Promise<void> {
    let next = 0
    const lane = async () => {
        while (next < items.length) {
            const item = items[next++]
            await work(item).catch(() => undefined)
        }
    }
    await Promise.all(Array.from({ length: Math.min(limit, items.length) }, lane))
}
