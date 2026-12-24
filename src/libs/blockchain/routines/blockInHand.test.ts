import { describe, expect, it } from "bun:test"

import { heightInHand, holdHeight } from "./blockInHand"

describe("blockInHand", () => {
    it("reports a height in hand until every holder releases it", async () => {
        expect(heightInHand(7)).toBeNull()
        const first = holdHeight(7)
        const second = holdHeight(7)
        const waiting = heightInHand(7)
        expect(waiting).not.toBeNull()
        let done = false
        void waiting!.then(() => (done = true))

        first()
        first()
        await Promise.resolve()
        expect(done).toBe(false)
        expect(heightInHand(7)).not.toBeNull()

        second()
        await waiting
        expect(done).toBe(true)
        expect(heightInHand(7)).toBeNull()
        expect(heightInHand(8)).toBeNull()
    })
})
