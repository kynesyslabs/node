import fs from "fs"
import { Server } from "bun"
import ipaddr from "ipaddr.js"
import { rateLimitSubject } from "./rateLimitSubject"
import log from "src/utilities/logger"
import { Middleware } from "../bunServer"
import { getSharedState } from "@/utilities/sharedState"
import { isForkActive } from "@/forks"
import { getAuthContext, setAuthContext } from "../authContext"
import { AUDIENCE_HEADER, BODY_HASH_HEADER } from "../peerHttpAuth"
import { getGatewayContext } from "../gateway/gatewayContext"
import {
    verifySignature,
    identityKey,
    isKeyWhitelisted,
    VerificationResult,
} from "../verifySignature"
import { PeerManager } from "@/libs/peer"
import { getStakedSet } from "@/libs/consensus/stakedSet"
import { uint8ArrayToHex } from "@kynesyslabs/demosdk/encryption"
import {
    RATE_LIMIT_BROADCASTS_PER_BLOCK,
    RATE_LIMIT_CONFIRMS_PER_BLOCK,
    RATE_LIMIT_DEFAULT_BLOCK_DURATION_MS,
    RATE_LIMIT_EXEMPT_VERIFIES_IN_FLIGHT,
    RATE_LIMIT_MAX_TRACKED_COUNTERS,
    RATE_LIMIT_VERIFIES_IN_FLIGHT,
} from "@/utilities/constants"
import { validatorsRequired } from "@/config/requireValidators"

/** Separates the bucket name from the client IP in a counter key. */
const BUCKET_SEPARATOR = "|"
/** Bucket shared by every route that has no limit of its own. */
const DEFAULT_BUCKET = "default"
/** Failed request-signature checks, counted apart from the request quotas. */
const AUTH_FAILURE_BUCKET = "auth-failure"
/** Joins a key to a bucket name: one failure counter per exempt key. */
const BUCKET_KEY_SEPARATOR = "@"
// While the staked set is empty, getStakedSet caches nothing and every
// signed request would hit the database again.
const EMPTY_VALIDATOR_SET_RETRY_MS = 5_000

interface RateLimitData {
    count: number
    firstRequest: number
    blocked: boolean
    lastSeenBlockNumber: number
    lastSeenWithinBlockCount: number
    /**
     * The block expiry time in milliseconds
     */
    blockExpiry?: number
    /** Requests refused during the current block: logged once, when it ends. */
    refusedWhileBlocked?: number
}

/** Counter key: one per limit bucket per client subject. */
function bucketKey(bucket: string, ip: string): string {
    return `${bucket}${BUCKET_SEPARATOR}${rateLimitSubject(ip)}`
}

function splitBucketKey(key: string): { bucket: string; ip: string } | null {
    const at = key.indexOf(BUCKET_SEPARATOR)
    if (at <= 0) return null
    return { bucket: key.slice(0, at), ip: key.slice(at + 1) }
}

interface MethodLimitConfig {
    maxRequests: number
    windowMs: number
}

/**
 * Resolved CIDR entry for trusted-proxy matching. Built once at startup
 * from the `TRUSTED_PROXIES` env var via `parseTrustedProxies`.
 */
interface TrustedProxyCIDR {
    kind: "ipv4" | "ipv6"
    addr: ipaddr.IPv4 | ipaddr.IPv6
    bits: number
}

/**
 * XFF handling modes — see docs/discoveries/startup-assessment-2026-05-13/08-epic-3-blockers.md
 *  - "off":    ignore X-Forwarded-For / X-Real-IP / CF-Connecting-IP entirely,
 *              always use the socket peer address. Safe-by-default. Default
 *              when `TRUSTED_PROXIES` is empty.
 *  - "strict": honor proxy headers ONLY when the socket peer matches one of
 *              the CIDRs in `TRUSTED_PROXIES`. Parses XFF right-to-left and
 *              returns the left-most non-trusted address (RFC 7239 §5.2).
 *              Default when `TRUSTED_PROXIES` is non-empty.
 *  - "legacy": pre-fix behaviour — trust XFF/XRI from any source. Opt-in
 *              escape hatch (`XFF_MODE=legacy`), logged loudly at startup.
 */
type XffMode = "off" | "strict" | "legacy"

interface RateLimitConfig {
    enabled: boolean
    defaultLimit: MethodLimitConfig
    blockDurationMs: number
    whitelistedIPs: string[]
    whitelistedKeys: string[]
    methodLimits: Record<string, MethodLimitConfig>
    txPerBlock: number
    /** confirmTx calls of other types per /64 per block. */
    confirmsPerBlock?: number
    /** broadcastTx calls per /64 per block. */
    broadcastsPerBlock?: number
    /** Optional — most counters kept at once; the oldest are dropped past it. */
    maxTrackedCounters?: number
    /**
     * Optional — when omitted (or empty string), resolved from env at
     * construct time. Accepts the literal modes plus arbitrary strings
     * (validated and falls back to "auto" on anything else) so callers
     * can hand through the raw loader value without narrowing.
     */
    xffMode?: XffMode | string
    /** Optional — when omitted, resolved from env at construct time. */
    trustedProxies?: string[]
}

/**
 * Parse a `TRUSTED_PROXIES` CSV string into resolved CIDR entries.
 *
 * Accepts plain addresses (treated as /32 for IPv4, /128 for IPv6) and
 * CIDR notation. Invalid entries are logged and skipped — startup never
 * throws over bad input, but the operator sees the error.
 */
function parseTrustedProxies(cidrs: string[]): TrustedProxyCIDR[] {
    const parsed: TrustedProxyCIDR[] = []
    for (const raw of cidrs) {
        const entry = raw.trim()
        if (!entry) continue
        try {
            let addr: ipaddr.IPv4 | ipaddr.IPv6
            let bits: number
            if (entry.includes("/")) {
                const [parsedAddr, parsedBits] = ipaddr.parseCIDR(entry)
                addr = parsedAddr
                bits = parsedBits
            } else {
                addr = ipaddr.parse(entry)
                bits = addr.kind() === "ipv4" ? 32 : 128
            }
            parsed.push({
                kind: addr.kind() === "ipv4" ? "ipv4" : "ipv6",
                addr,
                bits,
            })
        } catch (err) {
            const msg = err instanceof Error ? err.message : String(err)
            log.error(
                `[Rate Limiter] Invalid TRUSTED_PROXIES entry "${entry}": ${msg}`,
            )
        }
    }
    return parsed
}

