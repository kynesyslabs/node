/**
 * A byte-capped getTxsByHashes reply serves a prefix of its batch; the
 * caller asks again for the rest until every hash is served, a reply serves
 * none of its batch, or the caller stops.
 */

import { describe, expect, it } from "bun:test"
import { contiguousBatch, fetchTxsInBatches, txFetchBudgetMs } from "./txBatchFetch"

/** A source that serves at most `perReply` of the hashes it holds. */
function source(holds: string[], perReply: number) {
    const asked: string[][] = []
    const got: string[] = []
    const ask = async (batch: string[]) => {
        asked.push(batch)
        const served = batch.filter(hash => holds.includes(hash)).slice(0, perReply)
        got.push(...served)
        return served
    }
    return { ask, asked, got }
}

describe("fetchTxsInBatches", () => {
    it("retries a 10 second hint within a real 4 second deadline", async () => {
        let calls = 0
        const complete = await fetchTxsInBatches(["a"], 1, async batch => {
            calls++
            return calls === 1 ? { retryAfterMs: 10_000 } : batch
        }, { deadline: Date.now() + 4_000 })
        expect(complete).toBe(true)
        expect(calls).toBe(2)
    })

    it("retries a busy batch without dropping its hashes", async () => {
        let calls = 0
        const complete = await fetchTxsInBatches(["a", "b"], 2, async batch => {
            calls++
            return calls === 1 ? { retryAfterMs: 1 } : batch
        }, { deadline: Date.now() + 1_000 })
        expect(complete).toBe(true)
        expect(calls).toBe(2)
    })
    it("gives up a source after three busy or lost retries", async () => {
        let calls = 0
        const complete = await fetchTxsInBatches(["a"], 1, async () => {
            calls++
            return { retryAfterMs: 1 }
        }, { deadline: Date.now() + 1_000 })
        expect(complete).toBe(false)
        expect(calls).toBe(4)
    })
    it("ends a busy backoff promptly when the caller stops", async () => {
        let stop = false
        let calls = 0
        setTimeout(() => { stop = true }, 10)
        const started = Date.now()
        const complete = await fetchTxsInBatches(["a"], 1, async () => {
            calls++
            return { retryAfterMs: 2_000 }
        }, { stop: () => stop, deadline: started + 5_000 })
        expect(complete).toBe(false)
        expect(calls).toBe(1)
        expect(Date.now() - started).toBeLessThan(500)
    })
    it("asks again for what a cut reply left out", async () => {
        const hashes = ["a", "b", "c", "d", "e"]
        const s = source(hashes, 2)

        await fetchTxsInBatches(hashes, 5, s.ask)

        expect(s.got.sort()).toEqual(hashes)
        expect(s.asked).toEqual([
            ["a", "b", "c", "d", "e"],
            ["c", "d", "e"],
            ["e"],
        ])
    })

    it("gives up a hash the source does not hold instead of looping", async () => {
        const s = source(["a", "b"], 1)

        await fetchTxsInBatches(["a", "x", "b"], 3, s.ask)

        expect(s.got.sort()).toEqual(["a", "b"])
        expect(s.asked.length).toBeLessThanOrEqual(4)
    })

    it("keeps the remaining batches after one serves nothing", async () => {
        const s = source(["c"], 10)

        await fetchTxsInBatches(["a", "b", "c"], 2, s.ask)

        expect(s.got).toEqual(["c"])
        expect(s.asked).toEqual([["a", "b"], ["c"]])
    })

    it("stops when the caller returns null", async () => {
        const asked: string[][] = []
        await fetchTxsInBatches(["a", "b", "c"], 1, async batch => {
            asked.push(batch)
            return null
        })
        expect(asked).toEqual([["a"]])
    })

    it("asks for each hash once however often it is listed", async () => {
        const s = source(["a", "b"], 10)

        await fetchTxsInBatches(["a", "b", "a"], 10, s.ask)

        expect(s.asked).toEqual([["a", "b"]])
    })
})

describe("a source that serves one hash per reply", () => {
    const hashes = Array.from({ length: 50 }, (_, i) => `h${i}`)

    it("is no longer asked once the deadline passes", async () => {
        let now = 0
        const realNow = Date.now
        Date.now = () => now
        try {
            const src = source(hashes, 1)
            const slow = async (batch: string[]) => {
                now += 3_000
                return src.ask(batch)
            }
            const complete = await fetchTxsInBatches(hashes, 10, slow, { deadline: 10_000 })
            expect(complete).toBe(false)
            expect(src.asked.length).toBe(4)
        } finally {
            Date.now = realNow
        }
    })

    it("is no longer asked once the caller says stop", async () => {
        const src = source(hashes, 1)
        const complete = await fetchTxsInBatches(hashes, 10, src.ask, {
            stop: () => src.asked.length >= 2,
        })
        expect(complete).toBe(false)
        expect(src.asked.length).toBe(2)
    })

    it("says a fetch asked to the end is complete", async () => {
        const src = source(hashes, 10)
        expect(await fetchTxsInBatches(hashes, 10, src.ask, { deadline: Date.now() + 60_000 })).toBe(true)
        expect(src.got.length).toBe(50)
    })
})

describe("txFetchBudgetMs", () => {
    it("is a minute plus 2 ms a hash, at most ten minutes", () => {
        expect(txFetchBudgetMs(0)).toBe(60_000)
        expect(txFetchBudgetMs(1_000)).toBe(62_000)
        expect(txFetchBudgetMs(1_000_000)).toBe(600_000)
    })
})

describe("contiguousBatch", () => {
    const block = (number: number, previousHash: string) => ({
        number,
        hash: `b${number}`,
        content: { previousHash },
    })
    const chain = [block(10, "b9"), block(11, "b10"), block(12, "b11")]

    it("keeps the run asked for, in order, whatever order it came in", () => {
        expect(contiguousBatch([chain[2], chain[0], chain[1]], 10, 3)).toEqual(chain)
    })

    it("drops blocks past the limit and outside the range", () => {
        const extra = [...chain, block(13, "b12"), block(500, "x"), block(9, "b8")]
        expect(contiguousBatch(extra, 10, 3)).toEqual(chain)
    })

    it("stops at the first block not linked to the one before", () => {
        const forged = { ...block(11, "forged"), hash: "b11" }
        expect(contiguousBatch([chain[0], forged, chain[2]], 10, 3)).toEqual([chain[0]])
    })

    it("keeps nothing when the first block asked for is missing", () => {
        expect(contiguousBatch([chain[1], chain[2]], 10, 3)).toEqual([])
    })

    it("keeps the first copy of a number served twice", () => {
        const twin = { ...block(11, "b10"), hash: "other" }
        expect(contiguousBatch([chain[0], chain[1], twin], 10, 2)).toEqual([chain[0], chain[1]])
    })
})
