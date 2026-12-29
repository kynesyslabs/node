/**
 * Rate Limiter
 *
 * Implements rate limiting using sliding window algorithm.
 * Tracks both IP-based and identity-based rate limits.
 */

import { getSharedState } from "@/utilities/sharedState"
import {
    RateLimitConfig,
    RateLimitEntry,
    RateLimitResult,
    RateLimitType,
} from "./types"
import {
    RATE_LIMIT_BLOCK_DURATION_MS,
    OMNI_MIN_CONNECTIONS_PER_PRIVATE_IP,
    DEFAULT_MANUAL_BLOCK_DURATION_MS,
    OMNI_DAILY_MAX_TRACKED_CLIENTS,
    OMNI_DAILY_REQUESTS_PER_CLIENT,
    OMNI_DAILY_WINDOW_MS,
} from "../constants"
import { rateLimitSubject } from "@/libs/network/middleware/rateLimitSubject"
import { isPrivateAddress } from "@/utilities/outboundAddress"

export class RateLimiter {
    private static instance: RateLimiter | null = null
    private config: RateLimitConfig
    private ipLimits: Map<string, RateLimitEntry> = new Map()
    private identityLimits: Map<string, RateLimitEntry> = new Map()
    // Insertion order is the order windows opened: the first is the oldest.
    private dailyCounts: Map<string, { count: number; windowStart: number }> = new Map()
    private cleanupTimer?: NodeJS.Timeout

    constructor() {
        this.config = structuredClone(getSharedState.omniConfig.rateLimit)

        // Start cleanup timer
        if (this.config.enabled) {
            this.startCleanup()
        }
    }

    /** Connections one source address may hold; see OMNI_MIN_CONNECTIONS_PER_PRIVATE_IP. */
    private connectionLimit(ipAddress: string): number {
        const limit = this.config.maxConnectionsPerIP
        return isPrivateAddress(ipAddress)
            ? Math.max(limit, OMNI_MIN_CONNECTIONS_PER_PRIVATE_IP)
            : limit
    }

    /**
     * Check if a connection from an IP is allowed
     */
    checkConnection(ipAddress: string, callerName: string): RateLimitResult {
        if (!this.config.enabled) {
            return { allowed: true, currentCount: 0, limit: Infinity }
        }

        const entry = this.getOrCreateEntry(ipAddress, RateLimitType.IP)
        const now = Date.now()
        const limit = this.connectionLimit(ipAddress)

        // Update last access
        entry.lastAccess = now

        // Check if blocked
        if (entry.blocked && entry.blockExpiry && now < entry.blockExpiry) {
            return {
                allowed: false,
                reason: `[${callerName}] IP temporarily blocked. ${entry.rejectionReason}`,
                currentCount: entry.connections,
                limit,
                resetIn: entry.blockExpiry - now,
            }
        }

        // Clear block if expired
        if (entry.blocked && entry.blockExpiry && now >= entry.blockExpiry) {
            entry.blocked = false
            entry.blockExpiry = undefined
        }

        // Check connection limit
        if (entry.connections >= limit) {
            // Block IP for duration
            entry.blocked = true
            entry.blockExpiry = now + RATE_LIMIT_BLOCK_DURATION_MS
            entry.rejectionReason = `(max ${limit} connections per IP)`
            entry.connectionLimitBlock = true

            return {
                allowed: false,
                reason: `[${callerName}] too many connections from IP (max ${limit})`,
                currentCount: entry.connections,
                limit,
                resetIn: RATE_LIMIT_BLOCK_DURATION_MS,
            }
        }

        return {
            allowed: true,
            currentCount: entry.connections,
            limit,
        }
    }

    /**
     * Register a new connection from an IP
     */
    addConnection(ipAddress: string): void {
        if (!this.config.enabled) return

        const entry = this.getOrCreateEntry(ipAddress, RateLimitType.IP)
        entry.connections++
        entry.lastAccess = Date.now()
    }

