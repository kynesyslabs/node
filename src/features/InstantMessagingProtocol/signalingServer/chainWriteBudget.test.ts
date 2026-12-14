import { describe, expect, it } from "bun:test"
import { ChainWriteBudget, type ChainWriteLimits } from "./chainWriteBudget"

const LIMITS: ChainWriteLimits = {
    perSenderPerSecond: 2,
    perSenderBurst: 3,
    perAddressPerSecond: 4,
    perAddressBurst: 5,
    nodePerSecond: 8,
    nodeBurst: 8,
    maxOutstanding: 6,
}

function budget() {
    let t = 0
    const b = new ChainWriteBudget(LIMITS, () => t)
    return { b, advance: (ms: number) => (t += ms) }
}

const take = (b: ChainWriteBudget, sender: string, address: string, n: number) => {
    let admitted = 0
    for (let i = 0; i < n; i++) {
        const lease = b.admit(sender, address)
        if (lease) {
            admitted++
            lease.release()
        }
    }
    return admitted
}

describe("signalling chain write budget", () => {
    it("holds one sender to its burst, then its rate", () => {
        const { b, advance } = budget()
        expect(take(b, "k1", "a1", 10)).toBe(3)
        advance(500)
        expect(take(b, "k1", "a1", 10)).toBe(1)
    })

    it("holds fresh sender keys on one address to the address bucket", () => {
        const { b, advance } = budget()
        let admitted = 0
        for (let k = 0; k < 20; k++) admitted += take(b, `k${k}`, "a1", 3)
        expect(admitted).toBe(5)
        advance(1000)
        for (let k = 20; k < 40; k++) admitted += take(b, `k${k}`, "a1", 3)
        expect(admitted).toBe(9)
    })

    it("holds every address to the node bucket", () => {
        const { b } = budget()
        let admitted = 0
        for (let a = 0; a < 20; a++) admitted += take(b, `k${a}`, `a${a}`, 3)
        expect(admitted).toBe(8)
    })

    it("refuses past the outstanding limit until a lease is released", () => {
        const { b } = budget()
        const held = Array.from({ length: 6 }, (_, i) => b.admit(`k${i}`, `a${i}`))
        expect(held.every(Boolean)).toBe(true)
        expect(b.admit("k8", "a8")).toBeNull()
        // A second release of one lease frees nothing more
        held[0]!.release()
        held[0]!.release()
        expect(b.admit("k8", "a8")).not.toBeNull()
        expect(b.admit("k10", "a10")).toBeNull()
    })

    it("charges nothing on a refusal", () => {
        const { b } = budget()
        // k1 on a1 empties a1; k2 is then refused there again and again
        expect(take(b, "k1", "a1", 5)).toBe(3)
        expect(take(b, "k3", "a1", 5)).toBe(2)
        expect(take(b, "k2", "a1", 20)).toBe(0)
        expect(take(b, "k2", "a2", 10)).toBe(3)
    })
})