/**
 * Canonicalise an IP string before bucketing.
 *
 * Strips IPv6 brackets and trailing port (e.g. `[::1]:443` → `::1`,
 * `1.2.3.4:80` → `1.2.3.4`), then normalises with ipaddr.js so that
 * `192.168.1.1`, `::ffff:192.168.1.1`, and `[::ffff:192.168.1.1]:443`
 * all collapse to the same canonical form. Prevents the bucket-multiplier
 * attack where a single client multiplies its quota by varying the IP
 * representation in spoofed headers.
 *
 * Returns the canonical string, or the raw input if it cannot be parsed
 * (so unknown values still bucket consistently).
 */
function normalizeIP(raw: string): string {
    if (!raw) return raw
    let s = raw.trim()
    // Strip bracketed IPv6 with optional port: [::1]:443 → ::1
    if (s.startsWith("[")) {
        const end = s.indexOf("]")
        if (end > 0) {
            s = s.slice(1, end)
        }
    } else if (
        s.includes(".") &&
        s.lastIndexOf(":") > s.lastIndexOf(".")
    ) {
        // IPv4 with port like 1.2.3.4:80 — the colon comes AFTER the
        // last dot. Distinct from IPv4-mapped IPv6 (::ffff:1.2.3.4)
        // where dots come after the last colon.
        s = s.split(":")[0]
    }
    try {
        const parsed = ipaddr.parse(s)
        if (parsed.kind() === "ipv6") {
            const v6 = parsed as ipaddr.IPv6
            if (v6.isIPv4MappedAddress()) {
                return v6.toIPv4Address().toString()
            }
            // Use RFC 5952 canonical form (collapsed zeros) so `::1`,
            // `0:0:0:0:0:0:0:1`, and `::0001` all bucket together.
            return v6.toRFC5952String()
        }
        return parsed.toString()
    } catch {
        return s
    }
}

/**
 * Whether `raw` is a loopback address in any spelling: all of 127.0.0.0/8
 * (not only 127.0.0.1) and `::1`, including their IPv4-mapped and bracketed
 * forms. Hostnames, unparseable values and values longer than any address
 * spelling (64 characters) are not loopback.
 */
function isLoopbackIP(raw: string): boolean {
    if (raw.length > 64) return false
    try {
        return ipaddr.parse(normalizeIP(raw)).range() === "loopback"
    } catch {
        return false
    }
}

/**
 * Check whether an IP is inside any CIDR in the resolved trusted-proxy set.
 */
function isWithinTrusted(
    ip: string,
    trusted: TrustedProxyCIDR[],
): boolean {
    if (trusted.length === 0) return false
    let parsed: ipaddr.IPv4 | ipaddr.IPv6
    try {
        parsed = ipaddr.parse(ip)
    } catch {
        return false
    }
    const ipKind = parsed.kind()
    for (const entry of trusted) {
        if (entry.kind !== ipKind) continue
        try {
            if (parsed.match(entry.addr as never, entry.bits)) {
                return true
            }
        } catch {
            // mismatched address families inside ipaddr.match — skip
        }
    }
    return false
}

/**
 * Resolve the effective XFF mode for this process.
 *
 * Selection rules (see docs/discoveries/.../08-epic-3-blockers.md §T1):
 *  - `XFF_MODE=legacy` (explicit) → legacy + log.error at startup
 *  - `XFF_MODE=off` (explicit) → off (ignore any TRUSTED_PROXIES)
 *  - `XFF_MODE=strict` (explicit) → strict (even when list is empty,
 *    in which case all proxy headers will be rejected — useful as a
 *    "deny all proxies" stance for direct-internet deployments)
 *  - no override + TRUSTED_PROXIES non-empty → strict
 *  - no override + TRUSTED_PROXIES empty → off
 */
function resolveXffMode(
    explicit: XffMode | undefined,
    hasTrustedList: boolean,
): XffMode {
    if (explicit === "off" || explicit === "strict" || explicit === "legacy") {
        return explicit
    }
    return hasTrustedList ? "strict" : "off"
}

/**
 * The XFF mode an operator asked for, or undefined when none was: the config
 * value first, then the XFF_MODE env override. Empty means unset. The
 * constructor and the boot check (xffModeProblem) both read the mode here. A
 * value that is not one of the three modes is ignored by `resolveXffMode`, so
 * it is not returned.
 */
export function explicitXffMode(
    configValue?: string | null,
    env: Record<string, string | undefined> = process.env,
): XffMode | undefined {
    const configMode =
        configValue && configValue.length > 0 ? configValue : undefined
    const mode = configMode ?? env.XFF_MODE
    return mode === "off" || mode === "strict" || mode === "legacy"
        ? mode
        : undefined
}

export class RateLimiter {
    public ipRequests = new Map<string, RateLimitData>()
    /** Signature checks running per source; an entry lives while one runs. */
    private verifiesInFlight = new Map<string, number>()
    public config: RateLimitConfig
    /** Identity confirmTx requests per client address in the current block. */
    private confirmsThisBlock = new Map<string, { block: number; count: number }>()
    public cleanupInterval: Timer
    private static instance: RateLimiter
    /**
     * Loopback addresses that bypass proxy-header handling. When a header
     * value is loopback (in legacy and strict mode) we never trust it as a
     * "real" client identifier; we skip it and fall through to the next
     * header, then the socket peer (which itself is whitelisted by
     * `isLoopbackIP` further down the pipeline if it's also loopback). Only
     * the socket peer can make a request local.
     */
    private local_ips = ["127.0.0.1", "::1", "::ffff:127.0.0.1", "localhost"]

    private isLocalHeaderValue(value: string): boolean {
        return this.local_ips.includes(value) || isLoopbackIP(value)
    }

