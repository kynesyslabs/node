import { Connection } from "@solana/web3.js"
import { Config } from "src/config"
import { boundedFetch } from "src/libs/abstraction/web2/boundedFetch"
import log from "src/utilities/logger"

/**
 * Solana reads for validator gating, asked of every configured endpoint at
 * once: SOLANA_RPC and Helius when set, then the VALIDATOR_SOLANA_RPCS list,
 * or the free public endpoints below when that list is empty. No key is
 * required: a node with none still reads from the public endpoints.
 */

export const PUBLIC_SOLANA_RPC = "https://api.mainnet-beta.solana.com"

/**
 * Free endpoints that need no key, used when VALIDATOR_SOLANA_RPCS is empty:
 * four hosts of three providers, so the owner check (which goes by the
 * majority of hosts) outvotes one that answers wrongly. A seat proof needs
 * two hosts that keep full transaction history: the two Solana Foundation
 * hosts do, and Tatum does within its keyless rate limit. publicnode (and
 * Pocket, which this list used to name) answer null for a day-old proof.
 */
export const DEFAULT_PUBLIC_SOLANA_RPCS: readonly string[] = [
    PUBLIC_SOLANA_RPC,
    "https://api.mainnet.solana.com",
    "https://solana-mainnet.gateway.tatum.io",
    "https://solana-rpc.publicnode.com",
]

/** Per-endpoint timeout for one Solana read. */
export const SOLANA_RPC_TIMEOUT_MS = 5000
/** Maximum HTTP response body size for Solana account-state reads (64 KiB). */
export const SOLANA_ACCOUNT_MAX_BYTES = 64 * 1024

/**
 * Largest Solana reply read, in bytes. The reads here (a parsed transaction,
 * the token accounts of one owner for one mint, a slot) are kilobytes; an
 * endpoint streaming more is not answering them.
 */
export const SOLANA_MAX_REPLY_BYTES = 4 * 1024 * 1024

/**
 * Largest `getParsedTransaction` reply read, in bytes. web3.js validates a
 * parsed reply on the main thread at about a second per 3 MB; a finalized
 * transaction is at most 1232 bytes on the wire and a marketplace sale with
 * its logs and inner instructions is tens of kilobytes parsed.
 */
export const SOLANA_TX_MAX_BYTES = 128 * 1024

/** A read that could not be answered by any endpoint. */
export class SolanaUnreachableError extends Error {
    constructor(message: string) {
        super(message)
        this.name = "SolanaUnreachableError"
    }
}

/**
 * No agreement because some endpoints answered from before the slot asked
 * for. They are up and catching up, so this is not kept as an outage.
 */
export class SolanaLaggingError extends SolanaUnreachableError {
    constructor(message: string) {
        super(message)
        this.name = "SolanaLaggingError"
    }
}

/**
 * Thrown by a read when its endpoint answered but holds no such record (an
 * unknown signature). Unlike a transport failure it is an answer, so the
 * shared result cache keeps it for the round.
 */
export class SolanaAbsentError extends Error {
    constructor(message: string) {
        super(message)
        this.name = "SolanaAbsentError"
    }
}

/** Every endpoint answered and none holds the record. Still unreachable to callers. */
export class SolanaNotFoundError extends SolanaUnreachableError {
    constructor(message: string) {
        super(message)
        this.name = "SolanaNotFoundError"
    }
}

/** Local read-lane refusal (queue cap or slot-wait timeout); not a Solana outage. */
export class SolanaReadBusyError extends SolanaUnreachableError {
    constructor(message: string) { super(message); this.name = "SolanaReadBusyError" }
}
export type SolanaReadLane = "intake" | "pool" | "list"
/**
 * Per-lane concurrency: `intake` caps running/queued reads; `pool` and `list` hold dedicated slots (`pool` also runs verifySeededNfts and sendProofToSolana).
 */
export const SOLANA_MAX_CONCURRENT_READS = 8
export const SOLANA_INTAKE_CONCURRENT_READS = 3
export const SOLANA_INTAKE_QUEUED_READS = 4

type LaneState = { active: number; queued: Array<() => void>; max: number; maxQueued: number | null }
const lanes: Record<SolanaReadLane, LaneState> = {
    intake: { active: 0, queued: [], max: SOLANA_INTAKE_CONCURRENT_READS, maxQueued: SOLANA_INTAKE_QUEUED_READS },
    pool: { active: 0, queued: [], max: SOLANA_MAX_CONCURRENT_READS, maxQueued: null },
    list: { active: 0, queued: [], max: SOLANA_MAX_CONCURRENT_READS, maxQueued: null },
}

