/**
 * The `releasedTxSet` fork ships dormant: it changes which transactions a
 * committee member forges and signs. The mainnet genesis template and the
 * devnet genesis schedule it at 0, and it applies only where `blockCaps`
 * does.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import { isForkActive } from "@/forks/forkGates"
import { DEFAULT_FORK_CONFIG, cloneDefaultForkConfig, type ForkConfigByName } from "@/forks/forkConfig"
import { ForkConfigValidationError, loadForkConfigFromGenesis } from "@/forks/loadForkConfig"
import { releasedTxSetActive } from "@/forks/releasedTxSetGate"
import { getSharedState } from "@/utilities/sharedState"
import devnetGenesis from "../../testing/devnet/genesis.devnet.json"
import template from "../../docs/mainnet/genesis.template.json"

describe("releasedTxSet fork config", () => {
    let saved: ForkConfigByName

    beforeEach(() => {
        saved = getSharedState.forkConfig
        getSharedState.forkConfig = cloneDefaultForkConfig()
    })

    afterEach(() => {
        getSharedState.forkConfig = saved
    })

    it("is inactive by default", () => {
        expect(DEFAULT_FORK_CONFIG.releasedTxSet.activationHeight).toBeNull()
        expect(releasedTxSetActive(0)).toBe(false)
        expect(releasedTxSetActive(1_000_000)).toBe(false)
    })

    it("is copied, not shared, by the default clone", () => {
        const a = cloneDefaultForkConfig()
        a.releasedTxSet.activationHeight = 5
        expect(cloneDefaultForkConfig().releasedTxSet.activationHeight).toBeNull()
    })

    it("is scheduled at 0 by the mainnet template and the devnet genesis", () => {
        expect((template.forks as Record<string, { activationHeight: unknown }>).releasedTxSet.activationHeight).toBe(0)
        loadForkConfigFromGenesis(devnetGenesis)
        expect(isForkActive("releasedTxSet", 0)).toBe(true)
        expect(releasedTxSetActive(0)).toBe(true)
    })

    it("applies from its height, and only where blockCaps and nonceIntegrity apply", () => {
        loadForkConfigFromGenesis({ forks: { releasedTxSet: { activationHeight: 100 } } })
        expect(isForkActive("releasedTxSet", 100)).toBe(true)
        expect(releasedTxSetActive(100)).toBe(false)

        loadForkConfigFromGenesis({
            forks: {
                releasedTxSet: { activationHeight: 100 },
                blockCaps: { activationHeight: 150 },
                nonceIntegrity: { activationHeight: 0 },
            },
        })
        expect(releasedTxSetActive(99)).toBe(false)
        expect(releasedTxSetActive(100)).toBe(false)
        expect(releasedTxSetActive(149)).toBe(false)
        expect(releasedTxSetActive(150)).toBe(true)
    })

    it("stays dormant where a transaction may carry more than one nonce edit", () => {
        loadForkConfigFromGenesis({
            forks: { releasedTxSet: { activationHeight: 0 }, blockCaps: { activationHeight: 0 } },
        })
        expect(releasedTxSetActive(200)).toBe(false)

        loadForkConfigFromGenesis({
            forks: {
                releasedTxSet: { activationHeight: 0 },
                blockCaps: { activationHeight: 0 },
                nonceIntegrity: { activationHeight: 200 },
            },
        })
        expect(releasedTxSetActive(199)).toBe(false)
        expect(releasedTxSetActive(200)).toBe(true)
    })

    it("refuses a malformed activation height", () => {
        for (const activationHeight of [-1, 1.5, "0"]) {
            expect(() =>
                loadForkConfigFromGenesis({ forks: { releasedTxSet: { activationHeight } } }),
            ).toThrow(ForkConfigValidationError)
        }
    })
})