    /** Resolved trusted-proxy CIDRs. Empty when no list configured. */
    private trustedProxies: TrustedProxyCIDR[]
    /** Final XFF mode after env + explicit-config resolution. */
    private xffMode: XffMode
    /**
     * Last time we emitted an XFF-rejection log line for a given socket IP.
     * Used to sample-rate the warning (max 1 / minute / source) so a hostile
     * client cannot flood logs. Cleared by `destroy()`.
     */
    private xffRejectLastLog = new Map<string, number>()
    /**
     * The mode is "off" only because TRUSTED_PROXIES is empty (no explicit
     * XFF_MODE). A Caddy started without docker-compose.proxy.yml lands here
     * and makes every client share its counter; the hint names the fix.
     */
    private xffOffByDefault = false
    private unlistedProxyHintAt = 0
    /** Staked validator keys as of the last signed request; lowercase. */
    private validatorKeys: ReadonlySet<string> = new Set()
    /** The set is empty because the network has no validator rows, not because they could not be read. */
    private noValidatorRows = false
    private validatorSetRetryAt = 0
    private validatorRefresh: Promise<void> | null = null

    constructor(config: RateLimitConfig) {
        this.config = config

        // Prefer the explicit config list (loader pre-parses TRUSTED_PROXIES
        // into core.trustedProxies). Fall back to reading the env var
        // directly so tests can stub the constructor without the full
        // loader pipeline.
        const fromConfig =
            config.trustedProxies && config.trustedProxies.length > 0
                ? config.trustedProxies
                : undefined
        const fromEnv = process.env.TRUSTED_PROXIES
            ? process.env.TRUSTED_PROXIES.split(",")
                  .map(s => s.trim())
                  .filter(s => s.length > 0)
            : []
        this.trustedProxies = parseTrustedProxies(fromConfig ?? fromEnv)

        // Config may pass "" to mean "auto" — explicitXffMode coerces it to
        // unset so the env-var override is consulted next.
        this.xffMode = resolveXffMode(
            explicitXffMode(config.xffMode),
            this.trustedProxies.length > 0,
        )

        this.xffOffByDefault =
            this.xffMode === "off" &&
            explicitXffMode(config.xffMode) === undefined

        this.announceXffMode()

        // Clean up expired entries every 15 minutes
        this.cleanupInterval = setInterval(
            () => {
                this.cleanup()
                this.dumpIPs()
            },
            15 * 60 * 1000,
        )

        void this.loadIPs()
    }

    /**
     * Emit a single startup line documenting the active XFF mode + trust
     * list. Loud for legacy mode (the insecure option), informational for
     * strict, warning for off when no trust list is set.
     */
    private announceXffMode(): void {
        const count = this.trustedProxies.length
        if (this.xffMode === "legacy") {
            log.error(
                "[Rate Limiter] XFF_MODE=legacy — proxy headers trusted from " +
                    "ANY source. This is INSECURE; set TRUSTED_PROXIES or " +
                    "remove XFF_MODE=legacy to enable the safe default.",
            )
            return
        }
        if (this.xffMode === "strict") {
            log.info(
                `[Rate Limiter] XFF_MODE=strict — honoring proxy headers from ` +
                    `${count} trusted CIDR(s)`,
            )
            return
        }
        // off
        if (count > 0) {
            log.warning(
                "[Rate Limiter] XFF_MODE=off but TRUSTED_PROXIES is set — " +
                    "proxy headers will still be IGNORED (explicit off wins). " +
                    "Remove the override or set XFF_MODE=strict to honor them.",
            )
        } else {
            log.warning(
                "[Rate Limiter] XFF_MODE=off (no TRUSTED_PROXIES configured) — " +
                    "X-Forwarded-For / X-Real-IP / CF-Connecting-IP are ignored. " +
                    "Set TRUSTED_PROXIES to enable proxy-aware client IPs.",
            )
        }
    }

    /**
     * A forwarding header from a private address with no trust list is
     * almost always the operator's own reverse proxy left out of
     * TRUSTED_PROXIES. Logged at most once per 10 minutes for the whole
     * node, and never for public sources, so clients cannot fill the log.
     */
    private hintUnlistedProxy(socketIp: string): void {
        const now = Date.now()
        if (now - this.unlistedProxyHintAt < 10 * 60_000) return
        let range: string
        try {
            range = ipaddr.parse(socketIp).range()
        } catch {
            return
        }
        if (range !== "private" && range !== "uniqueLocal") return
        this.unlistedProxyHintAt = now
        log.warning(
            `[Rate Limiter] X-Forwarded-For from ${socketIp} ignored: TRUSTED_PROXIES is empty, ` +
                "so every client behind that proxy shares its rate-limit counter. " +
                "Behind the bundled Caddy start with `./run --docker --proxy` or set " +
                "COMPOSE_FILE=docker-compose.yml:docker-compose.proxy.yml in .env; " +
                "behind another proxy list its address in TRUSTED_PROXIES " +
                "(docs/runbooks/proxy-setup.md).",
        )
    }

    /**
     * Sample-rate logger for XFF-rejection events. At most one log line
     * per source socket IP per minute.
     */
    private logXffRejection(socketIp: string, reason: string): void {
        const now = Date.now()
        const last = this.xffRejectLastLog.get(socketIp) ?? 0
        if (now - last < 60_000) return
        this.xffRejectLastLog.set(socketIp, now)
        log.warning(
            `[Rate Limiter] XFF rejected from ${socketIp}: ${reason}`,
        )
    }

    /**
     * How long an IP stays blocked. A missing or non-positive configured
     * value falls back to the default: a block that expires the moment it
     * is set, or never gets a valid expiry, would not block at all.
     */
    /**
     * The 429 for a signed request whose source is blocked on the bucket the
     * request counts against, or null. Read only: nothing is counted here.
     */
    private overRequestBudget(req: Request, clientIP: string, identity: string): Response | null {
        if (this.isTrustedInternalRequest(req, clientIP)) return null
        // A key exempt once verified (whitelisted, or a validator) is let
        // through to prove itself; a false claim fails verification and is
        // counted in that key's own failure bucket.
        if (this.claimsExemptKey(identity)) return null
        const data = this.ipRequests.get(bucketKey(this.bucketFor(this.getMethodFromRequest(req)), clientIP))
        const now = Date.now()
        if (!data?.blocked || !(data.blockExpiry > now)) return null
        data.refusedWhileBlocked = (data.refusedWhileBlocked ?? 0) + 1
        return this.blockedResponse(Math.ceil((data.blockExpiry - now) / 1000), "IP blocked due to rate limiting")
    }

