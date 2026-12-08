/**
 * A byte-capped getTxsByHashes reply serves a prefix of its batch; the
 * caller asks again for the rest until every hash is served, a reply serves
 * none of its batch, or the caller stops.
 */

import { describe, expect, it } from "bun:test"
import { fetchTxsInBatches } from "./txBatchFetch"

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
