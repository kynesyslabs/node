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

/** What the real solanaFullHistoryWarning reads as the endpoint list. */
const identity = { validatorSolanaRpcs: "" }
jest.mock("src/config", () => ({
    __esModule: true,
    Config: { getInstance: () => ({ identity }) },
}))

const probes: { url: string; ok: boolean }[] = []
const probeSolanaEndpoints = jest.fn(async () => probes)
/** The configured endpoint URLs; host names are counted by the real endpointHostKey. */
let configured: string[] = []
jest.mock("@/features/staking/solanaRpc", () => {
    const actual = jest.requireActual("@/features/staking/solanaRpc") as typeof import("@/features/staking/solanaRpc")
    return {
        __esModule: true,
        probeSolanaEndpoints,
        resolveSolanaEndpoints: () => configured,
        endpointHostKey: actual.endpointHostKey,
        SOLANA_RPC_TIMEOUT_MS: actual.SOLANA_RPC_TIMEOUT_MS,
        // Real, over the same endpoints, with only getTransaction stubbed below.
        solanaFullHistoryWarning: actual.solanaFullHistoryWarning,
    }
})

/** Configure `urls`, each probed and answering, as probeSolanaEndpoints reports them (by host). */
function endpoints(...urls: string[]): void {
    configured = urls
    identity.validatorSolanaRpcs = urls.join(",")
    probes.splice(0, probes.length, ...urls.map(url => ({ url: new URL(url).host, ok: true })))
}

// Mirrors the pinned seat-NFT probe in solanaRpc.ts / scripts/node-doctor.
const OLDEST_SIGNATURE =
    "2iZWLe41z2pdLeRrx3rCnW5d9aTW9TQwRNxzA1RvnyomCALAujfLCFp7KL2rYhLT8TfThwGWJ3pWxUJmA3MS4LSm"
const OLDEST_TX = { slot: 370485348, meta: {}, transaction: { signatures: [OLDEST_SIGNATURE] } }

/** getTransaction(oldest seat NFT) by endpoint URL; an endpoint not named here returns it (full history). */
let history: Record<string, () => Promise<unknown>> = {}

const warned = () => warning.mock.calls.map(call => String(call[0])).join("\n")

import { Connection } from "@solana/web3.js"
import { SOLANA_RPC_TIMEOUT_MS } from "@/features/staking/solanaRpc"
import { ensureNftGatingReady } from "@/features/staking/boot"