    /**
     * Takes one of the source's in-flight verify slots. Returns the release,
     * or null when the source already has its limit running. A claim of a
     * validator key gets its own, larger allowance, so a source faking one
     * cannot take the slots of an honest client behind the same address.
     */
    private startVerify(req: Request, clientIP: string, exemptClaim: boolean): (() => void) | null {
        if (this.isTrustedInternalRequest(req, clientIP)) return () => {}
        const key = `${exemptClaim ? "exempt" : "open"}${BUCKET_SEPARATOR}${rateLimitSubject(clientIP)}`
        const limit = exemptClaim
            ? RATE_LIMIT_EXEMPT_VERIFIES_IN_FLIGHT
            : RATE_LIMIT_VERIFIES_IN_FLIGHT
        const running = this.verifiesInFlight.get(key) ?? 0
        if (running >= limit) return null
        this.verifiesInFlight.set(key, running + 1)
        let released = false
        return () => {
            if (released) return
            released = true
            const left = (this.verifiesInFlight.get(key) ?? 1) - 1
            if (left > 0) this.verifiesInFlight.set(key, left)
            else this.verifiesInFlight.delete(key)
        }
    }

    /** Whether a signed request's identity names a key exempt once verified. */
    private claimsExemptKey(identity: string): boolean {
        const claimedKey = identityKey(identity).publicKeyHex
        return (
            isKeyWhitelisted(claimedKey, this.config.whitelistedKeys) ||
            this.isTrustedPeerKey(claimedKey)
        )
    }

    /** Logs how many requests a block refused, once it is over. */
    private logBlockEnd(clientIP: string, ipData: RateLimitData): void {
        const refused = ipData.refusedWhileBlocked ?? 0
        delete ipData.refusedWhileBlocked
        if (refused > 0) {
            log.warning(
                `[Rate Limiter] Block on IP ${clientIP} ended; it refused ${refused} request(s)`,
            )
        }
    }

    private blockDurationMs(): number {
        const configured = this.config.blockDurationMs
        return Number.isFinite(configured) && configured > 0
            ? configured
            : RATE_LIMIT_DEFAULT_BLOCK_DURATION_MS
    }

    /** Which counter a request method draws on. */
    private bucketFor(method: string | null): string {
        return method && this.config.methodLimits[method]
            ? method
            : DEFAULT_BUCKET
    }

    private getLimitForBucket(bucket: string): MethodLimitConfig {
        const at = bucket.indexOf(BUCKET_KEY_SEPARATOR)
        const name = at > 0 ? bucket.slice(0, at) : bucket
        return name === DEFAULT_BUCKET
            ? this.config.defaultLimit
            : this.config.methodLimits[name] || this.config.defaultLimit
    }

    /** The counter a method keeps for an IP, if it has one. */
    public getEntry(method: string, ip: string): RateLimitData | undefined {
        return this.ipRequests.get(bucketKey(this.bucketFor(method), ip))
    }

    public setEntry(method: string, ip: string, data: RateLimitData): void {
        this.ipRequests.set(bucketKey(this.bucketFor(method), ip), data)
    }

    /**
     * Keeps the number of counters bounded when requests keep arriving from
     * new sources. Past the cap the counters with the oldest window start go,
     * live blocks last so a flood cannot wash its own block away. A tenth of
     * the cap is dropped at once so this does not run on every new source.
     */
    private makeRoomForCounter(now: number): void {
        const max = this.config.maxTrackedCounters ?? RATE_LIMIT_MAX_TRACKED_COUNTERS
        if (this.ipRequests.size < max) return

        const ranked = [...this.ipRequests.entries()].sort(([, a], [, b]) => {
            const aLive = a.blocked && a.blockExpiry > now ? 1 : 0
            const bLive = b.blocked && b.blockExpiry > now ? 1 : 0
            return aLive - bLive || a.firstRequest - b.firstRequest
        })
        const drop = Math.max(1, Math.floor(max / 10))
        for (const [key] of ranked.slice(0, drop)) {
            this.ipRequests.delete(key)
        }
        log.warning(
            `[Rate Limiter] ${max} counters tracked; dropped the ${drop} oldest`,
        )
    }

    /**
     * Drop counters that no longer hold anything: those whose block (if any)
     * has run out and whose OWN bucket's window has passed. A short-window
     * counter's age says nothing about a long-window one, so each entry is
     * judged against the window it was counted in.
     */
    private cleanup(): void {
        const now = Date.now()
        const expiredKeys: string[] = []

        for (const [key, data] of this.ipRequests.entries()) {
            const parts = splitBucketKey(key)
            if (!parts) {
                // Legacy blocked_ips.json keys have no bucket and cannot be mapped.
                expiredKeys.push(key)
                continue
            }

            // A live block is kept whatever the window says.
            if (data.blocked && data.blockExpiry > now) {
                continue
            }
            // A block that ran out with no request after it is reported here.
            if (data.refusedWhileBlocked) this.logBlockEnd(parts.ip, data)

            // Past its block the entry still carries the count of its
            // window, which is what holds a long-window cap.
            const { windowMs } = this.getLimitForBucket(parts.bucket)
            if (now - data.firstRequest > windowMs) {
                expiredKeys.push(key)
            }
        }

        expiredKeys.forEach(key => this.ipRequests.delete(key))

        if (expiredKeys.length > 0) {
            log.info(
                `[Rate Limiter] Cleaned up ${expiredKeys.length} expired counters`,
            )
        }
    }

    private async dumpIPs(): Promise<void> {
        const filePath = "blocked_ips.json"
        // get all RateLimitData for all IPs as an object of IP: RateLimitData
        const allIPs: Record<string, RateLimitData> = {}
        for (const [ip, data] of this.ipRequests.entries()) {
            allIPs[ip] = data
        }
        try {
            await fs.promises.writeFile(filePath, JSON.stringify(allIPs))
        } catch (error) {
            log.error(`[Rate Limiter] Failed to dump IPs: ${error}`)
        }
    }

