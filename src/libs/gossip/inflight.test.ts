import { describe, expect, it } from "bun:test"

import { TopicInflight } from "./inflight"

describe("TopicInflight", () => {
    it("refuses a topic at its cap until one validation finishes", () => {
        const inflight = new TopicInflight({ txs: 2 })
        expect(inflight.claim("txs")).toBe(true)
        expect(inflight.claim("txs")).toBe(true)
        expect(inflight.claim("txs")).toBe(false)
        inflight.release("txs")
        expect(inflight.claim("txs")).toBe(true)
        expect(inflight.count("txs")).toBe(2)
    })

    it("counts topics apart and never refuses one without a cap", () => {
        const inflight = new TopicInflight({ txs: 1 })
        expect(inflight.claim("txs")).toBe(true)
        expect(inflight.claim("heights")).toBe(true)
        for (let i = 0; i < 1000; i++) expect(inflight.claim("other")).toBe(true)
        expect(inflight.claim("txs")).toBe(false)
    })

    it("does not go below zero on an extra release", () => {
        const inflight = new TopicInflight({ txs: 1 })
        inflight.release("txs")
        expect(inflight.count("txs")).toBe(0)
        expect(inflight.claim("txs")).toBe(true)
        expect(inflight.claim("txs")).toBe(false)
    })
})
