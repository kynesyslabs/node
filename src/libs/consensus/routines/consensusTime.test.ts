import { describe, expect, it } from "bun:test"

import { msUntilConsensusTime } from "./consensusTime"

describe("msUntilConsensusTime", () => {
    const last = 1_000 // seconds; the next round starts at 1_010_000 ms

    it("polls at the normal rate while the round start is further than one poll away", () => {
        expect(msUntilConsensusTime(1000, 1_003_000, last, 10)).toBe(1000)
    })

    it("sleeps to just past the round start when it falls within one poll", () => {
        expect(msUntilConsensusTime(1000, 1_009_400, last, 10)).toBe(601)
        expect(msUntilConsensusTime(1000, 1_009_999, last, 10)).toBe(2)
    })

    it("polls at the normal rate once the round start has passed or no block was seen", () => {
        expect(msUntilConsensusTime(1000, 1_010_000, last, 10)).toBe(1000)
        expect(msUntilConsensusTime(1000, 1_012_345, last, 10)).toBe(1000)
        expect(msUntilConsensusTime(1000, 1_009_400, null, 10)).toBe(1000)
    })
})
