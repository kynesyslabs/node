/**
 * committeeEvidence reads the bound committee, the peerlistFloor bar and the
 * secretaryPassOver target, so a genesis must schedule all three at its
 * height or earlier.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import { isForkActive } from "@/forks/forkGates"
import { cloneDefaultForkConfig } from "@/forks/forkConfig"
import { ForkConfigValidationError, loadForkConfigFromGenesis } from "@/forks/loadForkConfig"
import { getSharedState } from "@/utilities/sharedState"
import devnetGenesis from "../../testing/devnet/genesis.devnet.json"
import launchGenesis from "../../docs/mainnet/genesis.template.json"

const RULES = { committeeBinding: { activationHeight: 0 }, peerlistFloor: { activationHeight: 0 }, secretaryPassOver: { activationHeight: 0 } }

describe("committeeEvidence fork config", () => {
    let saved: typeof getSharedState.forkConfig
    beforeEach(() => {
        saved = getSharedState.forkConfig
        getSharedState.forkConfig = cloneDefaultForkConfig()
    })
    afterEach(() => {
        getSharedState.forkConfig = saved
    })

    it("is inactive by default", () => {
        expect(getSharedState.forkConfig.committeeEvidence.activationHeight).toBeNull()
        expect(isForkActive("committeeEvidence", 1_000_000)).toBe(false)
    })

    it("activates with its rules at a genesis height of 0", () => {
        loadForkConfigFromGenesis({ forks: { ...RULES, committeeEvidence: { activationHeight: 0 } } })
        expect(isForkActive("committeeEvidence", 0)).toBe(true)
    })

    for (const rule of Object.keys(RULES)) {
        it(`refuses a genesis that schedules it without ${rule} or before it`, () => {
            const without = { ...RULES, committeeEvidence: { activationHeight: 5 } } as Record<string, unknown>
            delete without[rule]
            expect(() => loadForkConfigFromGenesis({ forks: without })).toThrow(ForkConfigValidationError)
            const later = { ...RULES, [rule]: { activationHeight: 6 }, committeeEvidence: { activationHeight: 5 } }
            expect(() => loadForkConfigFromGenesis({ forks: later })).toThrow(ForkConfigValidationError)
        })
    }

    it("is active from block 0 on the devnet genesis", () => {
        loadForkConfigFromGenesis(devnetGenesis)
        expect(isForkActive("committeeEvidence", 0)).toBe(true)
    })

    it("is at 0 in the mainnet genesis template", () => {
        expect((launchGenesis as any).forks.committeeEvidence).toEqual({ activationHeight: 0 })
    })
})
