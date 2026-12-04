/**
 * The `executedTxsOnly` fork ships dormant: it changes which txs a block
 * lists. The mainnet genesis template and the devnet genesis schedule it at 0.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import { isForkActive } from "@/forks/forkGates"
import { DEFAULT_FORK_CONFIG, cloneDefaultForkConfig, type ForkConfigByName } from "@/forks/forkConfig"
import { ForkConfigValidationError, loadForkConfigFromGenesis } from "@/forks/loadForkConfig"
import { getSharedState } from "@/utilities/sharedState"
import devnetGenesis from "../../testing/devnet/genesis.devnet.json"
import template from "../../docs/mainnet/genesis.template.json"

describe("executedTxsOnly fork config", () => {
    let saved: ForkConfigByName

    beforeEach(() => {
        saved = getSharedState.forkConfig
        getSharedState.forkConfig = cloneDefaultForkConfig()
    })

    afterEach(() => {
        getSharedState.forkConfig = saved
    })

    it("is inactive by default and at every height", () => {
        expect(DEFAULT_FORK_CONFIG.executedTxsOnly.activationHeight).toBeNull()
        expect(isForkActive("executedTxsOnly", 0)).toBe(false)
        expect(isForkActive("executedTxsOnly", 1_000_000)).toBe(false)
    })

    it("is copied, not shared, by the default clone", () => {
        const a = cloneDefaultForkConfig()
        a.executedTxsOnly.activationHeight = 5
        expect(cloneDefaultForkConfig().executedTxsOnly.activationHeight).toBeNull()
    })

    it("is scheduled at 0 by the mainnet template and the devnet genesis", () => {
        expect(
            (template.forks as Record<string, { activationHeight: unknown }>).executedTxsOnly.activationHeight,
        ).toBe(0)
        loadForkConfigFromGenesis(devnetGenesis)
        expect(isForkActive("executedTxsOnly", 0)).toBe(true)
    })

    it("applies from its activation height on, and not below it", () => {
        loadForkConfigFromGenesis({ forks: { executedTxsOnly: { activationHeight: 100 } } })
        expect(isForkActive("executedTxsOnly", 99)).toBe(false)
        expect(isForkActive("executedTxsOnly", 100)).toBe(true)
    })

    it("refuses a malformed activation height", () => {
        for (const activationHeight of [-1, 1.5, "0"]) {
            expect(() =>
                loadForkConfigFromGenesis({ forks: { executedTxsOnly: { activationHeight } } }),
            ).toThrow(ForkConfigValidationError)
        }
    })
})
