/**
 * A wallet already linked to Nomis or Ethos refreshes its score by signing
 * a new assign with the score the node fetched for it. Admission compares
 * that score with the provider's live value, so the fetch must return the
 * live score, not the one stored at the last link.
 */

import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from "bun:test"
import { mockDatasource, mockLogger, mockXmLocalSdk } from "@/utilities/testSupport/coreMocks"

mockXmLocalSdk()

const SENDER = "0x" + "5e".repeat(32)
const WALLET = "0x" + "ab".repeat(20)
const stored = { address: WALLET, score: 0.1, scoreType: 0, profileId: 77, lastSyncedAt: "2026-10-01T00:00:00.000Z" }
const account = {
    pubkey: SENDER,
    identities: {
        xm: { evm: { mainnet: [{ address: WALLET }] } },
        nomis: { evm: { mainnet: [{ ...stored, mintedScore: null, metadata: {} }] } },
        ethos: { evm: { mainnet: [{ ...stored, metadata: {} }] } },
    },
}
const repository = { findOne: async () => structuredClone(account) }
mockDatasource(repository)

const { default: manageGCRRoutines } = await import("@/libs/network/manageGCRRoutines")
const IdentityManager = (await import("@/libs/blockchain/gcr/gcr_routines/identityManager")).default
const { NomisApiClient } = await import("@/libs/identity/tools/nomis")
const { EthosApiClient } = await import("@/libs/identity/tools/ethos")
const { resetScoreFetchGates } = await import("@/libs/identity/scoreFetchGates")
const { PROVIDER_FETCH_BURST } = await import("@/libs/identity/providerFetchGate")

describe("score fetch for a wallet already linked", () => {
    const spies: { mockRestore(): void }[] = []
    beforeEach(() => {
        resetScoreFetchGates()
        spies.push(
            spyOn(NomisApiClient.getInstance(), "getWalletScore").mockResolvedValue({
                address: WALLET,
                score: 0.4237,
                scoreType: 0,
                mintData: { mintedScore: 40 },
            } as any),
            spyOn(EthosApiClient.getInstance(), "getScore").mockResolvedValue({
                score: 1450,
                profileId: 77,
                displayName: "Ann",
                username: "ann",
            } as any),
        )
    })
    afterEach(() => spies.splice(0).forEach(s => s.mockRestore()))

    it("returns Nomis's live score, which admission accepts as a refresh", async () => {
        const res = await manageGCRRoutines(SENDER, { method: "getNomisScore", params: [{ walletAddress: WALLET }] })
        expect(res.response.score).toBe(0.4237)
        const admitted = await IdentityManager.verifyNomisPayload(
            { chain: "evm", subchain: "mainnet", ...res.response },
            SENDER,
        )
        expect(admitted.success).toBe(true)
    })

    it("returns Ethos's live score, which admission accepts as a refresh", async () => {
        const res = await manageGCRRoutines(SENDER, { method: "getEthosScore", params: [{ walletAddress: WALLET }] })
        expect(res.response.score).toBe(1450)
        const admitted = await IdentityManager.verifyEthosPayload(
            { chain: "evm", subchain: "mainnet", ...res.response },
            SENDER,
        )
        expect(admitted.success).toBe(true)
    })
})

describe("the provider check at admission", () => {
    let nomisScore = 0.4237
    let nomisCalls = 0
    let ethosCalls = 0
    const spies: { mockRestore(): void }[] = []
    beforeEach(() => {
        resetScoreFetchGates()
        nomisScore = 0.4237
        nomisCalls = 0
        ethosCalls = 0
        spies.push(
            spyOn(NomisApiClient.getInstance(), "getWalletScore").mockImplementation(async () => {
                nomisCalls++
                return { address: WALLET, score: nomisScore, scoreType: 0, mintData: { mintedScore: 40 } } as any
            }),
            spyOn(EthosApiClient.getInstance(), "getScore").mockImplementation(async () => {
                ethosCalls++
                return { score: 1450, profileId: 77, displayName: "Ann", username: "ann" } as any
            }),
        )
    })
    afterEach(() => spies.splice(0).forEach(s => s.mockRestore()))

    const nomisClaim = (score: number) =>
        ({ chain: "evm", subchain: "mainnet", address: WALLET, score, scoreType: 0, mintedScore: 40, lastSyncedAt: "2026-12-11T00:00:00.000Z" }) as any
    const ethosClaim = (score: number) =>
        ({ chain: "evm", subchain: "mainnet", address: WALLET, score, profileId: 77, lastSyncedAt: "2026-12-11T00:00:00.000Z" }) as any

    it("spends the sender's Nomis budget: past it, a tx is refused without a call", async () => {
        for (let i = 0; i < PROVIDER_FETCH_BURST; i++) {
            expect((await IdentityManager.verifyNomisPayload(nomisClaim(0.9), SENDER)).success).toBe(false)
        }
        const refused = await IdentityManager.verifyNomisPayload(nomisClaim(0.4237), SENDER)
        expect(refused).toEqual({ success: false, message: expect.stringContaining("rate limited") })
        expect(nomisCalls).toBe(PROVIDER_FETCH_BURST)
    })

    it("spends the sender's Ethos budget the same way", async () => {
        for (let i = 0; i < PROVIDER_FETCH_BURST; i++) {
            expect((await IdentityManager.verifyEthosPayload(ethosClaim(1), SENDER)).success).toBe(false)
        }
        const refused = await IdentityManager.verifyEthosPayload(ethosClaim(1450), SENDER)
        expect(refused.message).toContain("rate limited")
        expect(ethosCalls).toBe(PROVIDER_FETCH_BURST)
    })

    it("shares the budget with the sender's public reads", async () => {
        for (let i = 0; i < PROVIDER_FETCH_BURST; i++) {
            nomisScore = 0.1 + i / 100
            await IdentityManager.verifyNomisPayload(nomisClaim(0.9), SENDER)
        }
        nomisScore = 0.5
        const res = await manageGCRRoutines(SENDER, { method: "getNomisScore", params: [{ walletAddress: WALLET }] })
        // Served from what the last check fetched, not a new call
        expect(nomisCalls).toBe(PROVIDER_FETCH_BURST)
        expect(res.response?.score).toBe(0.14)
    })

    it("keeps the cached score for the sender's reads when the budget refuses a check", async () => {
        for (let i = 0; i < PROVIDER_FETCH_BURST; i++) {
            nomisScore = 0.1 + i / 100
            await IdentityManager.verifyNomisPayload(nomisClaim(0.9), SENDER)
        }
        expect((await IdentityManager.verifyNomisPayload(nomisClaim(0.9), SENDER)).message).toContain("rate limited")
        const res = await manageGCRRoutines(SENDER, { method: "getNomisScore", params: [{ walletAddress: WALLET }] })
        expect(res.response?.score).toBe(0.14)
        expect(nomisCalls).toBe(PROVIDER_FETCH_BURST)
    })

    it("compares with the provider's current score, not a cached read, and leaves that score for the next read", async () => {
        const first = await manageGCRRoutines(SENDER, { method: "getNomisScore", params: [{ walletAddress: WALLET }] })
        expect(first.response.score).toBe(0.4237)
        nomisScore = 0.5
        expect((await IdentityManager.verifyNomisPayload(nomisClaim(0.5), SENDER)).success).toBe(true)
        const calls = nomisCalls
        const next = await manageGCRRoutines(SENDER, { method: "getNomisScore", params: [{ walletAddress: WALLET }] })
        expect(next.response.score).toBe(0.5)
        expect(nomisCalls).toBe(calls)
    })
})
