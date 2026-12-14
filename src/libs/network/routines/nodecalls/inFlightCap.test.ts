import { describe, expect, it } from "bun:test"
import { InFlightCap } from "./inFlightCap"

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
