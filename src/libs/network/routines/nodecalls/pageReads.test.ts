/**
 * Block and transaction pages are megabytes each, so how many are built at
 * once is bounded per caller (its key, else its address) and node-wide. A
 * caller past its share waits its turn; past the waiting room it is told
 * busy. A validator is a caller like any other.
 */
import { describe, expect, test } from "bun:test"
import { callerKey, KeyedInFlightCap } from "./inFlightCap"

const ok = { result: 200, response: [], require_reply: false, extra: null }

/** Work that finishes when its `done` is called. */
function gate() {
    let done!: () => void
    const finished = new Promise<void>(resolve => (done = resolve))
    let started = false
    const work = async () => {
        started = true
        await finished
        return { ...ok }
    }
    return { work, done: () => done(), started: () => started }
}

const tick = () => new Promise(r => setTimeout(r, 0))

describe("KeyedInFlightCap", () => {
    test("one caller's burst runs its share at a time; the rest wait, then are busy", async () => {
        const cap = new KeyedInFlightCap(2, 16, 3, 100, 5_000)
        const calls = Array.from({ length: 10 }, () => gate())
        const answers = calls.map(c => cap.run("key:a", c.work))
        await tick()

        expect(calls.filter(c => c.started()).length).toBe(2)
        // 2 running, 3 waiting, 5 refused at once
        const settled = await Promise.all(
            answers.map(a => Promise.race([a, tick().then(() => null)])),
        )
        expect(settled.filter(a => a?.result === 503).length).toBe(5)

        calls[0].done()
        await tick()
        expect(calls.filter(c => c.started()).length).toBe(3)
        for (const c of calls) c.done()
        const results = await Promise.all(answers)
        expect(results.filter(r => r.result === 200).length).toBe(5)
    })

    test("another caller is not held up by the first one's queue", async () => {
        const cap = new KeyedInFlightCap(2, 16, 3, 100, 5_000)
        const a = Array.from({ length: 5 }, () => gate())
        a.forEach(c => void cap.run("key:a", c.work))
        const b = gate()
        const answer = cap.run("key:b", b.work)
        await tick()

        expect(b.started()).toBe(true)
        b.done()
        expect((await answer).result).toBe(200)
        for (const c of a) c.done()
    })

    test("the node-wide limit holds across callers", async () => {
        const cap = new KeyedInFlightCap(2, 4, 1, 1, 5_000)
        const calls = Array.from({ length: 6 }, () => gate())
        const answers = calls.map((c, i) => cap.run(`ip:${i}`, c.work))
        await tick()

        expect(calls.filter(c => c.started()).length).toBe(4)
        // One waits in the room for one; the last is busy
        const last = await Promise.race([answers[5], tick().then(() => null)])
        expect(last?.result).toBe(503)
        for (const c of calls) c.done()
        await Promise.all(answers)
    })

    test("a waiter past its wait is answered busy and its place freed", async () => {
        const cap = new KeyedInFlightCap(1, 16, 1, 100, 20)
        const first = gate()
        const running = cap.run("key:a", first.work)
        const waited = await cap.run("key:a", gate().work)

        expect(waited.result).toBe(503)
        first.done()
        await running
        const next = gate()
        const answer = cap.run("key:a", next.work)
        await tick()
        expect(next.started()).toBe(true)
        next.done()
        expect((await answer).result).toBe(200)
    })

    test("a failing reply frees its slot", async () => {
        const cap = new KeyedInFlightCap(1, 16, 0, 0, 20)
        await expect(
            cap.run("key:a", async () => {
                throw new Error("db down")
            }),
        ).rejects.toThrow("db down")
        expect((await cap.run("key:a", async () => ({ ...ok }))).result).toBe(200)
    })
})

describe("callerKey", () => {
    test("a proven key in either spelling, else the address", () => {
        expect(callerKey("0xAB", "1.2.3.4")).toBe(callerKey("ab", "5.6.7.8"))
        expect(callerKey("", "1.2.3.4")).toBe("ip:1.2.3.4")
        expect(callerKey("", "1.2.3.4")).not.toBe(callerKey("", "1.2.3.5"))
    })
})
