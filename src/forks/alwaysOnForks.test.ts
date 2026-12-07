/**
 * `canonicalAddresses` is always on, so a genesis written before it was
 * folded into the base rules, with the fork at 0, must still boot. Any other
 * height would mean history this build applies differently.
 */
import { describe, expect, it, mock } from "bun:test"

const quiet = Object.fromEntries(
    ["debug", "info", "warning", "warn", "error", "only", "custom"].map(level => [level, () => {}]),
)
mock.module("@/utilities/logger", () => ({ __esModule: true, default: quiet }))

const { loadForkConfigFromGenesis } = await import("@/forks/loadForkConfig")
const { getSharedState } = await import("@/utilities/sharedState")

describe("a genesis that still lists canonicalAddresses", () => {
    it("boots when it is at 0, and keeps the fork unknown", () => {
        expect(() => loadForkConfigFromGenesis({ forks: { canonicalAddresses: { activationHeight: 0 } } })).not.toThrow()
        expect(Object.hasOwn(getSharedState.forkConfig, "canonicalAddresses")).toBe(false)
    })

    it("boots when it is dormant", () => {
        expect(() => loadForkConfigFromGenesis({ forks: { canonicalAddresses: { activationHeight: null } } })).not.toThrow()
    })

    it("refuses any later height", () => {
        expect(() => loadForkConfigFromGenesis({ forks: { canonicalAddresses: { activationHeight: 5 } } })).toThrow(
            /does not know/,
        )
    })

    it("still refuses another unknown fork at 0", () => {
        expect(() => loadForkConfigFromGenesis({ forks: { noSuchFork: { activationHeight: 0 } } })).toThrow(/does not know/)
    })
})
