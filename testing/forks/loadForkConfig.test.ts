/**
 * Tests for the genesis fork-config loader.
 *
 * The loader must:
 *  - Be a no-op when the genesis payload has no `forks` field (default
 *    case in production today; confirms bit-identical to pre-P2).
 *  - Hydrate known fork names with their declared `activationHeight`.
 *  - Refuse a scheduled unknown fork; ignore an unscheduled one (warning only).
 */

import { describe, it, expect, beforeEach, afterEach } from "bun:test"
import {
    ForkConfigValidationError,
    GAS_FEE_SEPARATION_BURN_ADDRESS,
    loadForkConfigFromGenesis,
} from "@/forks/loadForkConfig"
import {
    cloneDefaultForkConfig,
    PLACEHOLDER_TREASURY_ADDRESS,
    type ForkConfigByName,
} from "@/forks/forkConfig"
import { getSharedState } from "@/utilities/sharedState"

const VALID_TREASURY = "0x" + "ab".repeat(32)

describe("loadForkConfigFromGenesis", () => {
    let snapshot: ForkConfigByName
    let feeDistSnapshot: typeof getSharedState.feeDistribution

    beforeEach(() => {
        snapshot = cloneDefaultForkConfig()
        feeDistSnapshot = getSharedState.feeDistribution
        getSharedState.forkConfig = cloneDefaultForkConfig()
        getSharedState.feeDistribution = null
    })

    afterEach(() => {
        getSharedState.forkConfig = snapshot
        getSharedState.feeDistribution = feeDistSnapshot
    })

    it("refuses a scheduled signatureDomain when genesis has no chain id", () => {
        const chainIdSnapshot = getSharedState.chainId
        try {
            getSharedState.chainId = null
            expect(() =>
                loadForkConfigFromGenesis({
                    properties: { name: "DEMOS", currency: "DEM" },
                    balances: [],
                    forks: { signatureDomain: { activationHeight: 100 } },
                }),
            ).toThrow(ForkConfigValidationError)

            getSharedState.chainId = null
            getSharedState.forkConfig = cloneDefaultForkConfig()
            loadForkConfigFromGenesis({
                properties: { id: 7, name: "DEMOS", currency: "DEM" },
                balances: [],
                forks: { signatureDomain: { activationHeight: 100 } },
            })
            expect(getSharedState.chainId).toBe(7)
            expect(getSharedState.forkConfig.signatureDomain.activationHeight).toBe(100)

            // An id left from an earlier load does not stand in for a
            // missing one.
            getSharedState.forkConfig = cloneDefaultForkConfig()
            expect(getSharedState.chainId).toBe(7)
            expect(() =>
                loadForkConfigFromGenesis({
                    properties: { name: "DEMOS", currency: "DEM" },
                    balances: [],
                    forks: { signatureDomain: { activationHeight: 100 } },
                }),
            ).toThrow(ForkConfigValidationError)

            // Dormant, it needs no chain id.
            getSharedState.chainId = null
            getSharedState.forkConfig = cloneDefaultForkConfig()
            expect(() =>
                loadForkConfigFromGenesis({
                    properties: { name: "DEMOS", currency: "DEM" },
                    balances: [],
                    forks: { signatureDomain: { activationHeight: null } },
                }),
            ).not.toThrow()
        } finally {
            getSharedState.chainId = chainIdSnapshot
        }
    })

    it("is a no-op for genesis with no `forks` field", () => {
        // Pin to a known sentinel so we can prove no-op: any value
        // other than the library default would be overwritten if the
        // loader were active.
        getSharedState.forkConfig.osDenomination.activationHeight = null
        const before = JSON.stringify(getSharedState.forkConfig)
        loadForkConfigFromGenesis({
            properties: { id: 1, name: "DEMOS", currency: "DEM" },
            balances: [],
        })
        const after = JSON.stringify(getSharedState.forkConfig)
        expect(after).toBe(before)
        expect(
            getSharedState.forkConfig.osDenomination.activationHeight,
        ).toBeNull()
    })

    it("leaves rules that change existing behaviour switched off by default", () => {
        // A chain already running has a genesis written before these entries
        // existed, and a missing entry hydrates from the defaults. So any
        // default that is not null is a rule change that lands the moment the
        // binary is upgraded, with no height agreed by anyone. Both of these
        // reject traffic that a live chain currently accepts, so both wait to
        // be scheduled in genesis.
        const defaults = cloneDefaultForkConfig()

        expect(defaults.tlsnProofEnforcement.activationHeight).toBeNull()
        expect(defaults.signatureDomain.activationHeight).toBeNull()
        expect(defaults.web2ProofBinding.activationHeight).toBeNull()
        expect(defaults.editBinding.activationHeight).toBeNull()
        expect(defaults.xmProofBinding.activationHeight).toBeNull()
        expect(defaults.l2psGate.activationHeight).toBeNull()
        expect(defaults.tlsnDisabled.activationHeight).toBeNull()
        expect(defaults.tlsnProofHash.activationHeight).toBeNull()
        expect(defaults.tlsnVerified.activationHeight).toBeNull()
    })

    it("hydrates osDenomination activation height when present", () => {
        loadForkConfigFromGenesis({
            forks: {
                osDenomination: {
                    activationHeight: 12345,
                    description: "test",
                },
            },
        })
        expect(
            getSharedState.forkConfig.osDenomination.activationHeight,
        ).toBe(12345)
    })

    // myc#81 / GH#3213220458: malformed activationHeight throws rather
    // than silently coercing to null. Silent coerce would turn a
    // misconfigured genesis into a consensus-time surprise; the loader
    // is the right place to refuse to boot.
    it("throws on string activationHeight", () => {
        expect(() =>
            loadForkConfigFromGenesis({
                forks: {
                    osDenomination: { activationHeight: "not-a-number" },
                },
            }),
        ).toThrow(/non-negative integer or null/)
    })

    // GH#3214986124 (Greptile P1): the throw must be a discriminable
    // ForkConfigValidationError so the boot-time catch in
    // findGenesisBlock can re-throw it (refusing to boot) while still
    // warning-and-continuing on benign IO/parse errors.
    it("throws ForkConfigValidationError (not generic Error) on validation failure", () => {
        let caught: unknown = null
        try {
            loadForkConfigFromGenesis({
                forks: {
                    osDenomination: { activationHeight: "200" },
                },
            })
        } catch (e) {
            caught = e
        }
        expect(caught).toBeInstanceOf(ForkConfigValidationError)
    })

    it("throws on negative activationHeight", () => {
        expect(() =>
            loadForkConfigFromGenesis({
                forks: {
                    osDenomination: { activationHeight: -1 },
                },
            }),
        ).toThrow(/non-negative integer or null/)
    })

    it("throws on fractional activationHeight", () => {
        expect(() =>
            loadForkConfigFromGenesis({
                forks: {
                    osDenomination: { activationHeight: 12.5 },
                },
            }),
        ).toThrow(/non-negative integer or null/)
    })

    it("throws on NaN activationHeight", () => {
        expect(() =>
            loadForkConfigFromGenesis({
                forks: {
                    osDenomination: { activationHeight: Number.NaN },
                },
            }),
        ).toThrow(/non-negative integer or null/)
    })

    it("throws on Infinity activationHeight", () => {
        expect(() =>
            loadForkConfigFromGenesis({
                forks: {
                    osDenomination: {
                        activationHeight: Number.POSITIVE_INFINITY,
                    },
                },
            }),
        ).toThrow(/non-negative integer or null/)
    })

    it("throws on undefined-not-null activationHeight", () => {
        expect(() =>
            loadForkConfigFromGenesis({
                forks: {
                    osDenomination: { activationHeight: undefined },
                },
            }),
        ).toThrow(/non-negative integer or null/)
    })

    it("throws when fork entry is not an object", () => {
        expect(() =>
            loadForkConfigFromGenesis({
                forks: {
                    osDenomination: "active",
                },
            }),
        ).toThrow(/must be an object/)
    })

    it("accepts null activationHeight (configured but inactive)", () => {
        loadForkConfigFromGenesis({
            forks: {
                osDenomination: { activationHeight: null },
            },
        })
        expect(
            getSharedState.forkConfig.osDenomination.activationHeight,
        ).toBeNull()
    })

    it("accepts a valid non-negative integer (boundary: 0)", () => {
        loadForkConfigFromGenesis({
            forks: {
                osDenomination: { activationHeight: 0 },
            },
        })
        expect(
            getSharedState.forkConfig.osDenomination.activationHeight,
        ).toBe(0)
    })

    it("ignores prototype-walking lookup attempts (e.g. __proto__)", () => {
        // Object.hasOwn must reject inherited keys so a genesis cannot
        // smuggle a write into Object.prototype keys.
        expect(() =>
            loadForkConfigFromGenesis({
                forks: {
                    __proto__: { activationHeight: 1 },
                    osDenomination: { activationHeight: 999 },
                },
            }),
        ).not.toThrow()
        expect(
            getSharedState.forkConfig.osDenomination.activationHeight,
        ).toBe(999)
        // The prototype's activationHeight must remain untouched.
        expect(
            (Object.prototype as unknown as { activationHeight?: unknown })
                .activationHeight,
        ).toBeUndefined()
    })

    it("drops a non-string description but does not throw", () => {
        loadForkConfigFromGenesis({
            forks: {
                osDenomination: {
                    activationHeight: 5,
                    description: 42,
                },
            },
        })
        expect(
            getSharedState.forkConfig.osDenomination.activationHeight,
        ).toBe(5)
        expect(
            getSharedState.forkConfig.osDenomination.description,
        ).toBeUndefined()
    })

    it("refuses a scheduled fork this build does not know", () => {
        expect(() =>
            loadForkConfigFromGenesis({
                forks: { futureFork: { activationHeight: 1 } },
            }),
        ).toThrow(ForkConfigValidationError)
        expect(() =>
            loadForkConfigFromGenesis({
                forks: { futureFork: { activationHeight: 0 } },
            }),
        ).toThrow(/futureFork/)
    })

    it("ignores unknown fork names that are not scheduled", () => {
        expect(() =>
            loadForkConfigFromGenesis({
                forks: {
                    futureFork: { activationHeight: null },
                    osDenomination: { activationHeight: 999 },
                },
            }),
        ).not.toThrow()
        expect(
            getSharedState.forkConfig.osDenomination.activationHeight,
        ).toBe(999)
        // Unknown fork should not have been added to the registry.
        expect(
            (getSharedState.forkConfig as any).futureFork,
        ).toBeUndefined()
    })

    it("handles null/undefined/non-object input gracefully", () => {
        // Pin to null so the assertion below proves the loader was a
        // pure no-op (rather than matching the new post-fork default).
        getSharedState.forkConfig.osDenomination.activationHeight = null
        expect(() => loadForkConfigFromGenesis(null)).not.toThrow()
        expect(() => loadForkConfigFromGenesis(undefined)).not.toThrow()
        expect(() => loadForkConfigFromGenesis("not-an-object")).not.toThrow()
        expect(
            getSharedState.forkConfig.osDenomination.activationHeight,
        ).toBeNull()
    })

    // ------------------------------------------------------------------
    // DEM-665 — gasFeeSeparation fork payload validation.
    // ------------------------------------------------------------------

    it("hydrates gasFeeSeparation with treasuryAddress + activationHeight", () => {
        loadForkConfigFromGenesis({
            forks: {
                gasFeeSeparation: {
                    activationHeight: 5000,
                    treasuryAddress: VALID_TREASURY,
                },
            },
        })
        const gfs = getSharedState.forkConfig.gasFeeSeparation
        expect(gfs.activationHeight).toBe(5000)
        expect(gfs.treasuryAddress).toBe(VALID_TREASURY)
    })

    it("primes feeDistribution.burnAddress and treasuryAddress from fork payload", () => {
        loadForkConfigFromGenesis({
            forks: {
                gasFeeSeparation: {
                    activationHeight: 5000,
                    treasuryAddress: VALID_TREASURY,
                },
            },
        })
        const fd = getSharedState.feeDistribution
        expect(fd).not.toBeNull()
        expect(fd!.burnAddress).toBe(GAS_FEE_SEPARATION_BURN_ADDRESS)
        expect(fd!.treasuryAddress).toBe(VALID_TREASURY)
    })

    it("primes feeDistribution even when genesis has no forks block", () => {
        loadForkConfigFromGenesis({
            properties: { id: 1, name: "DEMOS", currency: "DEM" },
            balances: [],
        })
        const fd = getSharedState.feeDistribution
        expect(fd).not.toBeNull()
        expect(fd!.burnAddress).toBe(GAS_FEE_SEPARATION_BURN_ADDRESS)
        // With no forks block the treasury hydrates from the default fork
        // config.
        expect(fd!.treasuryAddress).toBe(
            cloneDefaultForkConfig().gasFeeSeparation.treasuryAddress,
        )
        // The fork is live from genesis, so a placeholder default would send
        // treasury fees to the burn address.
        expect(fd!.treasuryAddress).not.toBe(PLACEHOLDER_TREASURY_ADDRESS)
    })

    it("throws when gasFeeSeparation.treasuryAddress is missing", () => {
        expect(() =>
            loadForkConfigFromGenesis({
                forks: {
                    gasFeeSeparation: { activationHeight: 5000 },
                },
            }),
        ).toThrow(/treasuryAddress must be a string/)
    })

    it("throws when gasFeeSeparation.treasuryAddress is not a string", () => {
        expect(() =>
            loadForkConfigFromGenesis({
                forks: {
                    gasFeeSeparation: {
                        activationHeight: 5000,
                        treasuryAddress: 12345,
                    },
                },
            }),
        ).toThrow(/treasuryAddress must be a string/)
    })

    it("throws on mixed-case hex treasuryAddress (PR #778 G-1/G-4 lesson)", () => {
        expect(() =>
            loadForkConfigFromGenesis({
                forks: {
                    gasFeeSeparation: {
                        activationHeight: 5000,
                        treasuryAddress: "0x" + "Ab".repeat(32),
                    },
                },
            }),
        ).toThrow(/0x \+ 64 hex chars/)
    })

    it("throws on missing 0x prefix in treasuryAddress", () => {
        expect(() =>
            loadForkConfigFromGenesis({
                forks: {
                    gasFeeSeparation: {
                        activationHeight: 5000,
                        treasuryAddress: "a".repeat(64),
                    },
                },
            }),
        ).toThrow(/0x \+ 64 hex chars/)
    })

    it("throws on too-short treasuryAddress", () => {
        expect(() =>
            loadForkConfigFromGenesis({
                forks: {
                    gasFeeSeparation: {
                        activationHeight: 5000,
                        treasuryAddress: "0xabcd",
                    },
                },
            }),
        ).toThrow(/0x \+ 64 hex chars/)
    })

    it("throws when scheduled fork uses placeholder zero treasury", () => {
        expect(() =>
            loadForkConfigFromGenesis({
                forks: {
                    gasFeeSeparation: {
                        activationHeight: 5000,
                        treasuryAddress: GAS_FEE_SEPARATION_BURN_ADDRESS,
                    },
                },
            }),
        ).toThrow(/placeholder zero address but activationHeight=5000/)
    })

    it("accepts placeholder treasury when activationHeight is null (unscheduled)", () => {
        expect(() =>
            loadForkConfigFromGenesis({
                forks: {
                    gasFeeSeparation: {
                        activationHeight: null,
                        treasuryAddress: GAS_FEE_SEPARATION_BURN_ADDRESS,
                    },
                },
            }),
        ).not.toThrow()
        expect(
            getSharedState.forkConfig.gasFeeSeparation.treasuryAddress,
        ).toBe(GAS_FEE_SEPARATION_BURN_ADDRESS)
    })

    it("treats validation error on gasFeeSeparation as ForkConfigValidationError", () => {
        let caught: unknown = null
        try {
            loadForkConfigFromGenesis({
                forks: {
                    gasFeeSeparation: {
                        activationHeight: 5000,
                        treasuryAddress: "not-hex",
                    },
                },
            })
        } catch (e) {
            caught = e
        }
        expect(caught).toBeInstanceOf(ForkConfigValidationError)
    })

    it("loads osDenomination and gasFeeSeparation at same activationHeight (combined-fork scenario)", () => {
        loadForkConfigFromGenesis({
            forks: {
                osDenomination: { activationHeight: 5000 },
                gasFeeSeparation: {
                    activationHeight: 5000,
                    treasuryAddress: VALID_TREASURY,
                },
            },
        })
        expect(
            getSharedState.forkConfig.osDenomination.activationHeight,
        ).toBe(5000)
        expect(
            getSharedState.forkConfig.gasFeeSeparation.activationHeight,
        ).toBe(5000)
        expect(
            getSharedState.forkConfig.gasFeeSeparation.treasuryAddress,
        ).toBe(VALID_TREASURY)
        expect(getSharedState.feeDistribution!.treasuryAddress).toBe(
            VALID_TREASURY,
        )
    })

    it("primeFeeDistribution preserves prior percentage groups across re-loads", () => {
        // Simulate loadNetworkParameters having folded governance percentages
        // onto feeDistribution before a hypothetical re-load of the fork
        // config (e.g. test harness or mid-session reset).
        getSharedState.feeDistribution = {
            burnAddress: GAS_FEE_SEPARATION_BURN_ADDRESS,
            treasuryAddress: PLACEHOLDER_TREASURY_ADDRESS,
            networkFee: { burnPct: 50, treasuryPct: 50 },
            additionalFee: { burnPct: 25, treasuryPct: 75 },
            specialOps: { burnPct: 25, rpcPct: 50, treasuryPct: 25 },
        }
        loadForkConfigFromGenesis({
            forks: {
                gasFeeSeparation: {
                    activationHeight: 5000,
                    treasuryAddress: VALID_TREASURY,
                },
            },
        })
        const fd = getSharedState.feeDistribution!
        expect(fd.treasuryAddress).toBe(VALID_TREASURY)
        expect(fd.networkFee.burnPct).toBe(50)
        expect(fd.additionalFee.treasuryPct).toBe(75)
        expect(fd.specialOps.rpcPct).toBe(50)
    })
})

