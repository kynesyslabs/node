import { describe, expect, it } from "bun:test"
import { FAILED_PROOFS_PER_SOURCE, ProofSources, VerificationBudget } from "../verificationBudget"

describe("proof verification budget", () => {
    it("refills continuously, so two windows cannot be spent back to back", () => {
        const budget = new VerificationBudget(15, 0, new ProofSources(100))
        let taken = 0
        for (let i = 0; i < 30; i++) if (budget.take(`a${i}`, 999) === 0) taken++
        expect(taken).toBe(15)
        // 2 ms later only a fraction of a token is back
        expect(budget.take("late", 1_001)).toBeGreaterThan(0)
        expect(budget.take("late", 1_066 + 1)).toBe(0)
    })

    it("keeps the reserve for sources whose last proof was valid", () => {
        const sources = new ProofSources(100)
        const budget = new VerificationBudget(15, 5, sources)
        sources.markProven("honest", 0)
        let open = 0
        for (let i = 0; i < 20; i++) if (budget.take(`stranger${i}`, 0) === 0) open++
        expect(open).toBe(10)
        for (let i = 0; i < 5; i++) expect(budget.take("honest", 0)).toBe(0)
        expect(budget.take("honest", 0)).toBeGreaterThan(0)
    })

    it("gives a failing source a few verifications a minute, and a failure ends proven standing", () => {
        const sources = new ProofSources(100)
        const budget = new VerificationBudget(1_000, 0, sources)
        sources.markProven("flaky", 0)
        sources.markFailed("flaky", 0)
        expect(sources.isProven("flaky", 0)).toBe(false)
        for (let i = 1; i < FAILED_PROOFS_PER_SOURCE; i++) sources.markFailed("flaky", i)
        expect(budget.take("flaky", 10)).toBeGreaterThan(0)
        expect(budget.take("someone-else", 10)).toBe(0)
        expect(budget.take("flaky", 60_001)).toBe(0)
    })

    it("tracks a bounded number of sources", () => {
        const sources = new ProofSources(10)
        for (let i = 0; i < 50; i++) sources.markProven(`s${i}`, 0)
        expect(sources.isProven("s0", 1)).toBe(false)
        expect(sources.isProven("s49", 1)).toBe(true)
    })
})
