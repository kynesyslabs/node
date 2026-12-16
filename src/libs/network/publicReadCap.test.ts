/**
 * Every node call and GCR routine runs under one per-caller in-flight cap,
 * so a reader nobody gave a cap of its own is still bounded per caller.
 * Validators, this node and the operator's whitelist are not limited by it.
 */
import { describe, expect, it, jest, mock } from "bun:test"

const VALIDATOR = "aa".repeat(32)
const refreshValidatorKeys = jest.fn(async () => undefined)
mock.module("./middleware/rateLimiter", () => ({
    RateLimiter: {
        getInstance: () => ({
            refreshValidatorKeys,
            isTrustedPeerKey: (key: string) => key === VALIDATOR,
            isWhitelistedIP: (ip?: string) => ip === "10.0.0.9",
            isWhitelistedKey: () => false,
        }),
    },
}))
const quietLog = { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), warning: jest.fn(), error: jest.fn(), only: jest.fn() }
mock.module("src/utilities/logger", () => ({ __esModule: true, default: quietLog }))

let held = 0
let release!: () => void
let gate = new Promise<void>(resolve => { release = resolve })
mock.module("./handlers", () => ({
    handlerRegistry: {
        anyReader: async (_data: unknown, response: any) => {
            held++
            await gate
            held--
            return { ...response, response: "rows" }
        },
    },
}))

const { manageNodeCall } = await import("./manageNodeCall")
const { trustedCallerKey } = await import("./publicReadCap")

const call = (sender: string, ip: string) => manageNodeCall({ message: "anyReader", data: {}, muid: "" }, sender, ip)

describe("public read cap", () => {
    it("runs four calls per outside caller, queues sixteen and turns the rest away", async () => {
        const calls = Array.from({ length: 24 }, () => call("", "203.0.113.7"))
        await Bun.sleep(10)
        expect(held).toBe(4)
        // A caller on another address is not held up by the first one
        const other = call("", "198.51.100.1")
        await Bun.sleep(10)
        expect(held).toBe(5)
        release()
        const replies = await Promise.all([...calls, other])
        expect(replies.filter(r => r.result === 503)).toHaveLength(4)
        expect(replies.filter(r => r.response === "rows")).toHaveLength(21)
        gate = new Promise<void>(resolve => { release = resolve })
    })

    it("counts an IPv6 /64 as one caller", async () => {
        const calls = Array.from({ length: 21 }, (_, i) => call("", `2001:db8:1:2::${(i + 1).toString(16)}`))
        await Bun.sleep(10)
        expect(held).toBe(4)
        release()
        const replies = await Promise.all(calls)
        expect(replies.filter(r => r.result === 503)).toHaveLength(1)
        gate = new Promise<void>(resolve => { release = resolve })
    })

    it("counts signed calls by their address, so fresh keys add no share", async () => {
        const calls = Array.from({ length: 21 }, (_, i) => call((i + 16).toString(16).padStart(64, "c"), "203.0.113.9"))
        await Bun.sleep(10)
        expect(held).toBe(4)
        release()
        const replies = await Promise.all(calls)
        expect(replies.filter(r => r.result === 503)).toHaveLength(1)
        gate = new Promise<void>(resolve => { release = resolve })
    })

    it("does not limit validators or whitelisted addresses", async () => {
        const calls = [
            ...Array.from({ length: 30 }, () => call(VALIDATOR, "203.0.113.8")),
            ...Array.from({ length: 30 }, () => call("", "10.0.0.9")),
        ]
        await Bun.sleep(10)
        expect(held).toBe(60)
        release()
        const replies = await Promise.all(calls)
        expect(replies.every(r => r.response === "rows")).toBe(true)
        gate = new Promise<void>(resolve => { release = resolve })
    })

    it("marks a validator's key for the caps that keep a share for validators", async () => {
        expect(await trustedCallerKey(VALIDATOR, "203.0.113.8")).toBe(`trusted:key:${VALIDATOR}`)
        // Keys are free: other signers are counted by their address.
        expect(await trustedCallerKey("bb".repeat(32), "203.0.113.8")).toBe("ip:203.0.113.8")
        expect(await trustedCallerKey("cc".repeat(32), "203.0.113.8")).toBe("ip:203.0.113.8")
        expect(await trustedCallerKey("bb".repeat(32))).toBe(`key:${"bb".repeat(32)}`)
        expect(await trustedCallerKey("", "203.0.113.8")).toBe("ip:203.0.113.8")
    })
})