    private async loadIPs(): Promise<void> {
        const filePath = "blocked_ips.json"

        try {
            const data: Record<string, RateLimitData> = JSON.parse(
                await fs.promises.readFile(filePath, "utf8"),
            )

            // load each IP and its RateLimitData to this.ipRequests
            for (const [key, rateLimitData] of Object.entries(data)) {
                // Legacy blocked_ips.json keys have no bucket and cannot be mapped.
                if (!splitBucketKey(key)) continue
                this.ipRequests.set(key, rateLimitData)
            }

            log.info(
                `[Rate Limiter] Loaded ${
                    Object.keys(data).length
                } blocked IPs from ${filePath}`,
            )
        } catch (error) {
            const errorMsg = error instanceof Error ? error.message : String(error)
            log.warning(
                `[Rate Limiter] Failed to load blocked IPs from ${filePath}: ${errorMsg}`,
            )
        }
    }

    /**
     * Resolve the client IP for rate-limit bucketing.
     *
     * Behaviour depends on `this.xffMode`:
     *  - "off":    use the socket peer address; proxy headers ignored.
     *  - "strict": honor X-Forwarded-For / X-Real-IP / CF-Connecting-IP iff
     *              the socket peer matches a CIDR in TRUSTED_PROXIES. Parses
     *              XFF right-to-left so a chain of trusted hops collapses to
     *              the left-most non-trusted address (the real client).
     *              Rejected headers fall back to the socket peer and emit a
     *              sample-rated warning.
     *  - "legacy": pre-fix behaviour (XFF / XRI trusted unconditionally).
     *              Insecure; opt-in only.
     *
     * Returned address is normalised via `normalizeIP` so that representation
     * variants (mapped IPv6, bracketed forms, embedded ports) collapse to a
     * single bucket key.
     */
    public getClientIP(req: Request, server: Server): string {
        // A whitelisted gateway signed the client address it forwards for.
        const gateway = getGatewayContext(req)
        if (gateway) return normalizeIP(gateway.clientIP)

        const socketAddr = server.requestIP(req)?.address ?? ""
        const socketIp = socketAddr ? normalizeIP(socketAddr) : "unknown"

        if (this.xffMode === "off") {
            if (this.xffOffByDefault && req.headers.has("x-forwarded-for")) {
                this.hintUnlistedProxy(socketIp)
            }
            return socketIp
        }

        const forwardedFor = req.headers.get("x-forwarded-for")
        const realIp = req.headers.get("x-real-ip")
        const cfIp = req.headers.get("cf-connecting-ip")

        if (this.xffMode === "legacy") {
            // Check the normalised value, the same string the whitelist sees.
            if (forwardedFor) {
                const firstIp = normalizeIP(forwardedFor.split(",")[0].trim())
                if (firstIp && !this.isLocalHeaderValue(firstIp)) {
                    return firstIp
                }
            }
            const realIpNorm = realIp ? normalizeIP(realIp) : ""
            if (realIpNorm && !this.isLocalHeaderValue(realIpNorm)) {
                return realIpNorm
            }
            return socketIp
        }

        // strict mode
        if (!socketAddr) {
            // No socket peer means we cannot verify the upstream — refuse
            // to honor proxy headers, treat as anonymous.
            return socketIp
        }
        if (!isWithinTrusted(socketIp, this.trustedProxies)) {
            if (forwardedFor || realIp || cfIp) {
                this.logXffRejection(
                    socketIp,
                    "untrusted remote sent proxy headers",
                )
            }
            return socketIp
        }

        // Socket is trusted — walk XFF right-to-left, returning the
        // left-most address that is NOT itself a trusted hop or loopback.
        // Falls back to X-Real-IP, then CF-Connecting-IP (each skipped when
        // loopback), then socket. The walk examines at most the last 16
        // entries.
        if (forwardedFor) {
            const chain = forwardedFor
                .split(",")
                .map(s => s.trim())
                .filter(s => s.length > 0)
            for (let i = chain.length - 1; i >= Math.max(0, chain.length - 16); i--) {
                const candidate = normalizeIP(chain[i])
                if (
                    !isWithinTrusted(candidate, this.trustedProxies) &&
                    !this.isLocalHeaderValue(candidate)
                ) {
                    return candidate
                }
            }
        }
        for (const header of [realIp, cfIp]) {
            const ip = header ? normalizeIP(header) : ""
            if (ip && !this.isLocalHeaderValue(ip)) {
                return ip
            }
        }
        return socketIp
    }

    /**
     * Brings the validator keys to the current head; the set is cached per
     * height. Kept here because the trust check below cannot await.
     */
    public refreshValidatorKeys(): Promise<void> {
        if (
            this.validatorKeys.size === 0 &&
            Date.now() < this.validatorSetRetryAt
        ) {
            return Promise.resolve()
        }
        // Every signed request lands here before it is verified, so a burst
        // must share one read rather than start one each.
        this.validatorRefresh ??= this.loadValidatorKeys().finally(() => {
            this.validatorRefresh = null
        })
        return this.validatorRefresh
    }

    private async loadValidatorKeys(): Promise<void> {
        const now = Date.now()
        const staked = await getStakedSet()
        this.validatorKeys = staked
        if (staked.size > 0) {
            this.noValidatorRows = false
            return
        }
        // Local to the limiter: consensus callers of getStakedSet still
        // see the first validator rows at once.
        this.validatorSetRetryAt = now + EMPTY_VALIDATOR_SET_RETRY_MS
        // The cached set is also empty after a failed refresh. Only a
        // network that really has no validators gets the peer-table
        // fallback; a read failure must not open it.
        try {
            const { default: GCR } = await import("@/libs/blockchain/gcr/gcr")
            // getGCRValidatorsAtBlock answers a failed read with [].
            const rows = await GCR.getGCRValidatorsAtBlockOrThrow(
                getSharedState.lastBlockNumber ?? 0,
            )
            this.noValidatorRows = rows.length === 0
        } catch (e) {
            this.noValidatorRows = false
            log.warning(
                `[Rate Limiter] cannot read the validator set (${
                    e instanceof Error ? e.message : String(e)
                }); no peer-table exemption until it can`,
            )
        }
    }

