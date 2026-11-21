/**
 * `zkEnrollmentBinding` ships dormant, is scheduled at 0 by the mainnet
 * genesis template and the launch fork list, and binds from its height,
 * judged at the chain tip like the other identity forks. A provider backs a
 * commitment only while block application verifies its links.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import { DEFAULT_FORK_CONFIG, cloneDefaultForkConfig, type ForkConfigByName, type ForkName } from "@/forks/forkConfig"
import { loadForkConfigFromGenesis } from "@/forks/loadForkConfig"
import { zkEnrollmentBindingActive, zkEnrollmentProviderRefusal } from "@/forks/zkEnrollmentBindingGate"
import { getSharedState } from "@/utilities/sharedState"
import { KNOWN_FORKS, MAINNET_FORKS } from "../../scripts/launch-go-no-go"
import template from "../../docs/mainnet/genesis.template.json"

let saved: { forkConfig: ForkConfigByName; lastBlockNumber: number }

beforeEach(() => {
    saved = { forkConfig: getSharedState.forkConfig, lastBlockNumber: getSharedState.lastBlockNumber }
    getSharedState.forkConfig = cloneDefaultForkConfig()
    getSharedState.lastBlockNumber = 500
})

afterEach(() => {
    getSharedState.forkConfig = saved.forkConfig
    getSharedState.lastBlockNumber = saved.lastBlockNumber
})

/** Schedules each named fork at `height`; the tip stays at 500. */
const scheduleAt = (height: number | null, ...names: ForkName[]) => {
    for (const name of names) getSharedState.forkConfig[name].activationHeight = height
}

describe("zkEnrollmentBinding config", () => {
    it("ships dormant, copied per clone, and is scheduled at 0 by the mainnet template", () => {
        expect(DEFAULT_FORK_CONFIG.zkEnrollmentBinding.activationHeight).toBeNull()
        const a = cloneDefaultForkConfig()
        a.zkEnrollmentBinding.activationHeight = 5
        expect(cloneDefaultForkConfig().zkEnrollmentBinding.activationHeight).toBeNull()
        expect((template.forks as any).zkEnrollmentBinding).toEqual({ activationHeight: 0 })
        expect(MAINNET_FORKS).toContain("zkEnrollmentBinding")
        expect(KNOWN_FORKS).toContain("zkEnrollmentBinding")
    })

    it("loads null from a genesis that does not declare it, and a declared height as given", () => {
        loadForkConfigFromGenesis({ forks: {} })
        expect(getSharedState.forkConfig.zkEnrollmentBinding.activationHeight).toBeNull()
        loadForkConfigFromGenesis({ forks: { zkEnrollmentBinding: { activationHeight: 10 } } })
        expect(getSharedState.forkConfig.zkEnrollmentBinding.activationHeight).toBe(10)
    })

    it("binds from its height at the tip, and never while unscheduled", () => {
        expect(zkEnrollmentBindingActive()).toBe(false)
        scheduleAt(501, "zkEnrollmentBinding")
        expect(zkEnrollmentBindingActive()).toBe(false)
        scheduleAt(500, "zkEnrollmentBinding")
        expect(zkEnrollmentBindingActive()).toBe(true)
        expect(zkEnrollmentBindingActive(499)).toBe(false)
    })
})

describe("zkEnrollmentProviderRefusal", () => {
    const refusal = (provider: string) =>
        `${provider} links are not verified when a block applies them on this network, ` +
        "so they cannot back an identity commitment"
    const LINKED = ["telegram", "github", "discord", "twitter"]

    it("refuses every provider while none of the link forks is scheduled", () => {
        for (const provider of [...LINKED, "domain", "nomis"]) {
            expect(zkEnrollmentProviderRefusal(provider)).toBe(refusal(provider))
        }
    })

    it("takes telegram once its attestation must name the sender and TLSNotary links are verified", () => {
        scheduleAt(0, "telegramSenderBinding")
        expect(zkEnrollmentProviderRefusal("telegram")).toBe(refusal("telegram"))
        scheduleAt(0, "tlsnProofEnforcement")
        expect(zkEnrollmentProviderRefusal("telegram")).toBeNull()
        scheduleAt(null, "telegramSenderBinding")
        expect(zkEnrollmentProviderRefusal("telegram")).toBe(refusal("telegram"))
    })

    for (const provider of ["github", "discord", "twitter"]) {
        it(`takes ${provider} once it links only through TLSNotary and the presentation is checked`, () => {
            scheduleAt(0, "tlsnVerified", "tlsnProofEnforcement", "telegramSenderBinding")
            expect(zkEnrollmentProviderRefusal(provider)).toBe(refusal(provider))
            scheduleAt(0, "keylessWeb2Identity")
            expect(zkEnrollmentProviderRefusal(provider)).toBeNull()
            scheduleAt(null, "tlsnVerified")
            expect(zkEnrollmentProviderRefusal(provider)).toBeNull()
            scheduleAt(null, "tlsnProofEnforcement")
            expect(zkEnrollmentProviderRefusal(provider)).toBe(refusal(provider))
        })
    }

    it("leaves telegram, github, discord and twitter enrollable under the mainnet forks, and no other name", () => {
        scheduleAt(0, ...MAINNET_FORKS)
        for (const provider of LINKED) expect(zkEnrollmentProviderRefusal(provider)).toBeNull()
        for (const provider of ["domain", "nomis", "GitHub", "constructor", ""]) {
            expect(zkEnrollmentProviderRefusal(provider)).toBe(refusal(provider))
        }
    })

    it("reads the forks at the height it is given", () => {
        scheduleAt(600, "tlsnProofEnforcement", "keylessWeb2Identity", "telegramSenderBinding")
        expect(zkEnrollmentProviderRefusal("github")).toBe(refusal("github"))
        expect(zkEnrollmentProviderRefusal("github", 600)).toBeNull()
    })
})