describe("ensureNftGatingReady", () => {
    beforeEach(() => {
        jest.clearAllMocks()
        scheduled = true
        loadNftAllowlist.mockImplementation(() => undefined)
        history = {}
        jest.spyOn(Connection.prototype, "getTransaction").mockImplementation((function (this: Connection) {
            return (history[this.rpcEndpoint] ?? (() => Promise.resolve(OLDEST_TX)))()
        }) as never)
        // The built-in public endpoints.
        endpoints("https://api.mainnet-beta.solana.com", "https://solana-rpc.publicnode.com", "https://solana.api.pocket.network")
    })

    it("checks nothing on a network that does not schedule NFT gating", async () => {
        scheduled = false
        await expect(ensureNftGatingReady()).resolves.toBeUndefined()
        expect(loadNftAllowlist).not.toHaveBeenCalled()
        expect(probeSolanaEndpoints).not.toHaveBeenCalled()
    })

    it("starts with a readable allowlist and an answering endpoint", async () => {
        await expect(ensureNftGatingReady()).resolves.toBeUndefined()
        expect(loadNftAllowlist).toHaveBeenCalledTimes(1)
        expect(warning).not.toHaveBeenCalled()
    })

    it("starts and warns when no endpoint answers", async () => {
        probes.splice(0, probes.length, { url: "api.mainnet-beta.solana.com", ok: false })
        await expect(ensureNftGatingReady()).resolves.toBeUndefined()
        expect(warning.mock.calls.map(call => String(call[0])).join("\n")).toContain(
            "no Solana endpoint answers",
        )
    })

    it("starts and warns that it admits no challenge with one endpoint", async () => {
        endpoints("https://rpc.example")
        await expect(ensureNftGatingReady()).resolves.toBeUndefined()
        expect(warned()).toContain("admits no stake that takes a seat and no validatorChallenge")
        // Each check compares its own view of the transaction (fetchAgreedBy), not the whole of it.
        expect(warned()).toContain("return them alike")
        expect(warned()).not.toContain("same transaction")
    })

    it("starts and warns that it admits no challenge with one host name on two ports", async () => {
        endpoints("https://rpc.example:443", "https://rpc.example:8443")
        expect(probes.map(probe => probe.url)).toEqual(["rpc.example", "rpc.example:8443"])
        await expect(ensureNftGatingReady()).resolves.toBeUndefined()
        expect(warned()).toContain("admits no stake that takes a seat and no validatorChallenge")
    })

    it("starts and warns that it admits no challenge with one host name in two spellings", async () => {
        endpoints("https://RPC.example/a", "https://rpc.example./b")
        await expect(ensureNftGatingReady()).resolves.toBeUndefined()
        expect(warned()).toContain("admits no stake that takes a seat and no validatorChallenge")
    })

    it("starts without the challenge warning with two host names on ports of their own", async () => {
        endpoints("https://rpc-one.example:8443", "https://rpc-two.example:8899")
        await expect(ensureNftGatingReady()).resolves.toBeUndefined()
        expect(warned()).not.toContain("admits no stake that takes a seat")
        // Two hosts cannot outvote one that answers wrongly about who holds an NFT
        expect(warned()).toContain("fewer than three different host names")
    })

    it("does not warn about outvoting with three host names", async () => {
        endpoints("https://rpc-one.example", "https://rpc-two.example", "https://rpc-three.example")
        await expect(ensureNftGatingReady()).resolves.toBeUndefined()
        expect(warning).not.toHaveBeenCalled()
    })

    it("counts an endpoint whose URL does not parse for no host name", async () => {
        endpoints("https://a.example")
        configured = ["https://a.example", "https://b.example:99999"]
        probes.push({ url: "invalid-url", ok: false })
        await expect(ensureNftGatingReady()).resolves.toBeUndefined()
        expect(warned()).toContain("admits no stake that takes a seat and no validatorChallenge")
    })

    const NAMED = "not known to keep full history (did not return the oldest seat-NFT transaction, or no answer): "

    it("warns, naming the host, when an endpoint is not known to keep full transaction history", async () => {
        endpoints("https://rpc-one.example", "https://rpc-two.example/?api-key=secret", "https://rpc-three.example")
        history["https://rpc-two.example/?api-key=secret"] = () => Promise.resolve(null)
        history["https://rpc-three.example"] = () => Promise.resolve(null)
        await expect(ensureNftGatingReady()).resolves.toBeUndefined()
        expect(warned()).toContain("[BOOT] stakes that rebind an older seat's NFT and challenges against older seats may not be admitted")
        expect(warned()).toContain("Set VALIDATOR_SOLANA_RPCS to such endpoints only")
        expect(warned()).toContain(NAMED + "rpc-two.example")
        expect(warned()).not.toContain("rpc-one.example")
        expect(warned()).not.toContain("secret")
        // Three hosts answer and differ, so only the history warning is given.
        expect(warning).toHaveBeenCalledTimes(1)
    })

    it("does not warn about history when one pruned endpoint sits beside two full-history hosts (it abstains)", async () => {
        endpoints("https://rpc-one.example", "https://rpc-two.example", "https://rpc-three.example")
        history["https://rpc-three.example"] = () => Promise.resolve(null)
        await expect(ensureNftGatingReady()).resolves.toBeUndefined()
        expect(Connection.prototype.getTransaction).toHaveBeenCalledTimes(3)
        expect(warning).not.toHaveBeenCalled()
    })

    it("does not warn about history when every endpoint keeps it, on two hosts", async () => {
        endpoints("https://rpc-one.example", "https://rpc-two.example")
        await expect(ensureNftGatingReady()).resolves.toBeUndefined()
        expect(Connection.prototype.getTransaction).toHaveBeenCalledTimes(2)
        expect(warned()).not.toContain("full transaction history")
    })

    it("counts two full-history endpoints on one host name once", async () => {
        endpoints("https://rpc-one.example:443", "https://rpc-one.example:8443")
        await expect(ensureNftGatingReady()).resolves.toBeUndefined()
        expect(warned()).toContain("[BOOT] stakes that rebind an older seat's NFT and challenges against older seats may not be admitted")
        expect(warned()).toContain("the endpoints that keep it are on fewer than two hosts")
    })

    it("starts within one read timeout and warns, naming each history probe that fails or hangs, beside one full-history host", async () => {
        jest.useFakeTimers()
        try {
            endpoints(
                "https://rpc-one.example",
                "https://rpc-two.example",
                "https://rpc-three.example",
            )
            history["https://rpc-two.example"] = () => Promise.reject(new Error("403"))
            history["https://rpc-three.example"] = () => new Promise(() => {})
            const started = ensureNftGatingReady()
            for (let i = 0; i < 5; i++) await Promise.resolve()
            jest.advanceTimersByTime(SOLANA_RPC_TIMEOUT_MS)
            await expect(started).resolves.toBeUndefined()
            expect(warned()).toContain(NAMED + "rpc-two.example, rpc-three.example")
        } finally {
            jest.useRealTimers()
        }
    })

    it("refuses to start when the allowlist does not match its pin", async () => {
        loadNftAllowlist.mockImplementation(() => {
            throw new Error("NFT allowlist digest mismatch")
        })
        await expect(ensureNftGatingReady()).rejects.toThrow("digest mismatch")
    })
})
