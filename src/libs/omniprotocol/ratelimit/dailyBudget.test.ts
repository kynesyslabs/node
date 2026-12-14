/**
 * OmniProtocol's per-second window alone lets one client send millions of
 * requests a day. The limiter also keeps the HTTP RPC's daily budget per
 * client, an IPv6 /64 counted as one.
 */

import { afterEach, describe, expect, it, mock, setSystemTime } from "bun:test"

const sharedState = {
    getSharedState: {
        omniConfig: {
            rateLimit: {
                enabled: true,
                maxConnectionsPerIP: 100,
                maxRequestsPerSecondPerIP: 1_000,
                maxRequestsPerSecondPerIdentity: 1_000,
                maxRequestsPerDayPerIP: 5,
                windowMs: 1_000,
                entryTTL: 60_000,
                cleanupInterval: 60_000,
            },
        },
    },
}
mock.module("@/utilities/sharedState", () => sharedState)
mock.module("src/utilities/sharedState", () => sharedState)

const { RateLimiter } = await import("./RateLimiter")
const { OMNI_DAILY_WINDOW_MS } = await import("../constants")

describe("OmniProtocol daily request budget", () => {
    const limiters: InstanceType<typeof RateLimiter>[] = []
    const limiter = () => {
        const l = new RateLimiter()
        limiters.push(l)
        return l
    }
    afterEach(() => {
        limiters.splice(0).forEach(l => l.stop())
        setSystemTime()
    })

    it("refuses a client past its daily requests, with the time until the window ends", () => {
        const l = limiter()
        setSystemTime(new Date(1_000_000))
        for (let i = 0; i < 5; i++) {
            setSystemTime(new Date(1_000_000 + i * 2_000))
            expect(l.checkIPRequest("198.51.100.1").allowed).toBe(true)
        }
        setSystemTime(new Date(1_000_000 + 20_000))
        const refused = l.checkIPRequest("198.51.100.1")
        expect(refused.allowed).toBe(false)
        expect(refused.reason).toContain("per day")
        expect(refused.resetIn).toBe(OMNI_DAILY_WINDOW_MS - 20_000)
        // Another client keeps its own budget.
        expect(l.checkIPRequest("198.51.100.2").allowed).toBe(true)
        // A new day opens a new window.
        setSystemTime(new Date(1_000_000 + OMNI_DAILY_WINDOW_MS))
        expect(l.checkIPRequest("198.51.100.1").allowed).toBe(true)
    })

    it("counts every address of an IPv6 /64 as one client", () => {
        const l = limiter()
        for (let i = 0; i < 5; i++) {
            setSystemTime(new Date(2_000_000 + i * 2_000))
            expect(l.checkIPRequest(`2001:db8:1:2::${i + 1}`).allowed).toBe(true)
        }
        setSystemTime(new Date(2_000_000 + 20_000))
        expect(l.checkIPRequest("2001:db8:1:2::ff").allowed).toBe(false)
        expect(l.checkIPRequest("2001:db8:1:3::1").allowed).toBe(true)
    })

    it("does not count requests the per-second window refused", () => {
        sharedState.getSharedState.omniConfig.rateLimit.maxRequestsPerSecondPerIP = 2
        try {
            const l = limiter()
            setSystemTime(new Date(3_000_000))
            const answers = Array.from({ length: 4 }, () => l.checkIPRequest("198.51.100.3").allowed)
            expect(answers).toEqual([true, true, false, false])
        } finally {
            sharedState.getSharedState.omniConfig.rateLimit.maxRequestsPerSecondPerIP = 1_000
        }
    })
})