describe("forkConfigLoaded", () => {
    it("is false until a genesis has been loaded, then true, with or without a forks field", async () => {
        const { getSharedState } = await import("@/utilities/sharedState")
        const { loadForkConfigFromGenesis } = await import("@/forks/loadForkConfig")
        const before = getSharedState.forkConfigLoaded
        const forks = getSharedState.forkConfig
        const chainId = getSharedState.chainId
        try {
            getSharedState.forkConfigLoaded = false
            loadForkConfigFromGenesis({ properties: { id: 1 } })
            expect(getSharedState.forkConfigLoaded).toBe(true)

            getSharedState.forkConfigLoaded = false
            loadForkConfigFromGenesis({ properties: { id: 1 }, forks: { signatureDomain: { activationHeight: 9 } } })
            expect(getSharedState.forkConfigLoaded).toBe(true)

            getSharedState.forkConfigLoaded = false
            expect(() =>
                loadForkConfigFromGenesis({ properties: { id: 1 }, forks: { signatureDomain: { activationHeight: -1 } } }),
            ).toThrow()
            expect(getSharedState.forkConfigLoaded).toBe(false)
        } finally {
            getSharedState.forkConfigLoaded = before
            getSharedState.forkConfig = forks
            getSharedState.chainId = chainId
        }
    })

    it("refuses atomicWork scheduled before nonceEnforcement", () => {
        const genesis = (forks: Record<string, unknown>) => ({
            properties: { id: 7, name: "DEMOS", currency: "DEM" },
            balances: [],
            forks,
        })
        expect(() =>
            loadForkConfigFromGenesis(genesis({
                nonceEnforcement: { activationHeight: 100 },
                atomicWork: { activationHeight: 50 },
            })),
        ).toThrow(ForkConfigValidationError)
        getSharedState.forkConfig = cloneDefaultForkConfig()
        expect(() =>
            loadForkConfigFromGenesis(genesis({
                nonceEnforcement: { activationHeight: null },
                atomicWork: { activationHeight: 0 },
            })),
        ).toThrow(ForkConfigValidationError)
        getSharedState.forkConfig = cloneDefaultForkConfig()
        loadForkConfigFromGenesis(genesis({ atomicWork: { activationHeight: 0 } }))
        expect(getSharedState.forkConfig.atomicWork.activationHeight).toBe(0)
    })
})
