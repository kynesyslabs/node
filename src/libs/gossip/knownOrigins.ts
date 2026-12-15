const KNOWN_ORIGINS_MAX = 2048

// The transport origin each staked key's last verified heights record came
// from when that origin matched the record's signed peerId.
const knownOrigin = new Map<string, string>()

// The lowercased keys associated with each known origin.
const knownOriginKeys = new Map<string, Set<string>>()

export function forgetKnownOrigin(pubkey: string): void {
    const normalized = pubkey.toLowerCase()
    const origin = knownOrigin.get(normalized)
    if (origin === undefined) return
    knownOrigin.delete(normalized)
    const keys = knownOriginKeys.get(origin)
    keys?.delete(normalized)
    if (!keys?.size) knownOriginKeys.delete(origin)
}

export function rememberKnownOrigin(pubkey: string, origin: string): void {
    const normalized = pubkey.toLowerCase()
    forgetKnownOrigin(normalized)
    knownOrigin.set(normalized, origin)
    const keys = knownOriginKeys.get(origin) ?? new Set<string>()
    keys.add(normalized)
    knownOriginKeys.set(origin, keys)
    if (knownOrigin.size > KNOWN_ORIGINS_MAX) {
        forgetKnownOrigin(knownOrigin.keys().next().value)
    }
}

export function knownOriginOf(pubkey: string): string | undefined {
    return knownOrigin.get(pubkey.toLowerCase())
}

export function knownKeysOfOrigin(origin: string): ReadonlySet<string> | undefined {
    return knownOriginKeys.get(origin)
}

export function hasKnownOrigin(origin: string): boolean {
    return knownOriginKeys.has(origin)
}

// eslint-disable-next-line @typescript-eslint/naming-convention
export function __resetKnownOrigins(): void {
    knownOrigin.clear()
    knownOriginKeys.clear()
}
