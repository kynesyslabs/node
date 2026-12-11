/**
 * The `mempoolBalanceCheck` fork ships dormant in the code, is scheduled at 0
 * by the mainnet genesis template, the go/no-go fork list and the devnet
 * genesis, and requires `releasedTxSet`, `blockCaps` and `nonceIntegrity` at
 * its height or earlier.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import { isForkActive } from "@/forks/forkGates"
import { DEFAULT_FORK_CONFIG, cloneDefaultForkConfig, type ForkConfigByName } from "@/forks/forkConfig"
import { ForkConfigValidationError, loadForkConfigFromGenesis } from "@/forks/loadForkConfig"
import { releasedTxSetActive } from "@/forks/releasedTxSetGate"
import { getSharedState } from "@/utilities/sharedState"
import { MAINNET_FORKS } from "../../scripts/launch-go-no-go"
import devnetGenesis from "../../testing/devnet/genesis.devnet.json"
import template from "../../docs/mainnet/genesis.template.json"

const schedule = (
    mempoolBalanceCheck: number | null,
    others: number | null,
    overrides: Record<string, number | null> = {},
) => ({
    forks: Object.fromEntries(
        Object.entries({
            mempoolBalanceCheck,
            releasedTxSet: others,
            blockCaps: others,
            nonceIntegrity: others,
            ...overrides,
        }).map(([name, activationHeight]) => [name, { activationHeight }]),
    ),
})

function filledMainnetTemplate() {
    const copy = structuredClone(template) as Record<string, any>
    const validK256 = [
        "0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798",
        "02c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5",
    ]
    copy.forks.gasFeeSeparation.treasuryAddress = "0x" + "f7".repeat(32)
    copy.forks.tlsnVerified.notaryKeys = copy.forks.tlsnVerified.notaryKeys.map(
        (entry: Record<string, unknown>, idx: number) => ({
            ...entry,
            hex: validK256[idx % validK256.length],
        }),
    )
    copy.forks.tlsnVerified.verifierWasmSha256 = "22".repeat(32)
    copy.forks.telegramBotKeys.bots = ["7a".repeat(32)]
    return copy
}

describe("mempoolBalanceCheck fork config", () => {
    let saved: { forkConfig: ForkConfigByName; lastBlockNumber: number; chainId: number | undefined }

    beforeEach(() => {
        saved = {
            forkConfig: getSharedState.forkConfig,
            lastBlockNumber: getSharedState.lastBlockNumber,
            chainId: getSharedState.chainId,
        }
        getSharedState.forkConfig = cloneDefaultForkConfig()
    })

    afterEach(() => {
        getSharedState.forkConfig = saved.forkConfig
        getSharedState.lastBlockNumber = saved.lastBlockNumber
        getSharedState.chainId = saved.chainId
    })

    it("is inactive by default", () => {
        expect(DEFAULT_FORK_CONFIG.mempoolBalanceCheck.activationHeight).toBeNull()
        expect(isForkActive("mempoolBalanceCheck", 1_000_000)).toBe(false)
    })

    it("is copied, not shared, by the default clone", () => {
        const a = cloneDefaultForkConfig()
        a.mempoolBalanceCheck.activationHeight = 5
        expect(cloneDefaultForkConfig().mempoolBalanceCheck.activationHeight).toBeNull()
    })

    it("is scheduled at 0 and loads from both the mainnet template and the devnet genesis", () => {
        expect((template.forks as Record<string, { activationHeight: unknown }>).mempoolBalanceCheck.activationHeight).toBe(0)
        expect(MAINNET_FORKS).toContain("mempoolBalanceCheck")

        getSharedState.chainId = template.properties.id
        loadForkConfigFromGenesis(filledMainnetTemplate())
        expect(isForkActive("mempoolBalanceCheck", 0)).toBe(true)
        expect(isForkActive("releasedTxSet", 0)).toBe(true)

        getSharedState.forkConfig = cloneDefaultForkConfig()
        getSharedState.chainId = devnetGenesis.properties.id
        loadForkConfigFromGenesis(devnetGenesis)
        expect(isForkActive("mempoolBalanceCheck", 0)).toBe(true)
        expect(isForkActive("releasedTxSet", 0)).toBe(true)
    })

    it("refuses a malformed activation height", () => {
        for (const activationHeight of [-1, 1.5, "0"]) {
            expect(() =>
                loadForkConfigFromGenesis({ forks: { mempoolBalanceCheck: { activationHeight } } }),
            ).toThrow(ForkConfigValidationError)
        }
    })

    it("loads with releasedTxSet, blockCaps and nonceIntegrity scheduled at its height or earlier", () => {
        loadForkConfigFromGenesis(schedule(0, 0))
        expect(isForkActive("mempoolBalanceCheck", 0)).toBe(true)
        expect(releasedTxSetActive(0)).toBe(true)

        loadForkConfigFromGenesis(schedule(10, 5))
        expect(getSharedState.forkConfig.mempoolBalanceCheck.activationHeight).toBe(10)
        expect(getSharedState.forkConfig.releasedTxSet.activationHeight).toBe(5)
        expect(releasedTxSetActive(10)).toBe(true)

        loadForkConfigFromGenesis(schedule(10, 10, { releasedTxSet: 2, blockCaps: 5, nonceIntegrity: 10 }))
        expect(getSharedState.forkConfig.mempoolBalanceCheck.activationHeight).toBe(10)
        expect(releasedTxSetActive(10)).toBe(true)
    })

    it("loads unscheduled with releasedTxSet, blockCaps and nonceIntegrity unscheduled", () => {
        loadForkConfigFromGenesis(schedule(null, null))
        expect(getSharedState.forkConfig.mempoolBalanceCheck.activationHeight).toBeNull()
        expect(getSharedState.forkConfig.releasedTxSet.activationHeight).toBeNull()
    })

    it("refuses a genesis that schedules it without releasedTxSet, blockCaps or nonceIntegrity, or before one of them", () => {
        expect(() => loadForkConfigFromGenesis({ forks: { mempoolBalanceCheck: { activationHeight: 0 } } })).toThrow(
            ForkConfigValidationError,
        )
        const refused: [Record<string, number | null>, string][] = [
            [{ releasedTxSet: null }, "releasedTxSet is not scheduled"],
            [{ releasedTxSet: 5 }, "releasedTxSet is scheduled only at 5"],
            [{ blockCaps: null }, "blockCaps is not scheduled"],
            [{ blockCaps: 5 }, "blockCaps is scheduled only at 5"],
            [{ nonceIntegrity: null }, "nonceIntegrity is not scheduled"],
            [{ nonceIntegrity: 5 }, "nonceIntegrity is scheduled only at 5"],
        ]
        for (const [late, reason] of refused) {
            expect(() => loadForkConfigFromGenesis(schedule(0, 0, late))).toThrow(ForkConfigValidationError)
            expect(() => loadForkConfigFromGenesis(schedule(0, 0, late))).toThrow(
                `[FORKS] mempoolBalanceCheck is scheduled at 0 but ${reason}`,
            )
        }
        expect(() => loadForkConfigFromGenesis(schedule(5, 5, { blockCaps: 6 }))).toThrow(
            "[FORKS] mempoolBalanceCheck is scheduled at 5 but blockCaps is scheduled only at 6",
        )
        expect(() => loadForkConfigFromGenesis(schedule(5, 5, { nonceIntegrity: 6 }))).toThrow(
            "[FORKS] mempoolBalanceCheck is scheduled at 5 but nonceIntegrity is scheduled only at 6",
        )
    })
})
