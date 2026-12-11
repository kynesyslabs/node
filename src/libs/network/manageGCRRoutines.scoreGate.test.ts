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
const spies = [
    spyOn(NomisApiClient, "getInstance").mockReturnValue({
        getWalletScore: async (address: string) => {
            nomisFetches++
            return { address, score: 0.5 } as any
        },
    } as any),
    spyOn(EthosApiClient, "getInstance").mockReturnValue({
        getScore: async () => {
            ethosFetches++
            return { score: 1200, profileId: 7 } as any
        },
    } as any),
]
afterAll(() => spies.forEach(s => s.mockRestore()))

beforeEach(() => {
    resetScoreFetchGates()
    nomisFetches = 0
    ethosFetches = 0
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

/** Empties the answer caches and keeps the callers' buckets. */
function resetCacheOnly(): void {
    const { nomisScoreGate, ethosScoreGate } = require("@/libs/identity/scoreFetchGates")
    ;(nomisScoreGate() as any).cache.clear()
    ;(ethosScoreGate() as any).cache.clear()
}
