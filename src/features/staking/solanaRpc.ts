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

/** Free endpoints that need no key, used when VALIDATOR_SOLANA_RPCS is empty. */
export const DEFAULT_PUBLIC_SOLANA_RPCS: readonly string[] = [
    PUBLIC_SOLANA_RPC,
    "https://solana-rpc.publicnode.com",
]

/** Per-endpoint timeout for one Solana read. */
export const SOLANA_RPC_TIMEOUT_MS = 5000

/**
 * Largest Solana reply read, in bytes. The reads here (a parsed transaction,
 * the token accounts of one owner for one mint, a slot) are kilobytes; an
 * endpoint streaming more is not answering them.
 */
export const SOLANA_MAX_REPLY_BYTES = 4 * 1024 * 1024

/** A read that could not be answered by any endpoint. */
export class SolanaUnreachableError extends Error {
    constructor(message: string) {
        super(message)
        this.name = "SolanaUnreachableError"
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

/**
 * Seat transactions are free and peers relay them, so whatever they name,
 * this node runs at most this many Solana reads at once (each asks every
 * endpoint) and queues at most SOLANA_MAX_QUEUED_READS more. Running and
 * queued together hold the reads of 40 stakes (8 + 32) at once, at most three
 * for each (proof, owner, recorded proof; a challenge reads two): a merge
 * judges the batch it merges while its own pooled seat txs are judged again,
 * up to 16 each. A read past the queue, or one queued longer than
 * SOLANA_RPC_TIMEOUT_MS, is unreachable at once rather than waiting: public
 * endpoints rate-limit, and a flood must not turn honest reads into a backlog
 * every merge waits on.
 */
export const SOLANA_MAX_CONCURRENT_READS = 8
export const SOLANA_MAX_QUEUED_READS =
    3 * (SOLANA_MAX_CONCURRENT_READS + 32) - SOLANA_MAX_CONCURRENT_READS

let activeReads = 0
const queuedReads: Array<() => void> = []
// Bumped by the test reset, so a read started before it does not free a slot after.
let limiterGeneration = 0

function releaseRead(): void {
    activeReads--
    const next = queuedReads.shift()
    if (next !== undefined) next()
}

function slotRelease(): () => void {
    let released = false
    const generation = limiterGeneration
    return () => {
        if (released || generation !== limiterGeneration) return
        released = true
        releaseRead()
    }
}

/** A slot now, or null when every slot is taken. */
function takeFreeSlot(): (() => void) | null {
    if (activeReads >= SOLANA_MAX_CONCURRENT_READS) return null
    activeReads++
    return slotRelease()
}

function waitForSlot(what: string): Promise<() => void> {
    if (queuedReads.length >= SOLANA_MAX_QUEUED_READS) {
        return Promise.reject(
            new SolanaUnreachableError(
                `${what}: Solana read limit reached (${activeReads} running, ${queuedReads.length} queued)`,
            ),
        )
    }
    return new Promise<() => void>((resolve, reject) => {
        const grant = () => {
            clearTimeout(timer)
            activeReads++
            resolve(slotRelease())
        }
        const timer = setTimeout(() => {
            const at = queuedReads.indexOf(grant)
            if (at !== -1) queuedReads.splice(at, 1)
            reject(
                new SolanaUnreachableError(
                    `${what}: no Solana read slot within ${SOLANA_RPC_TIMEOUT_MS}ms`,
                ),
            )
        }, SOLANA_RPC_TIMEOUT_MS)
        queuedReads.push(grant)
    })
}

async function limited<T>(what: string, read: () => Promise<T>): Promise<T> {
    // A free slot is taken synchronously, so the read starts in this tick.
    const release = takeFreeSlot() ?? (await waitForSlot(what))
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

type Shared = { until: number; value?: unknown; error?: SolanaNotFoundError }
const sharedResults = new Map<string, Shared>()
const inFlight = new Map<string, Promise<unknown>>()

function share(key: string, entry: Shared): void {
    sharedResults.delete(key)
    if (sharedResults.size >= SOLANA_SHARED_RESULT_CAP) {
        const oldest = sharedResults.keys().next()
        if (!oldest.done) sharedResults.delete(oldest.value)
    }
    sharedResults.set(key, entry)
}

/**
 * `read` once for every caller asking `key` while it runs, and its answer
 * (or its not-found) for SOLANA_SHARED_RESULT_MS after. A transport failure
 * is not shared past the read itself. Callers must not mutate the value.
 */
export async function sharedSolanaRead<T>(key: string, read: () => Promise<T>): Promise<T> {
    const cached = sharedResults.get(key)
    if (cached !== undefined) {
        if (cached.until > Date.now()) {
            if (cached.error !== undefined) throw cached.error
            return cached.value as T
        }
        sharedResults.delete(key)
    }
    const running = inFlight.get(key)
    if (running !== undefined) return running as Promise<T>
    const started = read().then(
        value => {
            share(key, { until: Date.now() + SOLANA_SHARED_RESULT_MS, value })
            return value
        },
        (e: unknown) => {
            if (e instanceof SolanaNotFoundError) {
                share(key, { until: Date.now() + SOLANA_SHARED_RESULT_MS, error: e })
            }
            throw e
        },
    )
    inFlight.set(key, started)
    try {
        return await started
    } finally {
        inFlight.delete(key)
    }
}

function splitList(raw: string): string[] {
    return raw
        .split(",")
        .map(url => url.trim())
        .filter(url => url !== "")
}

/** The endpoints to ask, without duplicates. */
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
    return [...new Set(candidates)]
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
 * A warning when any configured endpoint is not known to keep full
 * transaction history, or when those that keep it have fewer than two host
 * names (endpointHostKey), naming by host the endpoints not known to keep
 * it; null only when every endpoint keeps it and they span two host names.
 * A stake whose NFT backs another address's seat reads the proof that seat
 * was taken with, and a challenge reads the seat's proof and its evidence,
 * through agreement (fetchAgreedBy in solanaProof.ts), which needs every
 * endpoint that answers to return the same view: one endpoint that answers
 * "not found" for an older proof or transfer makes the read disagree,
 * however many others keep full history. And nothing bounds how old that
 * proof is: a seat, once taken, is held without end, and a genesis or
 * snapshot seat's proof is checked with no age bound (verifySeededNfts in
 * seedNft.ts). So an endpoint is not flagged when its first available block
 * is 0; that does not show it serves older transactions (nor does a higher
 * value rule out an archive behind it). Every endpoint is asked at once, each within
 * SOLANA_RPC_TIMEOUT_MS; an error, a timeout or a URL that cannot be asked
 * counts as flagged, so no endpoint makes this throw.
 */
export async function solanaFullHistoryWarning(): Promise<string | null> {
    const endpoints = resolveSolanaEndpoints()
    const full = await Promise.all(
        endpoints.map(async url => {
            try {
                const first = await withTimeout(
                    connectionFor(url).getFirstAvailableBlock(),
                    SOLANA_RPC_TIMEOUT_MS,
                    "getFirstAvailableBlock",
                )
                return first === 0
            } catch {
                return false
            }
        }),
    )
    const hosts = new Set(endpoints.filter((_, i) => full[i]).map(endpointHostKey))
    hosts.delete(null)
    const lacking = [...new Set(endpoints.filter((_, i) => !full[i]).map(describeEndpoint))]
    if (lacking.length === 0 && hosts.size >= 2) return null
    return (
        "stakes that rebind an older seat's NFT and challenges against older seats may not be admitted: every Solana endpoint must keep " +
        "full transaction history, on at least two hosts. Set VALIDATOR_SOLANA_RPCS to such " +
        "endpoints only (it replaces the public defaults); SOLANA_RPC and HELIUS_API_KEY, if " +
        "set, are added to that list and must keep full history too" +
        (lacking.length > 0
            ? `; not known to keep full history (first available block above 0, or no answer): ${lacking.join(", ")}`
            : "; the endpoints that keep it are on fewer than two hosts")
    )
}

const connections = new Map<string, Connection>()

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
    })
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
): Promise<SolanaPoll<T>> {
    return limited(what, async () => {
        const endpoints = resolveSolanaEndpoints()
        const settled = await Promise.allSettled(
            endpoints.map(url =>
                withTimeout(read(connectionFor(url)), SOLANA_RPC_TIMEOUT_MS, what),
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
    })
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
    inFlight.clear()
    activeReads = 0
    queuedReads.length = 0
    limiterGeneration++
}

/** Reads running and queued now, for tests. */
export function solanaReadLoadForTesting(): { running: number; queued: number } {
    return { running: activeReads, queued: queuedReads.length }
}