// Bumped by the test reset, so a read started before it does not free a slot after.
let limiterGeneration = 0

function releaseRead(state: LaneState): void {
    state.active--
    const next = state.queued.shift()
    if (next !== undefined) next()
}

function slotRelease(state: LaneState): () => void {
    let released = false
    const generation = limiterGeneration
    return () => {
        if (released || generation !== limiterGeneration) return
        released = true
        releaseRead(state)
    }
}

/** A slot now, or null when every slot is taken. */
function takeFreeSlot(state: LaneState): (() => void) | null {
    if (state.active >= state.max) return null
    state.active++
    return slotRelease(state)
}

function waitForSlot(what: string, state: LaneState): Promise<() => void> {
    if (state.maxQueued !== null && state.queued.length >= state.maxQueued) {
        return Promise.reject(
            new SolanaReadBusyError(
                `${what}: Solana read limit reached (${state.active} running, ${state.queued.length} queued)`,
            ),
        )
    }
    return new Promise<() => void>((resolve, reject) => {
        const grant = () => {
            clearTimeout(timer)
            state.active++
            resolve(slotRelease(state))
        }
        const timer = setTimeout(() => {
            const at = state.queued.indexOf(grant)
            if (at !== -1) state.queued.splice(at, 1)
            reject(
                new SolanaReadBusyError(
                    `${what}: no Solana read slot within ${SOLANA_RPC_TIMEOUT_MS}ms`,
                ),
            )
        }, SOLANA_RPC_TIMEOUT_MS)
        state.queued.push(grant)
    })
}

async function limited<T>(what: string, read: () => Promise<T>, lane: SolanaReadLane = "intake"): Promise<T> {
    // A free slot is taken synchronously, so the read starts in this tick.
    const state = lanes[lane]
    const release = takeFreeSlot(state) ?? (await waitForSlot(what, state))
    try {
        return await read()
    } finally {
        release()
    }
}

/**
 * How long an answer, or an answer that the record does not exist, is
 * shared by every read of the same key: about one consensus round, so the
 * admission check, the merge and the own-pool re-judge of one tx cost one
 * read, and a made-up signature relayed by every peer costs one per round.
 * Fresh reads use it too: they skip the outage mark, not this.
 */
export const SOLANA_SHARED_RESULT_MS = 5_000
export const SOLANA_SHARED_RESULT_CAP = 2_000
/** Bytes of JSON all shared answers may hold together; the oldest go first. */
export const SOLANA_SHARED_RESULT_MAX_BYTES = 8 * 1024 * 1024
/** A larger answer is returned to its reads but not shared. */
export const SOLANA_SHARED_ENTRY_MAX_BYTES = 64 * 1024

type Shared = { until: number; value?: unknown; error?: SolanaNotFoundError; bytes: number }
const sharedResults = new Map<string, Shared>()
const inFlight = new Map<string, Promise<unknown>>()
let sharedBytes = 0

function forget(key: string): void {
    const entry = sharedResults.get(key)
    if (entry === undefined) return
    sharedBytes -= entry.bytes
    sharedResults.delete(key)
}

function pruneExpired(now: number): void {
    for (const [k, v] of sharedResults) {
        if (v.until <= now) forget(k)
        else break
    }
}

/** Size of `value` as JSON, or Infinity when it cannot be written as JSON. */
function jsonBytes(value: unknown): number {
    try {
        return JSON.stringify(value, (_k, v: unknown) => (typeof v === "bigint" ? v.toString() : v))?.length ?? 0
    } catch {
        return Infinity
    }
}

function share(key: string, entry: Omit<Shared, "bytes">): void {
    forget(key)
    pruneExpired(Date.now())
    const bytes = entry.error !== undefined ? entry.error.message.length : jsonBytes(entry.value)
    if (bytes > SOLANA_SHARED_ENTRY_MAX_BYTES) return
    while (sharedResults.size > 0 && (sharedResults.size >= SOLANA_SHARED_RESULT_CAP || sharedBytes + bytes > SOLANA_SHARED_RESULT_MAX_BYTES)) {
        forget(sharedResults.keys().next().value as string)
    }
    sharedResults.set(key, { ...entry, bytes })
    sharedBytes += bytes
}