    /**
     * Remove a connection from an IP
     */
    removeConnection(ipAddress: string): void {
        if (!this.config.enabled) return

        const entry = this.ipLimits.get(ipAddress)
        if (entry) {
            entry.connections = Math.max(0, entry.connections - 1)
            entry.lastAccess = Date.now()
        }
    }

    /**
     * Give back a slot held by a connection that proved it is a validator.
     * Validators behind one NAT address can fill the IP's slots while their
     * validator lookups are still running, and a socket arriving in that
     * window blocks the IP; once their slots come back, that block would
     * only lock out the validators themselves. A block for request floods
     * stays.
     */
    releaseValidatorConnection(ipAddress: string): void {
        if (!this.config.enabled) return
        this.removeConnection(ipAddress)

        const entry = this.ipLimits.get(ipAddress)
        if (
            entry?.blocked &&
            entry.connectionLimitBlock &&
            entry.connections < this.connectionLimit(ipAddress)
        ) {
            entry.blocked = false
            entry.blockExpiry = undefined
            entry.connectionLimitBlock = false
        }
    }

    /**
     * Check if a request from an IP is allowed
     */
    checkIPRequest(ipAddress: string): RateLimitResult {
        if (!this.config.enabled) {
            return { allowed: true, currentCount: 0, limit: Infinity }
        }

        const perSecond = this.checkRequest(
            ipAddress,
            RateLimitType.IP,
            this.config.maxRequestsPerSecondPerIP,
        )
        if (!perSecond.allowed) return perSecond
        return this.checkDaily(ipAddress) ?? perSecond
    }

    /**
     * The daily budget the HTTP RPC also enforces: the one-second window
     * alone lets one client send millions of requests a day to handlers
     * that call out or do heavy work. Counted per client, as HTTP counts
     * it; null when the request fits.
     */
    private checkDaily(ipAddress: string): RateLimitResult | null {
        const limit = this.config.maxRequestsPerDayPerIP ?? OMNI_DAILY_REQUESTS_PER_CLIENT
        const key = rateLimitSubject(ipAddress)
        const now = Date.now()
        let day = this.dailyCounts.get(key)
        if (!day || now - day.windowStart >= OMNI_DAILY_WINDOW_MS) {
            this.dailyCounts.delete(key)
            day = { count: 0, windowStart: now }
            this.dailyCounts.set(key, day)
            while (this.dailyCounts.size > OMNI_DAILY_MAX_TRACKED_CLIENTS) {
                this.dailyCounts.delete(this.dailyCounts.keys().next().value as string)
            }
        }
        const resetIn = day.windowStart + OMNI_DAILY_WINDOW_MS - now
        if (day.count >= limit) {
            return {
                allowed: false,
                reason: `Daily request limit exceeded for ip (max ${limit} per day)`,
                currentCount: day.count,
                limit,
                resetIn,
                daily: true,
            }
        }
        day.count++
        return null
    }

    /**
     * Check if a request from an authenticated identity is allowed
     */
    checkIdentityRequest(identity: string): RateLimitResult {
        if (!this.config.enabled) {
            return { allowed: true, currentCount: 0, limit: Infinity }
        }

        return this.checkRequest(
            identity,
            RateLimitType.IDENTITY,
            this.config.maxRequestsPerSecondPerIdentity,
        )
    }

