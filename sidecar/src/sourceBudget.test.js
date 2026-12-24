import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { SourceBudget } from "./sourceBudget.js"

describe("sidecar per-source budget", () => {
    it("stops one peer at its byte burst and refills it over time, leaving other peers alone", () => {
        let t = 0
        const budget = new SourceBudget({ messagesPerSec: 100, messageBurst: 100, bytesPerSec: 1000, byteBurst: 4000 }, () => t)
        for (let i = 0; i < 4; i++) assert.equal(budget.take("a", 1000), true)
        assert.equal(budget.take("a", 1000), false)
        assert.equal(budget.take("b", 1000), true)
        t += 1000
        assert.equal(budget.take("a", 1000), true)
        assert.equal(budget.take("a", 1000), false)
    })

    it("stops one peer at its message burst", () => {
        const budget = new SourceBudget({ messagesPerSec: 1, messageBurst: 2, bytesPerSec: 1e9, byteBurst: 1e9 }, () => 0)
        assert.equal(budget.take("a", 1), true)
        assert.equal(budget.take("a", 1), true)
        assert.equal(budget.take("a", 1), false)
    })

    it("drains a peer into debt down to one burst, so it waits for the refill", () => {
        let t = 0
        const budget = new SourceBudget({ messagesPerSec: 100, messageBurst: 100, bytesPerSec: 1000, byteBurst: 4000 }, () => t)
        budget.drain("a", 100_000)
        assert.equal(budget.take("a", 1), false)
        t += 4000
        assert.equal(budget.take("a", 1), false)
        t += 1000
        assert.equal(budget.take("a", 1000), true)
        assert.equal(budget.take("b", 1000), true)
    })
})