/**
 * `read` once per `(lane, key)` while in flight; share answers (when `shouldShare`
 * holds, or not-found) across lanes for SOLANA_SHARED_RESULT_MS. Transport
 * failures are not shared past the read. Callers must not mutate the value.
 */
export async function sharedSolanaRead<T>(key: string, read: () => Promise<T>, lane: SolanaReadLane = "intake", shouldShare: (value: T) => boolean = () => true): Promise<T> {
    pruneExpired(Date.now())
    const cached = sharedResults.get(key)
    if (cached !== undefined) {
        if (cached.until > Date.now()) {
            if (cached.error !== undefined) throw cached.error
            return cached.value as T
        }
        forget(key)
    }
    const running = inFlight.get(`${lane}:${key}`)
    if (running !== undefined) return running as Promise<T>
    const started = read().then(
        value => {
            if (shouldShare(value)) share(key, { until: Date.now() + SOLANA_SHARED_RESULT_MS, value })
            return value
        },
        (e: unknown) => {
            if (e instanceof SolanaNotFoundError) {
                share(key, { until: Date.now() + SOLANA_SHARED_RESULT_MS, error: e })
            }
            throw e
        },
    )
    inFlight.set(`${lane}:${key}`, started)
    try {
        return await started
    } finally {
        if (inFlight.get(`${lane}:${key}`) === started) inFlight.delete(`${lane}:${key}`)
    }
}

function splitList(raw: string): string[] {
    return raw
        .split(",")
        .map(url => url.trim())
        .filter(url => url !== "")
}

/**
 * The endpoints to ask, one per host name (endpointHostKey), the first listed
 * for each: answers count by host, and two URLs on one host are one voice.
 */
export function resolveSolanaEndpoints(): string[] {
    const identity = Config.getInstance().identity
    const configured = splitList(identity.validatorSolanaRpcs ?? "")
    const candidates = [
        ...splitList(identity.solanaRpc ?? ""),
        ...(identity.heliusApiKey?.trim()
            ? [`https://mainnet.helius-rpc.com/?api-key=${identity.heliusApiKey.trim()}`]
            : []),
        ...(configured.length > 0 ? configured : DEFAULT_PUBLIC_SOLANA_RPCS),
    ]
    const hosts = new Set<string>()
    return [...new Set(candidates)].filter(url => {
        const host = endpointHostKey(url)
        if (host === null) return true
        if (hosts.has(host)) return false
        hosts.add(host)
        return true
    })
}

/** An endpoint with its key hidden, for logs. */
function describeEndpoint(url: string): string {
    try {
        const parsed = new URL(url)
        return parsed.host
    } catch {
        return "invalid-url"
    }
}

/**
 * The host name an endpoint counts as when endpoints must agree: lower-case,
 * without port or one trailing dot. Null when the URL does not parse.
 */
export function endpointHostKey(url: string): string | null {
    try {
        const name = new URL(url).hostname.toLowerCase().replace(/\.$/, "")
        return name === "" ? null : name
    } catch {
        return null
    }
}

/**
 * A warning when the endpoints known to keep full
 * transaction history have fewer than two host
 * names (endpointHostKey), naming by host the endpoints not known to keep
 * it; null when those that keep it span two host names (the others abstain).
 * A stake whose NFT backs another address's seat reads the proof that seat
 * was taken with, and a challenge reads the seat's proof and its evidence,
 * through agreement (fetchAgreedBy in solanaProof.ts), which needs endpoints
 * on at least two distinct host names to return the same view ("not found"
 * abstains, so at least two hosts must keep full history). And nothing bounds how old that
 * proof is: a seat, once taken, is held without end, and a genesis or
 * snapshot seat's proof is checked with no age bound (verifySeededNfts in
 * seedNft.ts), though a seat proof cannot predate the first seat NFT, so
 * history back to October 2025 is enough. getFirstAvailableBlock's value does
 * not show whether old transactions are served, so an endpoint keeps history
 * here when it still returns the oldest seat-NFT transaction — the same probe
 * scripts/node-doctor runs, so the node and the doctor apply one test. Every
 * endpoint is asked at once, each within
 * SOLANA_RPC_TIMEOUT_MS; an error, a timeout or a URL that cannot be asked
 * counts as flagged, so no endpoint makes this throw.
 */
