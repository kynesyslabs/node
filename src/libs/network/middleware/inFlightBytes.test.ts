import { describe, expect, it } from "bun:test"

import { InFlightBytes } from "./inFlightBytes"

describe("InFlightBytes", () => {
    it("holds each caller and all callers to their bounds until released", () => {
        const bytes = new InFlightBytes({ perCaller: 10, total: 15 })
        const a = bytes.reserve("a", 8)
        expect(a).not.toBeNull()
        expect(bytes.reserve("a", 3)).toBeNull()
        const b = bytes.reserve("b", 7)
        expect(b).not.toBeNull()
        expect(bytes.reserve("c", 1)).toBeNull()
        a!()
        a!()
        expect(bytes.inFlight()).toBe(7)
        expect(bytes.inFlight("a")).toBe(0)
        expect(bytes.reserve("c", 8)).not.toBeNull()
    })
})