    private isValidatorKey(publicKey: string): boolean {
        const key = publicKey.trim().toLowerCase()
        return this.validatorKeys.has(key.startsWith("0x") ? key : `0x${key}`)
    }

    /**
     * Where a failed signature check claiming `identity` is counted. The
     * per-address bucket is shared by every client behind one proxy or NAT,
     * so a key that skips the limits once verified gets a counter of its
     * own: others' failures cannot lock it out, and forged claims of it are
     * still refused before verification once over the limit. Only a forger
     * behind the same address claiming that very key can block it.
     */
    private authFailureBucketFor(identity: string): string {
        const key = identityKey(identity).publicKeyHex.trim().toLowerCase().replace(/^0x/, "")
        if (!/^[0-9a-f]+$/.test(key)) return AUTH_FAILURE_BUCKET
        const localKey = getSharedState.keypair?.publicKey
            ? uint8ArrayToHex(getSharedState.keypair.publicKey as Uint8Array)
                  .toLowerCase()
                  .replace(/^0x/, "")
            : null
        const exempt =
            key === localKey ||
            this.isValidatorKey(key) ||
            isKeyWhitelisted(key, this.config.whitelistedKeys)
        return exempt
            ? `${AUTH_FAILURE_BUCKET}${BUCKET_KEY_SEPARATOR}${key}`
            : AUTH_FAILURE_BUCKET
    }

    /** Whether `ip` is on the operator's whitelist or is loopback. */
    public isWhitelistedIP(ip: string | undefined): boolean {
        return !!ip && (isLoopbackIP(ip) || this.config.whitelistedIPs.includes(ip))
    }

    public isTrustedInternalRequest(req: Request, clientIP?: string): boolean {
        if (this.isWhitelistedIP(clientIP)) {
            return true
        }

        const authCtx = getAuthContext(req)
        if (!authCtx.verified || !authCtx.publicKey) {
            return false
        }
        return (
            this.isTrustedPeerKey(authCtx.publicKey) ||
            this.isWhitelistedKey(authCtx.publicKey)
        )
    }

    /** Whether `publicKey` is one the operator listed to bypass the limits. */
    public isWhitelistedKey(publicKey: string): boolean {
        return isKeyWhitelisted(publicKey, this.config.whitelistedKeys)
    }

    /**
     * Counts one identity confirmTx from `ip` in the current block; false
     * once `txPerBlock` are already counted there. HTTP and OmniProtocol
     * reach the same confirmTx handler and share this count, so neither
     * port gets around the other's limit.
     */
    public admitIdentityConfirm(ip: string): boolean {
        return this.admitConfirm(ip, true)
    }

    /**
     * Counts one confirmTx from `ip` in the current block; false once its
     * limit is already counted there. Identity confirms keep `txPerBlock`;
     * every other type shares `confirmsPerBlock`.
     */
    public admitConfirm(ip: string, identity: boolean): boolean {
        const limit = identity
            ? this.config.txPerBlock
            : (this.config.confirmsPerBlock ?? RATE_LIMIT_CONFIRMS_PER_BLOCK)
        return this.admitPerBlock(identity ? "identity" : "other", ip, limit)
    }

    /**
     * Counts one broadcastTx from `ip` in the current block, on its own count
     * shared by HTTP and OmniProtocol; false once `broadcastsPerBlock` are
     * already counted there.
     */
    public admitBroadcast(ip: string): boolean {
        return this.admitPerBlock(
            "broadcast",
            ip,
            this.config.broadcastsPerBlock ?? RATE_LIMIT_BROADCASTS_PER_BLOCK,
        )
    }

    private admitPerBlock(lane: string, ip: string, limit: number): boolean {
        const key = `${lane}${BUCKET_SEPARATOR}${rateLimitSubject(ip)}`
        const block = getSharedState.lastBlockNumber
        const entry = this.confirmsThisBlock.get(key)
        if (entry && entry.block === block) {
            entry.count++
            return entry.count <= limit
        }
        this.confirmsThisBlock.delete(key)
        this.confirmsThisBlock.set(key, { block, count: 1 })
        const max = this.config.maxTrackedCounters ?? RATE_LIMIT_MAX_TRACKED_COUNTERS
        // Oldest first, in insertion order, down to half: one scan per
        // max/2 new sources however many count in this block. A source cut
        // here starts its count again, which more than max/2 sources could
        // spend anyway.
        if (this.confirmsThisBlock.size > max) {
            for (const oldKey of this.confirmsThisBlock.keys()) {
                if (this.confirmsThisBlock.size <= max / 2) break
                this.confirmsThisBlock.delete(oldKey)
            }
        }
        return true
    }

    /**
     * Whether an authenticated `publicKey` is exempt from the client limits:
     * this node's own key or a staked validator's.
     */
    public isTrustedPeerKey(publicKey: string): boolean {
        const localNodePublicKey = getSharedState.keypair?.publicKey
            ? uint8ArrayToHex(
                  getSharedState.keypair.publicKey as Uint8Array,
              )
            : null

        if (localNodePublicKey && publicKey === localNodePublicKey) {
            return true
        }

        // Any node that sends hello_peer lands in the peer table, so being
        // there earns no exemption; a staked validator's does.
        if (this.isValidatorKey(publicKey)) {
            return true
        }
        // A bare development network has no validator rows, and its nodes
        // know each other only from the peer table.
        if (
            this.validatorKeys.size === 0 &&
            this.noValidatorRows &&
            !validatorsRequired()
        ) {
            return !!PeerManager.getInstance().getPeer(publicKey)
        }
        return false
    }

    private getMethodFromRequest(req: Request): string | null {
        try {
            // For GET requests, we can infer the method from the URL path
            const url = new URL(req.url)
            const path = url.pathname

            // Map URL paths to method names for rate limiting
            const pathMethodMap: Record<string, string> = {
                "/info": "info",
                "/version": "version",
                "/publickey": "publickey",
                "/connectionstring": "connectionstring",
                "/peerlist": "peerlist",
                "/public_logs": "public_logs",
                "/diagnostics": "diagnostics",
                "/genesis": "genesis",
                "/genesisBlock": "genesisblock",
                "/identities": "identities",
            }

            if (req.method === "GET" && pathMethodMap[path]) {
                return pathMethodMap[path]
            }

            // The daily POST quota has no per-minute cap, so a read route
            // left out of the map above (storage-program search, zk reads)
            // must not land in it.
            if (req.method !== "POST") {
                return "GET"
            }

            // For POST requests to root, we can't easily peek at the body
            // without consuming it, so we'll use default limits
            return "POST"
        } catch {
            return "POST"
        }
    }

