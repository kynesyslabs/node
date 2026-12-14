/**
 * getNomisScore and getEthosScore call a paid provider with this node's key.
 * Each lookup goes through the provider gate: a fresh answer is reused, and a
 * caller (by key and by client address) gets only a few fetches a minute.
 */

import { afterAll, beforeEach, describe, expect, it, mock, spyOn } from "bun:test"
import { mockDatasource, mockXmLocalSdk } from "@/utilities/testSupport/coreMocks"

mockXmLocalSdk()
mockDatasource({})

const WALLET = "0x" + "ab".repeat(20)
const realReadGCR = await import("@/libs/blockchain/gcr/gcr_routines/readGCRForUser")
mock.module("@/libs/blockchain/gcr/gcr_routines/readGCRForUser", () => ({
    ...realReadGCR,
    __esModule: true,
    default: async () => ({
        identities: { xm: { evm: { mainnet: [{ address: WALLET }] } } },
    }),
}))

const { default: manageGCRRoutines } = await import("./manageGCRRoutines")
const { NomisApiClient } = await import("@/libs/identity/tools/nomis")
const { EthosApiClient } = await import("@/libs/identity/tools/ethos")
const { resetScoreFetchGates } = await import("@/libs/identity/scoreFetchGates")
const { PROVIDER_FETCH_BURST } = await import("@/libs/identity/providerFetchGate")

const SENDER = "0x" + "5e".repeat(32)
let nomisFetches = 0
let ethosFetches = 0
let nomisScore = 0.5
let ethosScore = 1200
const spies = [
    spyOn(NomisApiClient, "getInstance").mockReturnValue({
        getWalletScore: async (address: string) => {
            nomisFetches++
            return { address, score: nomisScore } as any
        },
    } as any),
    spyOn(EthosApiClient, "getInstance").mockReturnValue({
        getScore: async () => {
            ethosFetches++
            return { score: ethosScore, profileId: 7 } as any
        },
    } as any),
]
afterAll(() => spies.forEach(s => s.mockRestore()))

beforeEach(() => {
    resetScoreFetchGates()
    nomisFetches = 0
    ethosFetches = 0
    nomisScore = 0.5
    ethosScore = 1200
})

const nomis = (sender: string, ip?: string, nonce = 0) =>
    manageGCRRoutines(
        sender,
        { method: "getNomisScore", params: [{ walletAddress: WALLET, nonce }] } as any,
        ip,
    )
const ethos = (sender: string, ip?: string) =>
    manageGCRRoutines(sender, { method: "getEthosScore", params: [{ walletAddress: WALLET }] } as any, ip)

describe.each([
    ["getNomisScore", nomis, () => nomisFetches],
    ["getEthosScore", ethos, () => ethosFetches],
] as const)("%s", (_name, call, fetches) => {
    it("reuses a fresh answer instead of calling the provider again", async () => {
        const first = await call(SENDER)
        const second = await call(SENDER)

        expect(first.result).toBe(200)
        expect(second.result).toBe(200)
        expect(fetches()).toBe(1)
    })

    it("refuses with 429 once the caller's fetches are spent", async () => {
        const refusals = []
        for (let i = 0; i <= PROVIDER_FETCH_BURST; i++) {
            // A new cache key each time, so every call is a fetch
            resetCacheOnly()
            refusals.push((await call(SENDER, "203.0.113.7")).result)
        }

        expect(refusals.slice(0, PROVIDER_FETCH_BURST).every(r => r === 200)).toBe(true)
        expect(refusals[PROVIDER_FETCH_BURST]).toBe(429)
        expect(fetches()).toBe(PROVIDER_FETCH_BURST)
    })
})

it("charges the client address too, so fresh keys from one address share its fetches", async () => {
    const results = []
    for (let i = 0; i <= PROVIDER_FETCH_BURST; i++) {
        const key = "0x" + (i + 16).toString(16).padStart(2, "0").repeat(32)
        results.push((await nomis(key, "203.0.113.9", i)).result)
    }

    expect(results[PROVIDER_FETCH_BURST]).toBe(429)
    expect(nomisFetches).toBe(PROVIDER_FETCH_BURST)
})

describe("a score that admission refuses as outdated", () => {
    const { default: IdentityManager } = require("@/libs/blockchain/gcr/gcr_routines/identityManager")
    const signed = { chain: "evm", subchain: "mainnet", address: WALLET, lastSyncedAt: new Date().toISOString() }

    it("is fetched again by the next Nomis read instead of served from the cache", async () => {
        expect((await nomis(SENDER)).response.score).toBe(0.5)
        nomisScore = 0.7
        expect((await nomis(SENDER)).response.score).toBe(0.5)

        const verdict = await IdentityManager.verifyNomisPayload({ ...signed, score: 0.5, scoreType: 0 }, SENDER)
        expect(verdict.success).toBe(false)

        expect((await nomis(SENDER)).response.score).toBe(0.7)
    })

    it("is fetched again by the next Ethos read instead of served from the cache", async () => {
        expect((await ethos(SENDER)).response.score).toBe(1200)
        ethosScore = 1300
        expect((await ethos(SENDER)).response.score).toBe(1200)

        const verdict = await IdentityManager.verifyEthosPayload({ ...signed, score: 1200, profileId: 7 }, SENDER)
        expect(verdict.success).toBe(false)

        expect((await ethos(SENDER)).response.score).toBe(1300)
    })
})

describe("ProviderFetchGate.forget", () => {
    const { ProviderFetchGate } = require("@/libs/identity/providerFetchGate")

    it("drops only the matching keys", async () => {
        const gate = new ProviderFetchGate()
        await gate.get("c", "a", async () => 1)
        await gate.get("c", "b", async () => 2)
        gate.forget((key: string) => key === "a")

        expect(await gate.get("c", "a", async () => 3)).toEqual({ value: 3 })
        expect(await gate.get("c", "b", async () => 4)).toEqual({ value: 2 })
    })

    it("does not cache a fetch that was running when its key was forgotten", async () => {
        const gate = new ProviderFetchGate()
        let settle!: (v: number) => void
        const running = gate.get("c", "a", () => new Promise<number>(r => (settle = r)))
        gate.forget(() => true)
        settle(1)

        expect(await running).toEqual({ value: 1 })
        expect(gate.cachedCount).toBe(0)
    })
})

describe("ProviderFetchGate.fresh", () => {
    const { ProviderFetchGate } = require("@/libs/identity/providerFetchGate")

    it("keeps the newer answer when an older check settles after it", async () => {
        const gate = new ProviderFetchGate()
        let settleOld!: (v: number) => void
        const older = gate.fresh("c", "a", () => new Promise<number>(r => (settleOld = r)))
        expect(await gate.fresh("c", "a", async () => 2)).toEqual({ value: 2 })
        settleOld(1)

        expect(await older).toEqual({ value: 1 })
        expect(await gate.get("c", "a", async () => 3)).toEqual({ value: 2 })
    })

    it("leaves the cache as it was when the budget refuses it", async () => {
        const gate = new ProviderFetchGate({ burst: 1 })
        await gate.get("c", "a", async () => 1)
        expect("retryAfterMs" in (await gate.fresh("c", "a", async () => 2, () => true))).toBe(true)

        expect(await gate.get("c", "a", async () => 3)).toEqual({ value: 1 })
    })
})

/** Empties the answer caches and keeps the callers' buckets. */
function resetCacheOnly(): void {
    const { nomisScoreGate, ethosScoreGate } = require("@/libs/identity/scoreFetchGates")
    ;(nomisScoreGate() as any).cache.clear()
    ;(ethosScoreGate() as any).cache.clear()
}
