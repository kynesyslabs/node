/**
 * The `identityQuorum` fork ships dormant: it changes which txs a committee
 * member forges with. The mainnet genesis template and the devnet genesis
 * schedule it at 0.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import { isForkActive } from "@/forks/forkGates"
import { DEFAULT_FORK_CONFIG, cloneDefaultForkConfig, type ForkConfigByName } from "@/forks/forkConfig"
import { ForkConfigValidationError, loadForkConfigFromGenesis } from "@/forks/loadForkConfig"
import { identityQuorumActive } from "@/forks/identityQuorumGate"
import { getSharedState } from "@/utilities/sharedState"
import devnetGenesis from "../../testing/devnet/genesis.devnet.json"
import template from "../../docs/mainnet/genesis.template.json"

describe("identityQuorum fork config", () => {
    let saved: ForkConfigByName

    beforeEach(() => {
        saved = getSharedState.forkConfig
        getSharedState.forkConfig = cloneDefaultForkConfig()
    })

    afterEach(() => {
        getSharedState.forkConfig = saved
    })

    it("is inactive by default", () => {
        expect(DEFAULT_FORK_CONFIG.identityQuorum.activationHeight).toBeNull()
        expect(identityQuorumActive(0)).toBe(false)
        expect(identityQuorumActive(1_000_000)).toBe(false)
    })

    it("is copied, not shared, by the default clone", () => {
        const a = cloneDefaultForkConfig()
        a.identityQuorum.activationHeight = 5
        expect(cloneDefaultForkConfig().identityQuorum.activationHeight).toBeNull()
    })

    it("is scheduled at 0 by the mainnet template and the devnet genesis", () => {
        expect((template.forks as Record<string, { activationHeight: unknown }>).identityQuorum.activationHeight).toBe(0)
        loadForkConfigFromGenesis(devnetGenesis)
        expect(isForkActive("identityQuorum", 0)).toBe(true)
    })

    it("judges a round at the height of the block it forges", () => {
        loadForkConfigFromGenesis({ forks: { identityQuorum: { activationHeight: 100 } } })
        expect(identityQuorumActive(99)).toBe(false)
        expect(identityQuorumActive(100)).toBe(true)
    })

    it("refuses a malformed activation height", () => {
        for (const activationHeight of [-1, 1.5, "0"]) {
            expect(() =>
                loadForkConfigFromGenesis({ forks: { identityQuorum: { activationHeight } } }),
            ).toThrow(ForkConfigValidationError)
        }
    })
})
