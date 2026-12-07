/**
 * The `secretaryPassOver` fork ships dormant: it changes which secretary the
 * members of a committee follow at a height. The mainnet genesis template
 * and the devnet genesis schedule it at 0, and the launch checks list it.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import { isForkActive } from "@/forks/forkGates"
import { DEFAULT_FORK_CONFIG, cloneDefaultForkConfig, type ForkConfigByName } from "@/forks/forkConfig"
import { ForkConfigValidationError, loadForkConfigFromGenesis } from "@/forks/loadForkConfig"
import { getSharedState } from "@/utilities/sharedState"
import { MAINNET_FORKS } from "../../scripts/launch-go-no-go"
import devnetGenesis from "../../testing/devnet/genesis.devnet.json"
import template from "../../docs/mainnet/genesis.template.json"

describe("secretaryPassOver fork config", () => {
    let saved: ForkConfigByName

    beforeEach(() => {
        saved = getSharedState.forkConfig
        getSharedState.forkConfig = cloneDefaultForkConfig()
    })

    afterEach(() => {
        getSharedState.forkConfig = saved
    })

    it("is inactive by default", () => {
        expect(DEFAULT_FORK_CONFIG.secretaryPassOver.activationHeight).toBeNull()
        expect(isForkActive("secretaryPassOver", 0)).toBe(false)
        expect(isForkActive("secretaryPassOver", 1_000_000)).toBe(false)
    })

    it("is copied, not shared, by the default clone", () => {
        const a = cloneDefaultForkConfig()
        a.secretaryPassOver.activationHeight = 5
        expect(cloneDefaultForkConfig().secretaryPassOver.activationHeight).toBeNull()
    })

    it("is scheduled at 0 by the mainnet template and the devnet genesis, and listed for launch", () => {
        expect((template.forks as Record<string, { activationHeight: unknown }>).secretaryPassOver).toEqual({
            activationHeight: 0,
        })
        loadForkConfigFromGenesis(devnetGenesis)
        expect(isForkActive("secretaryPassOver", 0)).toBe(true)
        expect(MAINNET_FORKS).toContain("secretaryPassOver")
    })

    it("applies from its height", () => {
        loadForkConfigFromGenesis({ forks: { secretaryPassOver: { activationHeight: 100 } } })
        expect(isForkActive("secretaryPassOver", 99)).toBe(false)
        expect(isForkActive("secretaryPassOver", 100)).toBe(true)
    })

    it("refuses a malformed activation height", () => {
        for (const activationHeight of [-1, 1.5, "0"]) {
            expect(() =>
                loadForkConfigFromGenesis({ forks: { secretaryPassOver: { activationHeight } } }),
            ).toThrow(ForkConfigValidationError)
        }
    })
})