    private getLimitForMethod(method: string | null): MethodLimitConfig {
        if (!method) {
            return this.config.defaultLimit
        }

        return this.getLimitForBucket(this.bucketFor(method))
    }

    public createMiddleware(): Middleware {
        return async (req, next, server) => {
            if (!this.config.enabled) {
                return await next()
            }

            // Skip rate limiting for infra/probe endpoints. LB and k8s
            // liveness/readiness probes hit /health frequently from a single
            // source IP and should never be 429-throttled. /version is small
            // and equally cheap to serve unconditionally. A signed probe is an
            // operator asking for the error details these routes keep from
            // others: it is verified and limited as any signed request.
            const path = new URL(req.url).pathname
            if (
                (path === "/health" ||
                    path === "/health/live" ||
                    path === "/health/subsystems" ||
                    path === "/version") &&
                !(req.headers.get("identity") && req.headers.get("signature"))
            ) {
                return await next()
            }

            const clientIP = this.getClientIP(req, server)
            const whitelistedIP = this.isWhitelistedIP(clientIP)

            // Check for identity/signature headers for key-based whitelisting
            const identity = req.headers.get("identity")
            const signature = req.headers.get("signature")
            const timestamp = req.headers.get("timestamp")
            const bodyHash = req.headers.get(BODY_HASH_HEADER)
            const audience = req.headers.get(AUDIENCE_HEADER)
            let verifyResult: VerificationResult | null = null

            if (identity && signature) {
                await this.refreshValidatorKeys()
                const failureBucket = whitelistedIP
                    ? null
                    : this.authFailureBucketFor(identity)

                // A source past the failure limit is refused before another
                // verification is spent on it.
                const failures = failureBucket
                    ? this.ipRequests.get(bucketKey(failureBucket, clientIP))
                    : undefined
                if (failures?.blocked && failures.blockExpiry > Date.now()) {
                    return this.blockedResponse(
                        Math.ceil((failures.blockExpiry - Date.now()) / 1000),
                        "IP blocked due to rate limiting",
                    )
                }

                // So is a source already over its request budget: a valid
                // signature would not get it served, so none is verified.
                const overBudget = this.overRequestBudget(req, clientIP, identity)
                if (overBudget) return overBudget

                // AUDIT C3b — once nonceEnforcement is active, require the
                // timestamp-bound auth signature (kills the static replayable
                // token). Pre-fork keeps the legacy bare-pubkey verification so
                // re-sync / old chains stay byte-identical.
                const requireTimestampBinding = isForkActive(
                    "nonceEnforcement",
                    getSharedState.lastBlockNumber ?? 0,
                )
                const exemptClaim = this.claimsExemptKey(identity)
                const release = this.startVerify(req, clientIP, exemptClaim)
                if (!release) {
                    return this.blockedResponse(1, "Too many signed requests in flight")
                }
                try {
                    verifyResult = await verifySignature(
                        identity,
                        signature,
                        timestamp,
                        requireTimestampBinding,
                        bodyHash,
                        audience,
                        { reserved: exemptClaim },
                    )
                } finally {
                    release()
                }

                if (verifyResult.busy) {
                    return new Response(
                        JSON.stringify({ error: verifyResult.error }),
                        {
                            status: 503,
                            headers: { "Content-Type": "application/json", "Retry-After": "1" },
                        },
                    )
                }

                if (!verifyResult.valid) {
                    log.error(
                        `[Rate Limiter] Invalid signature: ${verifyResult.error}`,
                    )
                    // Verification is the costly part of a request, so a
                    // failed one is counted rather than answered for free.
                    // A sound request that names another node is no failure
                    // of its signer: it draws on the request limit of the
                    // address it came from, as an unsigned request does.
                    const requestBucket = whitelistedIP
                        ? null
                        : this.bucketFor(this.getMethodFromRequest(req))
                    const counted = verifyResult.forAnotherNode
                        ? requestBucket
                        : failureBucket
                    if (counted) {
                        const limited = this.consume(
                            counted,
                            clientIP,
                            Date.now(),
                        )
                        if (limited) return limited
                    }
                    return new Response(
                        JSON.stringify({
                            error: "Invalid signature",
                            details: verifyResult.error,
                        }),
                        {
                            status: 401,
                            headers: { "Content-Type": "application/json" },
                        },
                    )
                }

                // Attach verified auth context to request for handler to use
                setAuthContext(req, {
                    verified: true,
                    identity: verifyResult.identity,
                    publicKey: verifyResult.publicKey,
                    algorithm: verifyResult.algorithm,
                    bodyHash: verifyResult.bodyHash ?? null,
                    audienceBound: verifyResult.audienceBound ?? false,
                    timestamp: verifyResult.timestamp,
                })
            }

            // Check if key is whitelisted
            if (
                verifyResult &&
                verifyResult.publicKey &&
                isKeyWhitelisted(
                    verifyResult.publicKey,
                    this.config.whitelistedKeys,
                )
            ) {
                log.info(
                    `[Rate Limiter] Whitelisted key: ${verifyResult.publicKey}, bypassing rate limiting`,
                )
                return await next()
            }

            // Skip rate limiting for whitelisted IPs
            if (this.isTrustedInternalRequest(req, clientIP)) {
                return await next()
            }

            const method = this.getMethodFromRequest(req)
            const limited = this.consume(
                this.bucketFor(method),
                clientIP,
                Date.now(),
            )
            if (limited) return limited

            return await next()
        }
    }

    private blockedResponse(retryAfterSeconds: number, error: string): Response {
        return new Response(
            JSON.stringify({ error, retryAfter: retryAfterSeconds }),
            {
                status: 429,
                headers: {
                    "Content-Type": "application/json",
                    "Retry-After": retryAfterSeconds.toString(),
                },
            },
        )
    }

