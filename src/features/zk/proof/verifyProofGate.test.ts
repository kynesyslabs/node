import { describe, expect, it } from "bun:test"
import { VERIFY_PROOF_BURST, VerifyProofGate } from "./verifyProofGate"

describe("verifyProof admission", () => {
    it("gives each client a burst, then one verification a second", async () => {
        let now = 1_000
        const gate = new VerifyProofGate(() => now)
        for (let i = 0; i < VERIFY_PROOF_BURST; i++) {
            expect(await gate.run("ip:a", async () => true)).toEqual({ ran: true, value: true })
        }
        const refused = await gate.run("ip:a", async () => true)
        expect(refused).toMatchObject({ ran: false, status: 429 })
        expect(await gate.run("ip:b", async () => true)).toEqual({ ran: true, value: true })
        now += 1_000
        expect(await gate.run("ip:a", async () => true)).toEqual({ ran: true, value: true })
    })

    it("runs one verification at a time and turns away callers past a short queue", async () => {
        const gate = new VerifyProofGate()
        let open!: () => void
        const blocked = new Promise<void>(resolve => (open = resolve))
        let running = 0
        let most = 0
        const verify = async () => {
            most = Math.max(most, ++running)
            await blocked
            running--
            return true
        }
        const calls = Array.from({ length: 10 }, (_, i) => gate.run(`ip:${i}`, verify))
        const busy = await Promise.race([calls[9], new Promise(r => setTimeout(() => r("pending"), 50))])
        expect(busy).toMatchObject({ ran: false, status: 503 })
        open()
        const results = await Promise.all(calls.slice(0, 9))
        expect(results.every(r => r.ran)).toBe(true)
        expect(most).toBe(1)
    })
})
