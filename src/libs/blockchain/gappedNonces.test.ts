/**
 * Txs waiting on a nonce nobody has sent cannot apply, so they never pay.
 * A sender holds a few of them, the pool a bounded number of bytes of them.
 */

import { describe, expect, it } from "bun:test"
import { GappedTxs, executableChainEnd, gappedSenderRefusal } from "./gappedNonces"
import { MEMPOOL_MAX_GAPPED_PER_SENDER } from "@/utilities/constants"

describe("the executable chain of a sender", () => {
    it("runs from the confirmed nonce through each next pending nonce", () => {
        expect(executableChainEnd(7, [])).toBe(7)
        expect(executableChainEnd(7, [8, 9, 11])).toBe(9)
        expect(executableChainEnd(7, [9, 10])).toBe(7)
    })
})

describe("the txs one sender may hold waiting on an unsent nonce", () => {
    it("takes the next nonce and one right after the chain whatever else waits", () => {
        const waiting = [20, 21, 22, 23]
        expect(gappedSenderRefusal(8, 7, waiting)).toBeNull()
        expect(gappedSenderRefusal(9, 7, [8, ...waiting])).toBeNull()
    })

    it("refuses one more waiting tx past the cap", () => {
        const waiting = Array.from({ length: MEMPOOL_MAX_GAPPED_PER_SENDER }, (_, i) => 10 + i)
        expect(gappedSenderRefusal(20, 7, waiting.slice(1))).toBeNull()
        expect(gappedSenderRefusal(20, 7, waiting)).toMatch(/waits on nonce 8/)
    })
})

describe("the bytes of waiting txs the pool holds", () => {
    const none = async () => new Set<string>()

    it("refuses past the budget only after dropping the hashes no longer pooled", async () => {
        const gapped = new GappedTxs(1000)
        gapped.note("a", 600)
        gapped.note("b", 300)
        expect(await gapped.refusal(100, none)).toBeNull()

        let asked: string[] = []
        const stillPooled = async (hashes: string[]) => ((asked = hashes), new Set(["a", "b"]))
        expect(await gapped.refusal(101, stillPooled)).toMatch(/limit of 1000 bytes/)
        expect(asked).toEqual(["a", "b"])

        expect(await gapped.refusal(101, async () => new Set(["b"]))).toBeNull()
        expect(gapped.has("a")).toBe(false)
        expect(gapped.bytes).toBe(300)
    })

    it("counts a hash once, and forgets what leaves", () => {
        const gapped = new GappedTxs(1000)
        gapped.note("a", 600)
        gapped.note("a", 600)
        expect(gapped.bytes).toBe(600)
        gapped.forget("a")
        gapped.forget("a")
        expect(gapped.bytes).toBe(0)
    })
})
