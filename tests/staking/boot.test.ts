import { beforeEach, describe, expect, it, jest } from "@jest/globals"

const warning = jest.fn()
jest.mock("@/utilities/logger", () => ({
    __esModule: true,
    default: { info: jest.fn(), debug: jest.fn(), warning, error: jest.fn() },
}))

let scheduled = true
jest.mock("@/forks/nftValidatorGatingGate", () => ({
    __esModule: true,
    nftGatingScheduled: () => scheduled,
}))

const loadNftAllowlist = jest.fn()
jest.mock("@/features/staking/nftAllowlist", () => ({
    __esModule: true,
    loadNftAllowlist,
}))

const probes: { url: string; ok: boolean }[] = []
const probeSolanaEndpoints = jest.fn(async () => probes)
let endpoints: string[] = []
const HISTORY = "a stake that rebinds an older seat's NFT may not be admitted: ...; not known to keep full history: c.example"
const solanaFullHistoryWarning = jest.fn<() => Promise<string | null>>()
jest.mock("@/features/staking/solanaRpc", () => ({
    __esModule: true,
    probeSolanaEndpoints,
    resolveSolanaEndpoints: () => endpoints,
    endpointHostKey: (url: string) => new URL(url).hostname,
    solanaFullHistoryWarning,
}))

import { ensureNftGatingReady } from "@/features/staking/boot"

describe("ensureNftGatingReady", () => {
    beforeEach(() => {
        jest.clearAllMocks()
        scheduled = true
        loadNftAllowlist.mockImplementation(() => undefined)
        probes.splice(0, probes.length, { url: "https://api.mainnet-beta.solana.com", ok: true })
        endpoints = ["https://api.mainnet-beta.solana.com", "https://solana-rpc.publicnode.com"]
        probeSolanaEndpoints.mockImplementation(async () => probes)
        solanaFullHistoryWarning.mockResolvedValue(null)
    })

    it("checks nothing on a network that does not schedule NFT gating", async () => {
        scheduled = false
        await expect(ensureNftGatingReady()).resolves.toBeUndefined()
        expect(loadNftAllowlist).not.toHaveBeenCalled()
        expect(probeSolanaEndpoints).not.toHaveBeenCalled()
        expect(solanaFullHistoryWarning).not.toHaveBeenCalled()
    })

    it("starts and warns, never refuses, when an endpoint is not known to keep full history", async () => {
        solanaFullHistoryWarning.mockResolvedValue(HISTORY)
        await expect(ensureNftGatingReady()).resolves.toBeUndefined()
        expect(warning).toHaveBeenCalledWith(`[BOOT] ${HISTORY}`)
    })

    it("asks the endpoints' history together with the probes, so boot waits one read timeout at most", async () => {
        let historyAsked = () => {}
        const asked = new Promise<void>(resolve => (historyAsked = resolve))
        solanaFullHistoryWarning.mockImplementation(async () => {
            historyAsked()
            return null
        })
        // The probes answer only once the history was asked as well.
        probeSolanaEndpoints.mockImplementation(async () => {
            await asked
            return probes
        })
        await expect(ensureNftGatingReady()).resolves.toBeUndefined()
        expect(warning).not.toHaveBeenCalled()
    })

    it("starts with a readable allowlist and an answering endpoint", async () => {
        await expect(ensureNftGatingReady()).resolves.toBeUndefined()
        expect(loadNftAllowlist).toHaveBeenCalledTimes(1)
        expect(warning).not.toHaveBeenCalled()
    })

    it("starts and warns when no endpoint answers", async () => {
        probes.splice(0, probes.length, { url: "https://api.mainnet-beta.solana.com", ok: false })
        await expect(ensureNftGatingReady()).resolves.toBeUndefined()
        expect(warning.mock.calls.map(call => String(call[0])).join("\n")).toContain(
            "no Solana endpoint answers",
        )
    })

    it("starts and warns that it admits no seat when its endpoints have fewer than two host names", async () => {
        endpoints = ["https://rpc.example", "https://rpc.example:8899/other"]
        await expect(ensureNftGatingReady()).resolves.toBeUndefined()
        expect(warning.mock.calls.map(call => String(call[0])).join("\n")).toContain(
            "fewer than two different host names",
        )
    })

    it("refuses to start when the allowlist does not match its pin", async () => {
        loadNftAllowlist.mockImplementation(() => {
            throw new Error("NFT allowlist digest mismatch")
        })
        await expect(ensureNftGatingReady()).rejects.toThrow("digest mismatch")
    })
})