    /**
     * Check request rate limit using sliding window
     */
    private checkRequest(
        key: string,
        type: RateLimitType,
        maxRequests: number,
    ): RateLimitResult {
        const entry = this.getOrCreateEntry(key, type)
        const now = Date.now()
        const windowStart = now - this.config.windowMs

        // Update last access
        entry.lastAccess = now

        // Check if blocked
        if (entry.blocked && entry.blockExpiry && now < entry.blockExpiry) {
            return {
                allowed: false,
                reason: `${type} temporarily blocked. ${entry.rejectionReason}`,
                currentCount: entry.timestamps.length,
                limit: maxRequests,
                resetIn: entry.blockExpiry - now,
            }
        }

        // Clear block if expired
        if (entry.blocked && entry.blockExpiry && now >= entry.blockExpiry) {
            entry.blocked = false
            entry.blockExpiry = undefined
            entry.timestamps = []
        }

        // Remove timestamps outside the current window (sliding window)
        entry.timestamps = entry.timestamps.filter(ts => ts > windowStart)

        // Check if limit exceeded
        if (entry.timestamps.length >= maxRequests) {
            // Block for duration
            entry.blocked = true
            entry.blockExpiry = now + RATE_LIMIT_BLOCK_DURATION_MS
            entry.rejectionReason = `(max ${maxRequests} requests per second)`
            entry.connectionLimitBlock = false

            return {
                allowed: false,
                reason: `Rate limit exceeded for ${type} (max ${maxRequests} requests per second)`,
                currentCount: entry.timestamps.length,
                limit: maxRequests,
                resetIn: RATE_LIMIT_BLOCK_DURATION_MS,
            }
        }

        // Add current timestamp
        entry.timestamps.push(now)

        // Calculate reset time (when oldest timestamp expires)
        const oldestTimestamp = entry.timestamps[0]
        const resetIn = oldestTimestamp + this.config.windowMs - now

        return {
            allowed: true,
            currentCount: entry.timestamps.length,
            limit: maxRequests,
            resetIn: Math.max(0, resetIn),
        }
    }

    /**
     * Get or create a rate limit entry
     */
    private getOrCreateEntry(key: string, type: RateLimitType): RateLimitEntry {
        const map =
            type === RateLimitType.IP ? this.ipLimits : this.identityLimits

        let entry = map.get(key)
        if (!entry) {
            entry = {
                timestamps: [],
                connections: 0,
                lastAccess: Date.now(),
                blocked: false,
            }
            map.set(key, entry)
        }

        return entry
    }

    /**
     * Clean up expired entries
     */
    private cleanup(): void {
        const now = Date.now()
        const expiry = now - this.config.entryTTL

        // Clean IP limits
        for (const [ip, entry] of this.ipLimits.entries()) {
            if (entry.lastAccess < expiry && entry.connections === 0) {
                this.ipLimits.delete(ip)
            }
        }

        for (const [key, day] of this.dailyCounts.entries()) {
            if (now - day.windowStart < OMNI_DAILY_WINDOW_MS) break
            this.dailyCounts.delete(key)
        }

        // Clean identity limits
        for (const [identity, entry] of this.identityLimits.entries()) {
            if (entry.lastAccess < expiry) {
                this.identityLimits.delete(identity)
            }
        }
    }

    /**
     * Start periodic cleanup
     */
    private startCleanup(): void {
        this.cleanupTimer = setInterval(() => {
            this.cleanup()
        }, this.config.cleanupInterval)
    }

    /**
     * Stop cleanup timer
     */
    stop(): void {
        if (this.cleanupTimer) {
            clearInterval(this.cleanupTimer)
            this.cleanupTimer = undefined
        }
    }

    /**
     * Get statistics
     */
    getStats(): {
        ipEntries: number
        identityEntries: number
        blockedIPs: number
        blockedIdentities: number
    } {
        let blockedIPs = 0
        for (const entry of this.ipLimits.values()) {
            if (entry.blocked) blockedIPs++
        }

        let blockedIdentities = 0
        for (const entry of this.identityLimits.values()) {
            if (entry.blocked) blockedIdentities++
        }

        return {
            ipEntries: this.ipLimits.size,
            identityEntries: this.identityLimits.size,
            blockedIPs,
            blockedIdentities,
        }
    }

    /**
     * Manually unblock an IP or identity
     */
    unblockKey(key: string, type: RateLimitType): void {
        const map =
            type === RateLimitType.IP ? this.ipLimits : this.identityLimits
        const entry = map.get(key)
        if (entry) {
            entry.blocked = false
            entry.blockExpiry = undefined
        }
    }

    /**
     * Clear all rate limit data
     */
    clear(): void {
        this.ipLimits.clear()
        this.identityLimits.clear()
    }

    static getInstance(): RateLimiter {
        if (!this.instance) {
            this.instance = new RateLimiter()
        }

        return this.instance
    }
}