// The oldest transaction of any seat NFT in nft-allowlist.json (slot 370485348,
// October 2025). An endpoint keeps enough history for seat proofs when it still
// returns this transaction. Keep in sync with the same pinned probe in
// scripts/node-doctor (the Solana seat-proof-history check).
const SEAT_NFT_OLDEST_SIGNATURE =
    "2iZWLe41z2pdLeRrx3rCnW5d9aTW9TQwRNxzA1RvnyomCALAujfLCFp7KL2rYhLT8TfThwGWJ3pWxUJmA3MS4LSm"
const SEAT_NFT_OLDEST_SLOT = 370485348

export async function solanaFullHistoryWarning(): Promise<string | null> {
    const endpoints = resolveSolanaEndpoints()
    const full = await Promise.all(
        endpoints.map(async url => {
            try {
                const tx = await withTimeout(
                    connectionFor(url).getTransaction(SEAT_NFT_OLDEST_SIGNATURE, {
                        maxSupportedTransactionVersion: 0,
                    }),
                    SOLANA_RPC_TIMEOUT_MS,
                    "getTransaction",
                )
                return (
                    tx !== null &&
                    tx.slot === SEAT_NFT_OLDEST_SLOT &&
                    tx.meta !== null &&
                    tx.transaction.signatures[0] === SEAT_NFT_OLDEST_SIGNATURE
                )
            } catch {
                return false
            }
        }),
    )
    const hosts = new Set(endpoints.filter((_, i) => full[i]).map(endpointHostKey))
    hosts.delete(null)
    if (hosts.size >= 2) return null
    const lacking = [...new Set(endpoints.filter((_, i) => !full[i]).map(describeEndpoint))]
    return (
        "stakes that rebind an older seat's NFT and challenges against older seats may not be admitted: at least two configured Solana hosts must keep " +
        "full transaction history. Set VALIDATOR_SOLANA_RPCS to such " +
        "endpoints only (it replaces the public defaults); SOLANA_RPC and HELIUS_API_KEY, if " +
        "set, are added to that list" +
        (lacking.length > 0
            ? `; not known to keep full history (did not return the oldest seat-NFT transaction, or no answer): ${lacking.join(", ")}`
            : "; the endpoints that keep it are on fewer than two hosts")
    )
}

const connections = new Map<string, Connection>()

/**
 * A connection whose replies are capped at `maxBytes` (below the general
 * SOLANA_MAX_REPLY_BYTES), with the same timeout abort and no 429 retry
 * as connectionFor.
 */
function cappedConnectionFor(url: string, maxBytes: number): Connection {
    const key = `${maxBytes}:${url}`
    let connection = connections.get(key)
    if (connection === undefined) {
        connection = new Connection(url, {
            commitment: "finalized",
            fetch: boundedFetch({ timeoutMs: SOLANA_RPC_TIMEOUT_MS, maxBytes, label: "Solana" }) as never,
            disableRetryOnRateLimit: true,
        })
        connections.set(key, connection)
    }
    return connection
}

function connectionFor(url: string): Connection {
    let connection = connections.get(url)
    if (connection === undefined) {
        // The reply is capped and the download aborted at the read's own
        // timeout: racing the read against a timer alone left the body
        // streaming into memory after the read had given up. No retry on a
        // 429 either, which would start new downloads after that point.
        connection = new Connection(url, {
            commitment: "finalized",
            fetch: boundedFetch({
                timeoutMs: SOLANA_RPC_TIMEOUT_MS,
                maxBytes: SOLANA_MAX_REPLY_BYTES,
                label: "Solana",
            }) as never,
            disableRetryOnRateLimit: true,
        })
        connections.set(url, connection)
    }
    return connection
}

function withTimeout<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
    return new Promise<T>((resolve, reject) => {
        const timer = setTimeout(
            () => reject(new Error(`${what} timed out after ${ms}ms`)),
            ms,
        )
        promise.then(
            value => {
                clearTimeout(timer)
                resolve(value)
            },
            error => {
                clearTimeout(timer)
                reject(error)
            },
        )
    })
}

/**
 * Run `read` against every endpoint at once and take the first answer, so a
 * read costs one timeout however many endpoints hang. An error or timeout at
 * one endpoint is ignored while another answers; when all fail the read is
 * unreachable.
 */
