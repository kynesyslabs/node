import { describe, expect, it } from "bun:test"
import { InFlightCap, l2psHistoryReads, pageReads } from "./inFlightCap"

const ok = { result: 200, response: "built", require_reply: false, extra: null }

describe("a node-wide in-flight cap", () => {
    it("answers 503 busy past its limit and frees a slot when a build ends", async () => {
        const cap = new InFlightCap(2)
        let release = () => {}
        const gate = new Promise<void>(resolve => (release = resolve))
        const slow = () => gate.then(() => ok)

        const first = cap.run(slow)
        const second = cap.run(slow)
        const third = await cap.run(slow)
        expect(third.result).toBe(503)
        expect((third.response as any).error).toBe("busy")

        release()
        expect((await first).result).toBe(200)
        expect((await second).result).toBe(200)
        expect((await cap.run(async () => ok)).result).toBe(200)
    })

    it("frees the slot of a build that throws", async () => {
        const cap = new InFlightCap(1)
        await expect(cap.run(async () => { throw new Error("read failed") })).rejects.toThrow("read failed")
        expect((await cap.run(async () => ok)).result).toBe(200)
    })
})

describe("L2PS history admission", () => {
    it("reserves active and waiting capacity for trusted peer reads", async () => {
        let release!: () => void
        const held = new Promise<void>(resolve => { release = resolve })
        const ok = { result: 200, response: [], extra: {} }
        let active = 0
        let peak = 0
        const anonymous = async () => {
            peak = Math.max(peak, ++active)
            await held
            active--
            return ok
        }
        // Four IPs each request two active reads and one queued read.
        const calls = Array.from({ length: 12 }, (_, i) =>
            l2psHistoryReads.run(`ip:192.0.2.${i % 4}`, anonymous),
        )
        await Promise.resolve()
        const initial = active
        // Six calls are already waiting. Fill the anonymous queue and overflow it.
        for (let i = 0; i < 192; i++) {
            calls.push(l2psHistoryReads.run(`ip:198.51.100.${i}`, anonymous))
        }
        let served = 0
        const peers = Array.from({ length: 3 }, () =>
            l2psHistoryReads.run("trusted:key:abc", async () => {
                served++
                return ok
            }),
        )
        // The third read must get through the queue before any IP releases.
        await new Promise(resolve => setTimeout(resolve, 0))
        const beforeRelease = served
        release()
        const replies = await Promise.all(calls)
        const peerReplies = await Promise.all(peers)
        expect(initial).toBe(6)
        expect(peak).toBe(6)
        expect(beforeRelease).toBe(3)
        expect(peerReplies.map(reply => reply.result)).toEqual([200, 200, 200])
        expect(replies.filter(reply => reply.result === 200)).toHaveLength(6 + 192)
        expect(replies.filter(reply => reply.result === 503)).toHaveLength(6)
    })
})

describe("block and transaction page reads", () => {
    it("keep four active slots for validators while outsiders hold the rest", async () => {
        let release!: () => void
        const held = new Promise<void>(resolve => { release = resolve })
        let active = 0
        const read = async () => {
            active++
            await held
            active--
            return ok
        }
        // Eight outside callers ask for two pages each: only twelve run
        const outsiders = Array.from({ length: 16 }, (_, i) => pageReads.run(`ip:192.0.2.${i % 8}`, read))
        await Promise.resolve()
        expect(active).toBe(12)
        // A validator syncing from us still gets its pages now
        const validator = [pageReads.run("trusted:key:v1", read), pageReads.run("trusted:key:v1", read)]
        await Promise.resolve()
        expect(active).toBe(14)
        release()
        const replies = await Promise.all([...outsiders, ...validator])
        expect(replies.every(reply => reply.result === 200)).toBe(true)
    })
})
