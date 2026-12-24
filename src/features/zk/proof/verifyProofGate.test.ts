import { describe, expect, it } from "bun:test"
import {
    VERIFY_PROOF_BURST,
    VERIFY_PROOF_NODE_BURST,
    VERIFY_PROOF_NODE_PER_SEC,
    VerifyProofGate,
} from "./verifyProofGate"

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

describe("verifyProof node-wide budget", () => {
    it("caps pairings for all clients together, however many addresses send them", async () => {
        let now = 1_000
        const gate = new VerifyProofGate(() => now)
        const results = []
        for (let i = 0; i < VERIFY_PROOF_NODE_BURST + 4; i++) {
            results.push(await gate.run(`ip:${i}`, async () => true))
        }
        expect(results.filter(r => r.ran)).toHaveLength(VERIFY_PROOF_NODE_BURST)
        const refused = results.find(r => !r.ran)
        expect(refused).toMatchObject({ ran: false, status: 503 })
        expect((refused as { retryAfterMs: number }).retryAfterMs).toBeGreaterThan(0)
        now += 1_000
        const after = []
        for (let i = 0; i < VERIFY_PROOF_NODE_PER_SEC + 2; i++) {
            after.push(await gate.run(`ip:new-${i}`, async () => true))
        }
        expect(after.filter(r => r.ran)).toHaveLength(VERIFY_PROOF_NODE_PER_SEC)
    })

    it("answers a proof that failed without verifying it again, from any address", async () => {
        const gate = new VerifyProofGate()
        let pairings = 0
        const verify = async () => {
            pairings++
            return false
        }
        expect(await gate.run("ip:a", verify, "proof-1")).toEqual({ ran: true, value: false })
        for (let i = 0; i < 50; i++) {
            expect(await gate.run(`ip:${i}`, verify, "proof-1")).toEqual({ ran: true, value: false, cached: true })
        }
        expect(pairings).toBe(1)
        // A valid proof is not remembered
        let valid = 0
        for (let i = 0; i < 3; i++) await gate.run("ip:b", async () => ++valid > 0, "proof-2")
        expect(valid).toBe(3)
        // Nor is one the verifier failed to judge: the error reaches the caller
        let broken = 0
        const failing = async (): Promise<boolean> => {
            broken++
            throw new Error("Cryptographic verification system error")
        }
        for (let i = 0; i < 2; i++) await expect(gate.run(`ip:c${i}`, failing, "proof-3")).rejects.toThrow("system error")
        expect(broken).toBe(2)
    })

    it("lets timers and I/O run between queued pairings", async () => {
        const gate = new VerifyProofGate()
        const order: string[] = []
        const busy = (name: string, during?: () => void) => async () => {
            const until = performance.now() + 15
            while (performance.now() < until) {}
            during?.()
            order.push(name)
            return true
        }
        // A request that arrives while the first pairing runs
        const arrives = () => setImmediate(() => order.push("io"))
        await Promise.all([
            gate.run("ip:1", busy("p1", arrives)),
            gate.run("ip:2", busy("p2")),
            gate.run("ip:3", busy("p3")),
        ])
        expect(order).toEqual(["p1", "io", "p2", "p3"])
    })
})