export async function withSolana<T>(
    what: string,
    read: (connection: Connection) => Promise<T>,
    lane: SolanaReadLane = "intake",
): Promise<T> {
    return limited(what, async () => {
        const attempts = resolveSolanaEndpoints().map(url =>
            withTimeout(read(connectionFor(url)), SOLANA_RPC_TIMEOUT_MS, what).catch((e: unknown) => {
                const message = `${describeEndpoint(url)}: ${describeError(e)}`
                log.warning(`[SOLANA] ${what} failed at ${message}`)
                throw e instanceof SolanaAbsentError ? new SolanaAbsentError(message) : new Error(message)
            }),
        )
        try {
            return await Promise.any(attempts)
        } catch (e) {
            const errors = e instanceof AggregateError ? e.errors : [e]
            const text = `${what}: ${errors.map(describeError).join("; ")}`
            throw errors.length > 0 && errors.every(err => err instanceof SolanaAbsentError)
                ? new SolanaNotFoundError(text)
                : new SolanaUnreachableError(text)
        }
    }, lane)
}

/** What every endpoint said to one read: each answer, and why the others gave none. */
export interface SolanaPoll<T> {
    answers: T[]
    /** endpointHostKey of the endpoint behind each answer, in the order of `answers`. */
    hostKeys: (string | null)[]
    failures: string[]
    endpoints: number
}

/**
 * Run `read` against every endpoint and wait for all of them (each bounded
 * by the read timeout), for a read whose answer depends on how current the
 * endpoint is, such as who holds a token now, and for a read that counts
 * only when more than one endpoint gives it, such as a stake's NFT proof or challenge evidence.
 */
export async function askEverySolana<T>(
    what: string,
    read: (connection: Connection) => Promise<T>,
    lane: SolanaReadLane = "intake",
    maxBytes?: number,
): Promise<SolanaPoll<T>> {
    return limited(what, async () => {
        const endpoints = resolveSolanaEndpoints()
        const settled = await Promise.allSettled(
            endpoints.map(url =>
                withTimeout(read(maxBytes === undefined ? connectionFor(url) : cappedConnectionFor(url, maxBytes)), SOLANA_RPC_TIMEOUT_MS, what),
            ),
        )
        const answers: T[] = []
        const hostKeys: (string | null)[] = []
        const failures: string[] = []
        settled.forEach((result, i) => {
            if (result.status === "fulfilled") {
                answers.push(result.value)
                hostKeys.push(endpointHostKey(endpoints[i]))
                return
            }
            const message = `${describeEndpoint(endpoints[i])}: ${describeError(result.reason)}`
            log.warning(`[SOLANA] ${what} failed at ${message}`)
            failures.push(message)
        })
        return { answers, hostKeys, failures, endpoints: endpoints.length }
    }, lane)
}

/** One `getSlot` per endpoint, all at once, for the boot report. */
export async function probeSolanaEndpoints(): Promise<{ url: string; ok: boolean }[]> {
    return Promise.all(
        resolveSolanaEndpoints().map(async url => {
            try {
                await withTimeout(
                    connectionFor(url).getSlot("finalized"),
                    SOLANA_RPC_TIMEOUT_MS,
                    "getSlot",
                )
                return { url: describeEndpoint(url), ok: true }
            } catch {
                return { url: describeEndpoint(url), ok: false }
            }
        }),
    )
}

function describeError(e: unknown): string {
    if (e instanceof Error) return e.message
    return typeof e === "string" ? e : JSON.stringify(e)
}

/** Drop cached connections, shared results and the read limiter's state, for tests. */
export function resetSolanaConnectionsForTesting(): void {
    connections.clear()
    sharedResults.clear()
    sharedBytes = 0
    inFlight.clear()
    for (const lane of Object.values(lanes)) { lane.active = 0; lane.queued.length = 0 }
    limiterGeneration++
}

/** Reads running and queued now (for one lane, or summed across all lanes), for tests. */
export function solanaReadLoadForTesting(lane?: SolanaReadLane): { running: number; queued: number } {
    if (lane !== undefined) return { running: lanes[lane].active, queued: lanes[lane].queued.length }
    let running = 0, queued = 0
    for (const s of Object.values(lanes)) { running += s.active; queued += s.queued.length }
    return { running, queued }
}
export const sharedSolanaCacheSizeForTesting = (): number => sharedResults.size
export const sharedSolanaCacheBytesForTesting = (): number => sharedBytes
