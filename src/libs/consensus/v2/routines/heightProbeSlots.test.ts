import { beforeEach, describe, expect, it } from "bun:test"

import {
    HEIGHT_PROBES_MAX,
    HEIGHT_PROBES_UNSTAKED_MAX,
    resetProbeSlots,
    takeProbeSlot,
} from "./heightProbeSlots"

beforeEach(resetProbeSlots)

describe("height probe slots", () => {
    it("gives peers outside the validator set a few slots, one per address", () => {
        expect(takeProbeSlot("198.51.100.1", false)).not.toBeNull()
        expect(takeProbeSlot("198.51.100.1", false)).toBeNull()
        for (let i = 2; i <= HEIGHT_PROBES_UNSTAKED_MAX; i++) {
            expect(takeProbeSlot(`198.51.100.${i}`, false)).not.toBeNull()
        }
        expect(takeProbeSlot("198.51.100.200", false)).toBeNull()
    })

    it("keeps the rest for validators, several of them on one host", () => {
        for (let i = 1; i <= HEIGHT_PROBES_UNSTAKED_MAX; i++) takeProbeSlot(`198.51.100.${i}`, false)
        const left = HEIGHT_PROBES_MAX - HEIGHT_PROBES_UNSTAKED_MAX
        for (let i = 0; i < left; i++) expect(takeProbeSlot("203.0.113.9", true)).not.toBeNull()
        expect(takeProbeSlot("203.0.113.9", true)).toBeNull()
    })

    it("frees a slot once, on release", () => {
        const slot = takeProbeSlot("198.51.100.1", false)!
        slot.release()
        slot.release()
        expect(takeProbeSlot("198.51.100.1", false)).not.toBeNull()
        for (let i = 0; i < HEIGHT_PROBES_MAX - 1; i++) expect(takeProbeSlot("203.0.113.9", true)).not.toBeNull()
        expect(takeProbeSlot("203.0.113.9", true)).toBeNull()
    })
})
