/**
 * Peers' merges run in their own bounded queue: one at a time per sender,
 * a short wait, and a refusal past the waiting room.
 */
import { beforeEach, describe, expect, it } from "bun:test"
import { __resetMergeBudget, inPeerMergeQueue } from "./mergeBudget"

beforeEach(() => __resetMergeBudget())

describe("inPeerMergeQueue", () => {
    it("runs one merge per sender at a time and refuses past its waiting room", async () => {
        let release!: () => void
        const gate = new Promise<void>(resolve => { release = resolve })
        let running = 0
        let most = 0
        const work = async () => {
            running++
            most = Math.max(most, running)
            await gate
            running--
            return "merged"
        }
        const calls = Array.from({ length: 4 }, () => inPeerMergeQueue("0xAA", work))
        const other = inPeerMergeQueue("0xbb", async () => "other")
        expect(await other).toEqual({ value: "other" })
        release()
        const outcomes = await Promise.all(calls)
        expect(most).toBe(1)
        expect(outcomes.filter(o => o === null)).toHaveLength(1)
        expect(outcomes.filter(o => o?.value === "merged")).toHaveLength(3)
    })
})
