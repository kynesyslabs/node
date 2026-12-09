import { describe, expect, it } from "bun:test"
import { TxRateLimiter } from "./rateLimit"

const make = (now: { t: number }, overrides = {}) =>
    new TxRateLimiter(
        {
            publisherMessages: { ratePerSec: 10, burst: 20 },
            publisherBytes: { ratePerSec: 1000, burst: 5000 },
            globalMessages: { ratePerSec: 100, burst: 30 },
            ...overrides,
        },
        () => now.t,
    )

describe("TxRateLimiter", () => {
    it("peek reports the verdict without charging", () => {
        const now = { t: 0 }
        const rl = make(now)
        for (let i = 0; i < 100; i++) expect(rl.peek("A", 10)).toBe("ok")
        for (let i = 0; i < 20; i++) expect(rl.admit("A", 10)).toBe("ok")
        expect(rl.peek("A", 10)).toBe("publisher_rate")
        expect(rl.peek("A", 10)).toBe("publisher_rate")
        expect(rl.peek("B", 6000)).toBe("publisher_bytes")
        expect(rl.admit("B", 10)).toBe("ok")
    })

    it("admits up to the burst then refuses", () => {
        const now = { t: 0 }
        const rl = make(now)
        for (let i = 0; i < 20; i++) expect(rl.admit("A", 10)).toBe("ok")
        expect(rl.admit("A", 10)).toBe("publisher_rate")
    })

    it("refills at the sustained rate", () => {
        const now = { t: 0 }
        const rl = make(now)
        for (let i = 0; i < 20; i++) rl.admit("A", 10)
        now.t = 500
        expect(rl.admit("A", 10)).toBe("ok")
        for (let i = 0; i < 4; i++) rl.admit("A", 10)
        expect(rl.admit("A", 10)).toBe("publisher_rate")
    })

    it("limits bytes independently and does not charge the message on refusal", () => {
        const now = { t: 0 }
        const rl = make(now)
        expect(rl.admit("A", 4000)).toBe("ok")
        expect(rl.admit("A", 2000)).toBe("publisher_bytes")
        expect(rl.admit("A", 1000)).toBe("ok")
    })

    it("isolates publishers and applies the global bucket", () => {
        const now = { t: 0 }
        const rl = make(now)
        for (let i = 0; i < 20; i++) expect(rl.admit("A", 1)).toBe("ok")
        for (let i = 0; i < 10; i++) expect(rl.admit("B", 1)).toBe("ok")
        expect(rl.admit("C", 1)).toBe("global_rate")
        expect(rl.admit("A", 1)).toBe("publisher_rate")
    })

    it("treats publisher keys case-insensitively", () => {
        const now = { t: 0 }
        const rl = make(now)
        for (let i = 0; i < 20; i++) rl.admit("0xAB", 1)
        expect(rl.admit("0xab", 1)).toBe("publisher_rate")
        expect(rl.size()).toBe(1)
    })

    it("evicts idle publishers when full", () => {
        const now = { t: 0 }
        const rl = make(now, { maxPublishers: 2, publisherTtlMs: 1000 })
        rl.admit("A", 1)
        now.t = 10
        rl.admit("B", 1)
        now.t = 2000
        rl.admit("C", 1)
        expect(rl.size()).toBe(1)
    })

    it("evicts the least recently seen publisher once full, keeping one still sending", () => {
        const now = { t: 0 }
        const rl = make(now, { maxPublishers: 3 })
        rl.admit("A", 1)
        now.t = 1
        rl.admit("B", 1)
        now.t = 2
        rl.admit("C", 1)
        now.t = 3
        // A sends again, so B is now the least recently seen
        for (let i = 0; i < 19; i++) rl.admit("A", 1)
        expect(rl.admit("A", 1)).toBe("publisher_rate")
        now.t = 4
        rl.admit("D", 1)
        expect(rl.size()).toBe(3)
        // A kept its spent budget: its entry was not the one evicted
        expect(rl.peek("A", 1)).toBe("publisher_rate")
    })

    it("admits a new publisher at a full table without scanning it", () => {
        const now = { t: 0 }
        const rl = make(now, { globalMessages: { ratePerSec: 1e9, burst: 1e9 } })
        for (let i = 0; i < 4096; i++) rl.admit(`p${i}`, 1)
        const started = performance.now()
        for (let i = 0; i < 20_000; i++) rl.admit(`new${i}`, 1)
        // A sort of the table per new publisher took about 10 s here
        expect(performance.now() - started).toBeLessThan(1_000)
        expect(rl.size()).toBe(4096)
    })
})