    /**
     * Counts one request against a bucket for the client. Returns the 429
     * to send when the client is blocked or has just gone over the limit,
     * otherwise null.
     */
    private consume(
        bucket: string,
        clientIP: string,
        now: number,
    ): Response | null {
        const limit = this.getLimitForBucket(bucket)

        const counterKey = bucketKey(bucket, clientIP)
        if (!this.ipRequests.has(counterKey)) {
            this.makeRoomForCounter(now)
        }
        const ipData = this.ipRequests.get(counterKey) || {
            count: 0,
            firstRequest: now,
            blocked: false,
            lastSeenBlockNumber: 0,
            lastSeenWithinBlockCount: 0,
        }

        // The block ending does not forgive the count: a long-window cap
        // (the daily POST quota) must hold through the block, and the
        // window reset below is what clears it once the window is over.
        if (ipData.blocked && !(ipData.blockExpiry > now)) {
            ipData.blocked = false
            delete ipData.blockExpiry
            this.logBlockEnd(clientIP, ipData)
        }

        const isBlocked = ipData.blocked

        // Check if IP is currently blocked. One line when the block starts
        // and one when it ends: a line per refused request would let the
        // refused flood itself fill the log pipe.
        if (isBlocked) {
            const remainingTime = Math.ceil(
                (ipData.blockExpiry - now) / 1000,
            )
            ipData.refusedWhileBlocked = (ipData.refusedWhileBlocked ?? 0) + 1

            return this.blockedResponse(
                remainingTime,
                "IP blocked due to rate limiting",
            )
        }

        // Reset window if expired
        if (now - ipData.firstRequest > limit.windowMs) {
            ipData.count = 0
            ipData.firstRequest = now
            ipData.blocked = false
            delete ipData.blockExpiry
        }

        ipData.count++

        // Block if limit exceeded
        if (ipData.count > limit.maxRequests) {
            const blockMs = this.blockDurationMs()
            ipData.blocked = true
            ipData.blockExpiry = now + blockMs

            log.warning(
                `[Rate Limiter] IP ${clientIP} exceeded limit (${ipData.count}/${limit.maxRequests}) and blocked for ${blockMs}ms`,
            )

            this.ipRequests.set(counterKey, ipData)

            return this.blockedResponse(
                Math.ceil(blockMs / 1000),
                "Rate limit exceeded",
            )
        }

        this.ipRequests.set(counterKey, ipData)

        // Log high usage (above 80% of limit)
        if (ipData.count > limit.maxRequests * 0.8) {
            log.warning(
                `[Rate Limiter] High usage from IP ${clientIP}: ${ipData.count}/${limit.maxRequests}`,
            )
        }

        return null
    }

    /**
     * Return the current rate-limit window state for a given IP. Used by
     * server_rpc to surface `X-RateLimit-{Limit,Remaining,Reset}` headers
     * on POST `/` responses so SDK clients can self-throttle.
     *
     * Returns null when the IP has no active window yet (no requests seen).
     */
    public getCurrentLimits(ip: string): {
        limit: number
        remaining: number
        resetEpochSeconds: number
    } | null {
        const ipData = this.getEntry("POST", ip)
        if (!ipData) {
            return null
        }

        // Match middleware: POST `/` resolves to the "POST" method bucket,
        // falling back to defaultLimit when not configured explicitly.
        const limitConfig = this.getLimitForMethod("POST")
        const limit = limitConfig.maxRequests
        const remaining = Math.max(0, limit - ipData.count)
        const resetEpochSeconds = Math.floor(
            (ipData.firstRequest + limitConfig.windowMs) / 1000,
        )

        return { limit, remaining, resetEpochSeconds }
    }

    public getStats(): {
        totalIPs: number
        blockedIPs: number
        activeRequests: number
    } {
        const now = Date.now()
        const allIPs = new Set<string>()
        const blocked = new Set<string>()
        let activeRequests = 0

        for (const [key, data] of this.ipRequests.entries()) {
            const parts = splitBucketKey(key)
            if (!parts) continue
            allIPs.add(parts.ip)
            if (data.blocked && data.blockExpiry && now < data.blockExpiry) {
                blocked.add(parts.ip)
            }
            const { windowMs } = this.getLimitForBucket(parts.bucket)
            if (now - data.firstRequest < windowMs) {
                activeRequests += data.count
            }
        }

        return {
            totalIPs: allIPs.size,
            blockedIPs: blocked.size,
            activeRequests,
        }
    }

    /** Lifts the block on every counter the IP has, across all buckets. */
    public unblockIP(ips: string[]): Record<string, boolean> {
        const results: Record<string, boolean> = {}
        const bySubject = new Map<string, string[]>()
        for (const ip of ips) {
            results[ip] = false
            const subject = rateLimitSubject(ip)
            bySubject.set(subject, [...(bySubject.get(subject) ?? []), ip])
        }

        for (const [key, ipData] of this.ipRequests.entries()) {
            const parts = splitBucketKey(key)
            const asked = parts ? bySubject.get(parts.ip) : undefined
            if (!asked || !ipData.blocked) continue
            this.logBlockEnd(parts!.ip, ipData)
            ipData.blocked = false
            delete ipData.blockExpiry
            ipData.count = 0
            ipData.firstRequest = Date.now()
            for (const ip of asked) results[ip] = true
        }

        for (const ip of ips) {
            if (results[ip]) {
                log.info(`[Rate Limiter] Manually unblocked IP ${ip}`)
            }
        }

        return results
    }

    public destroy(): void {
        if (this.cleanupInterval) {
            clearInterval(this.cleanupInterval)
        }
        this.ipRequests.clear()
        this.xffRejectLastLog.clear()
    }

    /** Exposed for tests / diagnostics — read-only view of resolved mode. */
    public getXffMode(): XffMode {
        return this.xffMode
    }

    /** Exposed for tests / diagnostics — number of resolved trusted CIDRs. */
    public getTrustedProxyCount(): number {
        return this.trustedProxies.length
    }

    static getInstance(): RateLimiter {
        if (!this.instance) {
            this.instance = new RateLimiter(getSharedState.rateLimitConfig)
        }

        return this.instance
    }
}
