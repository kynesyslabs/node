/**
 * getDomainProof is unsigned and makes the node resolve and dial a host the
 * caller names. Each call takes a slot of the node's outbound fetch budget,
 * per caller (IPv4 address or IPv6 /64) and node-wide, so one caller with a
 * slow origin cannot hold an unbounded number of lookups and sockets open.
 */
import { afterEach, beforeEach, describe, expect, it, jest, mock } from "bun:test"

const quietLog = { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), warning: jest.fn(), error: jest.fn(), only: jest.fn() }
mock.module("@/utilities/logger", () => ({ __esModule: true, default: quietLog }))
mock.module("src/utilities/logger", () => ({ __esModule: true, default: quietLog }))

/** Fetches the stub has started, and the gate that holds them. */
let started: string[] = []
let gate: Promise<void> | null = null
let fetchThrows = false
const realDomain = await import("@/libs/abstraction/web2/domain")
mock.module("@/libs/abstraction/web2/domain", () => ({
    ...realDomain,
    fetchDomainProof: async (url: string) => {
        started.push(url)
        if (gate) await gate
        if (fetchThrows) throw new Error("connect timeout")
        return { hostname: new URL(url).hostname, body: "demos-proof" }
    },
}))

const { handlerRegistry } = await import("./index")
const { Web2FetchLimiter, WEB2_FETCH_LIMITED } = await import("@/features/web2/web2FetchLimiter")
const { Config } = await import("src/config")

const url = (n: number) => `https://h${n}.example.org/.well-known/demos-cci.txt`
const call = (n: number, ip: string) => handlerRegistry.getDomainProof({ url: url(n) }, { result: 200, response: null, require_reply: false, extra: null } as any, "", ip)

beforeEach(() => {
    started = []
    gate = null
    fetchThrows = false
    Web2FetchLimiter.resetInstance()
})
afterEach(() => Web2FetchLimiter.resetInstance())

describe("getDomainProof admission", () => {
    it("refuses a caller past its in-flight limit before resolving the host, and admits it again once one ends", async () => {
        const perCaller = Config.getInstance().outbound.web2MaxInflightPerCaller
        let release = () => {}
        gate = new Promise<void>(r => (release = r))
        const held = Array.from({ length: perCaller }, (_, i) => call(i, "203.0.113.7"))
        await Promise.resolve()

        const refused = await call(99, "203.0.113.7")
        expect(refused.result).toBe(429)
        expect((refused.response as any).error).toBe(WEB2_FETCH_LIMITED)
        expect((refused.response as any).reason).toBe("caller-inflight")
        expect(started).toHaveLength(perCaller)

        // Another caller is not held behind the first
        const other = call(100, "198.51.100.4")
        release()
        expect((await other).result).toBe(200)
        expect((await Promise.all(held)).every(r => r.result === 200)).toBe(true)
        expect((await call(101, "203.0.113.7")).result).toBe(200)
    })

    it("counts every address of one IPv6 /64 as one caller", async () => {
        const perCaller = Config.getInstance().outbound.web2MaxInflightPerCaller
        let release = () => {}
        gate = new Promise<void>(r => (release = r))
        const held = Array.from({ length: perCaller }, (_, i) => call(i, `2001:db8:1:2::${i + 1}`))
        await Promise.resolve()
        expect((await call(99, "2001:db8:1:2::ffff")).result).toBe(429)
        release()
        await Promise.all(held)
    })

    it("refuses every caller once the node-wide limit is reached", async () => {
        const total = Config.getInstance().outbound.web2MaxInflightTotal
        let release = () => {}
        gate = new Promise<void>(r => (release = r))
        const held = Array.from({ length: total }, (_, i) => call(i, `192.0.2.${i + 1}`))
        await Promise.resolve()
        const refused = await call(999, "198.51.100.200")
        expect(refused.result).toBe(429)
        expect((refused.response as any).reason).toBe("node-inflight")
        expect(started).toHaveLength(total)
        release()
        await Promise.all(held)
    })

    it("frees the slot of a fetch that fails", async () => {
        fetchThrows = true
        const perCaller = Config.getInstance().outbound.web2MaxInflightPerCaller
        for (let i = 0; i < perCaller + 1; i++) expect((await call(i, "203.0.113.9")).result).toBe(400)
        fetchThrows = false
        expect((await call(50, "203.0.113.9")).result).toBe(200)
    })

    it("still refuses a malformed URL without taking a slot", async () => {
        const r = await handlerRegistry.getDomainProof({ url: "http://h.example.org/.well-known/demos-cci.txt" }, { result: 200 } as any, "", "203.0.113.7")
        expect(r.result).toBe(400)
        expect(Web2FetchLimiter.instance.stats().inflightTotal).toBe(0)
    })
})
