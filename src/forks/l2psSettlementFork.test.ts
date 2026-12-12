/**
 * The `l2psSettlement` fork ships dormant in the code and is scheduled at 0
 * by the mainnet genesis template, the go/no-go fork list and the devnet
 * genesis: L2PS balances move only through settlement from mainnet block 0.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import { isForkActive } from "@/forks/forkGates"
import { DEFAULT_FORK_CONFIG, cloneDefaultForkConfig, type ForkConfigByName } from "@/forks/forkConfig"
import { ForkConfigValidationError, loadForkConfigFromGenesis } from "@/forks/loadForkConfig"
import { l2psSettlementActive } from "@/forks/l2psSettlementGate"
import { getSharedState } from "@/utilities/sharedState"
import { l2psOff } from "@/forks/l2psGate"
import { LAUNCH_DORMANT_FORKS, MAINNET_FORKS } from "../../scripts/launch-go-no-go"
import devnetGenesis from "../../testing/devnet/genesis.devnet.json"
import template from "../../docs/mainnet/genesis.template.json"
import { releasedTxSetActive } from "@/forks/releasedTxSetGate"

/**
 * A genesis that schedules l2psSettlement at `settlement` and releasedTxSet,
 * blockCaps and nonceIntegrity at `others`, then each fork in `overrides` at
 * its height there.
 */
const schedule = (settlement: number | null, others: number | null, overrides: Record<string, number | null> = {}) => ({
    forks: Object.fromEntries(
        Object.entries({
            l2psSettlement: settlement,
            releasedTxSet: others,
            blockCaps: others,
            nonceIntegrity: others,
            ...overrides,
        }).map(([name, activationHeight]) => [name, { activationHeight }]),
    ),
})

