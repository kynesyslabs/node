import { describe, expect, it } from "bun:test"
import {
    UNSIGNED_NODE_CALL_CONNECTION_BYTES,
    UNSIGNED_NODE_CALL_IP_BYTES,
    UNSIGNED_NODE_CALL_IP_WINDOW_MS,
} from "../constants"
import { NodeCallBudget, newNodeCallConnectionBucket } from "./nodeCallBudget"

describe("unsigned NODE_CALL byte budget", () => {
    it("hints about 90 ms for one 68 KiB page after the burst", () => {
        const budget = new NodeCallBudget()
        const connection = newNodeCallConnectionBucket()
        const ip = "198.51.100.10"
        expect(budget.accept(ip, connection, UNSIGNED_NODE_CALL_IP_BYTES, 0)).toBe(true)
        expect(budget.accept(ip, connection, 68 * 1024, 0)).toBe(false)
        expect(budget.retryAfterMs(ip, connection, 68 * 1024, 0)).toBeGreaterThanOrEqual(80)
        expect(budget.retryAfterMs(ip, connection, 68 * 1024, 0)).toBeLessThanOrEqual(100)
    })

    it("counts bytes on one connection", () => {
        const budget = new NodeCallBudget()
        const connection = newNodeCallConnectionBucket()
        expect(budget.accept("198.51.100.1", connection, UNSIGNED_NODE_CALL_CONNECTION_BYTES, 0)).toBe(true)
        expect(budget.accept("198.51.100.1", connection, 1, 0)).toBe(false)
    })

    it("counts reconnects from one IP within the window", () => {
        const budget = new NodeCallBudget()
        const first = newNodeCallConnectionBucket()
        const second = newNodeCallConnectionBucket()
        const half = UNSIGNED_NODE_CALL_IP_BYTES / 2
        expect(budget.accept("198.51.100.2", first, half, 0)).toBe(true)
        expect(budget.accept("198.51.100.2", second, half, 1)).toBe(true)
        expect(budget.accept("198.51.100.2", second, 2048, 2)).toBe(false)
        expect(budget.accept("198.51.100.2", second, 1, UNSIGNED_NODE_CALL_IP_WINDOW_MS)).toBe(true)
        expect(budget.accept("198.51.100.3", newNodeCallConnectionBucket(), 1, 2)).toBe(true)
    })

    it("does not grant a second full budget across a window boundary", () => {
        const budget = new NodeCallBudget()
        const connection = newNodeCallConnectionBucket()
        const ip = "198.51.100.4"
        expect(budget.accept(ip, connection, 1, 0)).toBe(true)
        expect(budget.accept(ip, connection, UNSIGNED_NODE_CALL_IP_BYTES - 1, 9_999)).toBe(true)
        expect(budget.accept(ip, connection, UNSIGNED_NODE_CALL_IP_BYTES, 10_001)).toBe(false)
        // A reconnect starts with full connection tokens, but shares the same IP bucket.
        expect(budget.accept(ip, newNodeCallConnectionBucket(), UNSIGNED_NODE_CALL_IP_BYTES, 10_001)).toBe(false)
    })

    it("keeps the connection bucket smooth when the IP changes", () => {
        const budget = new NodeCallBudget()
        const connection = newNodeCallConnectionBucket()
        expect(budget.accept("198.51.100.5", connection, 1, 0)).toBe(true)
        expect(budget.accept("198.51.100.6", connection, UNSIGNED_NODE_CALL_CONNECTION_BYTES - 1, 9_999)).toBe(true)
        expect(budget.accept("198.51.100.7", connection, UNSIGNED_NODE_CALL_CONNECTION_BYTES, 10_001)).toBe(false)
    })

    it("shares one bucket across IPv6 addresses in the same /64", () => {
        const budget = new NodeCallBudget()
        expect(budget.accept("2001:db8:abcd:12::1", newNodeCallConnectionBucket(), UNSIGNED_NODE_CALL_IP_BYTES, 0)).toBe(true)
        expect(budget.accept("2001:0db8:abcd:0012:ffff::2", newNodeCallConnectionBucket(), 1, 0)).toBe(false)
        expect(budget.accept("2001:db8:abcd:13::1", newNodeCallConnectionBucket(), 1, 0)).toBe(true)
    })

    it("shares the IPv4 bucket with an IPv4-mapped IPv6 address", () => {
        const budget = new NodeCallBudget()
        expect(budget.accept("198.51.100.8", newNodeCallConnectionBucket(), UNSIGNED_NODE_CALL_IP_BYTES, 0)).toBe(true)
        expect(budget.accept("::ffff:198.51.100.8", newNodeCallConnectionBucket(), 1, 0)).toBe(false)
        expect(budget.accept("::ffff:c633:6408", newNodeCallConnectionBucket(), 1, 0)).toBe(false)
        expect(budget.accept("198.51.100.9", newNodeCallConnectionBucket(), 1, 0)).toBe(true)
    })
})