describe("l2psSettlement fork config", () => {
    let saved: { forkConfig: ForkConfigByName; lastBlockNumber: number }

    beforeEach(() => {
        saved = { forkConfig: getSharedState.forkConfig, lastBlockNumber: getSharedState.lastBlockNumber }
        getSharedState.forkConfig = cloneDefaultForkConfig()
    })

    afterEach(() => {
        getSharedState.forkConfig = saved.forkConfig
        getSharedState.lastBlockNumber = saved.lastBlockNumber
    })

    it("is inactive by default", () => {
        expect(DEFAULT_FORK_CONFIG.l2psSettlement.activationHeight).toBeNull()
        getSharedState.lastBlockNumber = 1_000_000
        expect(l2psSettlementActive()).toBe(false)
    })

    it("is copied, not shared, by the default clone", () => {
        const a = cloneDefaultForkConfig()
        a.l2psSettlement.activationHeight = 5
        expect(cloneDefaultForkConfig().l2psSettlement.activationHeight).toBeNull()
    })

    it("is scheduled at 0 by the mainnet template, the go/no-go list and the devnet genesis", () => {
        expect((template.forks as Record<string, { activationHeight: unknown }>).l2psSettlement.activationHeight).toBe(0)
        expect(MAINNET_FORKS).toContain("l2psSettlement")
        loadForkConfigFromGenesis(devnetGenesis)
        expect(isForkActive("l2psSettlement", 0)).toBe(true)
    })

    it("settles from block 0 with the L2PS kill switch unscheduled in the template and the devnet genesis", () => {
        expect((template.forks as Record<string, { activationHeight: unknown }>).l2psGate).toEqual({ activationHeight: null })
        expect(LAUNCH_DORMANT_FORKS).toContain("l2psGate")
        loadForkConfigFromGenesis(devnetGenesis)
        getSharedState.lastBlockNumber = 1_000_000
        expect(l2psOff()).toBe(false)
        expect(l2psSettlementActive()).toBe(true)
    })

    it("is judged at the tip", () => {
        loadForkConfigFromGenesis(schedule(100, 100))
        getSharedState.lastBlockNumber = 99
        expect(l2psSettlementActive()).toBe(false)
        getSharedState.lastBlockNumber = 100
        expect(l2psSettlementActive()).toBe(true)
    })

    it("refuses a malformed activation height", () => {
        for (const activationHeight of [-1, 1.5, "0"]) {
            expect(() =>
                loadForkConfigFromGenesis({ forks: { l2psSettlement: { activationHeight } } }),
            ).toThrow(ForkConfigValidationError)
        }
    })

    it("loads with releasedTxSet, blockCaps and nonceIntegrity scheduled at its height or earlier", () => {
        loadForkConfigFromGenesis(schedule(0, 0))
        expect(isForkActive("l2psSettlement", 0)).toBe(true)
        expect(releasedTxSetActive(0)).toBe(true)
        loadForkConfigFromGenesis(schedule(10, 5))
        expect(getSharedState.forkConfig.l2psSettlement.activationHeight).toBe(10)
        expect(releasedTxSetActive(10)).toBe(true)
    })

    it("requires all fee forks before nonzero l2psBatchSeats activation", () => {
        for (const name of ["uniformTxFee", "gasFeeSeparation", "feeBinding"]) {
            for (const height of [null, 10, 11]) {
                const forks = Object.fromEntries(["l2psBatchSeats", "uniformTxFee", "gasFeeSeparation", "feeBinding"]
                    .map(fork => [fork, {
                        ...(fork === "gasFeeSeparation" ? devnetGenesis.forks.gasFeeSeparation : {}),
                        activationHeight: fork === "l2psBatchSeats" ? 10 : fork === name ? height : 9,
                    }]))
                expect(() => loadForkConfigFromGenesis({ forks })).toThrow(name)
            }
        }
        loadForkConfigFromGenesis({ forks: Object.fromEntries(
            ["l2psBatchSeats", "uniformTxFee", "gasFeeSeparation", "feeBinding"]
                .map(name => [name, {
                    ...(name === "gasFeeSeparation" ? devnetGenesis.forks.gasFeeSeparation : {}),
                    activationHeight: name === "l2psBatchSeats" ? 10 : 9,
                }]),
        ) })
        expect(getSharedState.forkConfig.l2psBatchSeats.activationHeight).toBe(10)
        loadForkConfigFromGenesis({ forks: Object.fromEntries(
            ["l2psBatchSeats", "uniformTxFee", "gasFeeSeparation", "feeBinding"]
                .map(name => [name, {
                    ...(name === "gasFeeSeparation" ? devnetGenesis.forks.gasFeeSeparation : {}),
                    activationHeight: 0,
                }]),
        ) })
        expect(getSharedState.forkConfig.l2psBatchSeats.activationHeight).toBe(0)
    })

    it("loads unscheduled with the other three unscheduled", () => {
        loadForkConfigFromGenesis(schedule(null, null))
        expect(getSharedState.forkConfig.l2psSettlement.activationHeight).toBeNull()
        expect(getSharedState.forkConfig.releasedTxSet.activationHeight).toBeNull()
    })

    it("refuses a genesis that schedules it without releasedTxSet, blockCaps or nonceIntegrity, or before one of them", () => {
        const refused: [Record<string, number | null>, string][] = [
            [{ releasedTxSet: null }, "releasedTxSet is not scheduled"],
            [{ releasedTxSet: 5 }, "releasedTxSet is scheduled only at 5"],
            [{ blockCaps: null }, "blockCaps is not scheduled"],
            [{ nonceIntegrity: 1 }, "nonceIntegrity is scheduled only at 1"],
        ]
        for (const [late, reason] of refused) {
            expect(() => loadForkConfigFromGenesis(schedule(0, 0, late))).toThrow(ForkConfigValidationError)
            expect(() => loadForkConfigFromGenesis(schedule(0, 0, late))).toThrow(
                `[FORKS] l2psSettlement is scheduled at 0 but ${reason}`,
            )
        }
    })
})
