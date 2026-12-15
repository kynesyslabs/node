/**
 * An identity confirmTx over OmniProtocol counts against the same per-address,
 * per-block limit as over HTTP, on both the EXECUTE and the CONFIRM opcode.
 */

import { beforeEach, describe, expect, it, jest, mock } from "bun:test"

const sharedState: { lastBlockNumber: number; genesisSudoPubkey?: string; publicKeyHex?: string } = { lastBlockNumber: 500 }
const trusted = new Set<string>()
const manageExecution = jest.fn(async (..._args: unknown[]) => ({
    result: 200,
    response: { valid: true },
    require_reply: false,
    extra: null,
}))
const handleValidateTransaction = jest.fn(async (..._args: unknown[]) => ({ valid: true }))

mock.module("src/utilities/sharedState", () => ({ getSharedState: sharedState }))
mock.module("@/utilities/sharedState", () => ({ getSharedState: sharedState }))
mock.module("src/utilities/logger", () => ({
    __esModule: true,
    default: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), warning: jest.fn(), error: jest.fn(), only: jest.fn() },
}))
// The count itself is RateLimiter.admitConfirm (rateLimiter.buckets test);
// this stub keeps its contract: per address and kind, per block, 4 identity
// confirms admitted and (here) 6 of other types.
const counts = new Map<string, { block: number; count: number }>()
const limiter = {
    isWhitelistedIP: (ip: string) => ip === "127.0.0.1",
    refreshValidatorKeys: async () => {},
    isTrustedPeerKey: (key: string) => trusted.has(key),
    isWhitelistedKey: (_key: string) => false,
    admitConfirm: (ip: string, identity: boolean) => {
        const key = `${identity ? "identity" : "other"}|${ip.replace(/^::ffff:/, "")}`
        const entry = counts.get(key)
        if (entry && entry.block === sharedState.lastBlockNumber) return ++entry.count <= (identity ? 4 : 6)
        counts.set(key, { block: sharedState.lastBlockNumber, count: 1 })
        return true
    },
    // 3 broadcasts per address per block here
    admitBroadcast: (ip: string) => {
        const key = `broadcast|${ip.replace(/^::ffff:/, "")}`
        const entry = counts.get(key)
        if (entry && entry.block === sharedState.lastBlockNumber) return ++entry.count <= 3
        counts.set(key, { block: sharedState.lastBlockNumber, count: 1 })
        return true
    },
}
mock.module("../../../network/middleware/rateLimiter", () => ({
    RateLimiter: { getInstance: () => limiter },
}))
mock.module("../../../network/manageExecution", () => ({ manageExecution }))
mock.module("../../../network/endpointHandlers", () => ({
    __esModule: true,
    default: { handleValidateTransaction },
}))

const { handleBroadcast, handleExecute, handleConfirm } = await import("./transaction")
const { encodeJsonRequest } = await import("../../serialization/jsonEnvelope")
const { decodeRpcResponse } = await import("../../serialization/jsonEnvelope")

const identityTx = { content: { type: "identity", data: ["identity", { method: "tlsn_identity_assign" }] } }
const nativeTx = { content: { type: "native", data: ["native", {}] } }

function execute(tx: unknown, ip: string, peerIdentity = "", isAuthenticated = false) {
    return handleExecute({
        message: { payload: encodeJsonRequest({ content: { extra: "confirmTx", data: tx } }) } as never,
        context: { peerIdentity, remoteAddress: ip, isAuthenticated },
        fallbackToHttp: async () => Buffer.alloc(0),
    })
}

function confirm(tx: unknown, ip: string) {
    return handleConfirm({
        message: { payload: encodeJsonRequest({ transaction: tx }) } as never,
        context: { peerIdentity: "", remoteAddress: ip },
        fallbackToHttp: async () => Buffer.alloc(0),
    })
}

const status = (buf: Buffer) => decodeRpcResponse(buf).result

beforeEach(() => {
    sharedState.lastBlockNumber += 1
    sharedState.genesisSudoPubkey = undefined
    sharedState.publicKeyHex = undefined
    manageExecution.mockClear()
    handleValidateTransaction.mockClear()
    trusted.clear()
})

describe("identity confirmTx limit over OmniProtocol", () => {
    it("refuses the fifth identity confirm from one address in a block on EXECUTE", async () => {
        for (let i = 0; i < 4; i++) {
            expect(status(await execute(identityTx, "198.51.100.1"))).toBe(200)
        }
        expect(status(await execute(identityTx, "::ffff:198.51.100.1"))).toBe(429)
        expect(manageExecution).toHaveBeenCalledTimes(4)

        // Another address keeps its own count, and the next block starts afresh.
        expect(status(await execute(identityTx, "198.51.100.2"))).toBe(200)
        sharedState.lastBlockNumber += 1
        expect(status(await execute(identityTx, "198.51.100.1"))).toBe(200)
    })

    it("counts an identity transaction whatever its payload tag says", async () => {
        const retagged = { content: { ...identityTx.content, data: ["x", identityTx.content.data[1]] } }
        for (let i = 0; i < 2; i++) {
            expect(status(await execute(retagged, "198.51.100.7"))).toBe(200)
            expect(status(await confirm(retagged, "198.51.100.7"))).toBe(200)
        }
        expect(status(await execute(retagged, "198.51.100.7"))).toBe(429)
    })

    it("counts the CONFIRM opcode against the same limit", async () => {
        for (let i = 0; i < 2; i++) {
            expect(status(await execute(identityTx, "198.51.100.3"))).toBe(200)
            expect(status(await confirm(identityTx, "198.51.100.3"))).toBe(200)
        }
        expect(status(await confirm(identityTx, "198.51.100.3"))).toBe(429)
        expect(handleValidateTransaction).toHaveBeenCalledTimes(2)
    })

    it("counts other types under their own limit, and leaves loopback and validators alone", async () => {
        for (let i = 0; i < 6; i++) {
            expect(status(await execute(nativeTx, "198.51.100.4"))).toBe(200)
            expect(status(await execute(identityTx, "127.0.0.1"))).toBe(200)
        }
        // Identity confirms from the same address keep their own count.
        expect(status(await execute(identityTx, "198.51.100.4"))).toBe(200)
        expect(status(await execute(nativeTx, "198.51.100.4"))).toBe(429)
        expect(status(await confirm(nativeTx, "198.51.100.4"))).toBe(429)
        trusted.add("0xvalidator")
        for (let i = 0; i < 6; i++) {
            expect(status(await execute(identityTx, "198.51.100.5", "0xvalidator", true))).toBe(200)
        }
        // An unauthenticated claim of a validator key earns nothing.
        for (let i = 0; i < 4; i++) await execute(identityTx, "198.51.100.6", "0xvalidator", false)
        expect(status(await execute(identityTx, "198.51.100.6", "0xvalidator", false))).toBe(429)
    })

    it("passes local=true for loopback or this node's own authenticated key and local=false otherwise", async () => {
        await execute(nativeTx, "127.0.0.1")
        expect(manageExecution.mock.calls.at(-1)?.[2]).toEqual({ local: true })

        await execute(nativeTx, "198.51.100.9")
        expect(manageExecution.mock.calls.at(-1)?.[2]).toEqual({ local: false })

        // Another staked validator's key is not this node's operator.
        trusted.add("0xvalidator")
        await execute(nativeTx, "198.51.100.9", "0xvalidator", true)
        expect(manageExecution.mock.calls.at(-1)?.[2]).toEqual({ local: false })

        sharedState.publicKeyHex = "0xournode"
        await execute(nativeTx, "198.51.100.9", "0xournode", true)
        expect(manageExecution.mock.calls.at(-1)?.[2]).toEqual({ local: true })
        await execute(nativeTx, "198.51.100.9", "0xournode", false)
        expect(manageExecution.mock.calls.at(-1)?.[2]).toEqual({ local: false })

        await confirm(nativeTx, "127.0.0.1")
        expect(handleValidateTransaction.mock.calls.at(-1)?.[2]).toEqual({ local: true })

        await handleConfirm({
            message: { payload: encodeJsonRequest({ transaction: nativeTx }) } as never,
            context: { peerIdentity: "" },
            fallbackToHttp: async () => Buffer.alloc(0),
        })
        expect(handleValidateTransaction.mock.calls.at(-1)?.[2]).toEqual({ local: false })
    })

    it("does not exempt the genesis sudo key from the identity confirm limit, while keeping local=true for seat intake", async () => {
        sharedState.genesisSudoPubkey = "0xsudo"
        for (let i = 0; i < 4; i++) {
            expect(status(await execute(identityTx, "198.51.100.10", "0xsudo", true))).toBe(200)
        }
        expect(status(await execute(identityTx, "198.51.100.10", "0xsudo", true))).toBe(429)

        // Seat-intake local exemption still applies for the authenticated sudo key.
        await execute(nativeTx, "198.51.100.10", "0xsudo", true)
        expect(manageExecution.mock.calls.at(-1)?.[2]).toEqual({ local: true })

        await handleConfirm({
            message: { payload: encodeJsonRequest({ transaction: nativeTx }) } as never,
            context: { peerIdentity: "0xsudo", remoteAddress: "198.51.100.10", isAuthenticated: true },
            fallbackToHttp: async () => Buffer.alloc(0),
        })
        expect(handleValidateTransaction.mock.calls.at(-1)?.[2]).toEqual({ local: true })
    })
})

describe("broadcastTx limit over OmniProtocol", () => {
    const broadcastOnExecute = (ip: string) =>
        handleExecute({
            message: { payload: encodeJsonRequest({ content: { extra: "broadcastTx", data: {} } }) } as never,
            context: { peerIdentity: "", remoteAddress: ip },
            fallbackToHttp: async () => Buffer.alloc(0),
        })
    const broadcast = (ip: string, data: unknown = {}) =>
        handleBroadcast({
            message: { payload: encodeJsonRequest({ content: { data } }) } as never,
            context: { peerIdentity: "", remoteAddress: ip },
            fallbackToHttp: async () => Buffer.alloc(0),
        })

    it("counts EXECUTE and BROADCAST broadcasts per address per block, and leaves loopback alone", async () => {
        expect(status(await broadcastOnExecute("198.51.100.20"))).toBe(200)
        expect(status(await broadcast("198.51.100.20"))).toBe(200)
        expect(status(await broadcastOnExecute("198.51.100.20"))).toBe(200)
        expect(status(await broadcast("198.51.100.20"))).toBe(429)
        expect(status(await broadcastOnExecute("198.51.100.20"))).toBe(429)
        for (let i = 0; i < 5; i++) expect(status(await broadcast("127.0.0.1"))).toBe(200)
        // Confirms keep their own count
        expect(status(await execute(nativeTx, "198.51.100.20"))).toBe(200)
    })

    it("refuses a BROADCAST payload over the tx topic's limit while gossip is on", async () => {
        const { Config } = await import("src/config")
        const real = Config.getInstance()
        const config = jest.spyOn(Config, "getInstance")
        try {
            config.mockReturnValue({ ...real, gossip: { ...real.gossip, enabled: true } } as never)
            const calls = manageExecution.mock.calls.length
            expect(status(await broadcast("198.51.100.21", "x".repeat(300 * 1024)))).toBe(413)
            expect(manageExecution.mock.calls.length).toBe(calls)
        } finally {
            config.mockRestore()
        }
    })

    it("refuses an EXECUTE or CONFIRM confirm over the tx topic's limit before decoding it, while gossip is on", async () => {
        const { Config } = await import("src/config")
        const real = Config.getInstance()
        const config = jest.spyOn(Config, "getInstance")
        try {
            config.mockReturnValue({ ...real, gossip: { ...real.gossip, enabled: true } } as never)
            const big = { content: { type: "native", data: ["native", { pad: "x".repeat(300 * 1024) }] } }
            const executions = manageExecution.mock.calls.length
            const validations = handleValidateTransaction.mock.calls.length
            expect(status(await execute(big, "198.51.100.22"))).toBe(413)
            expect(status(await confirm(big, "198.51.100.22"))).toBe(413)
            expect(manageExecution.mock.calls.length).toBe(executions)
            expect(handleValidateTransaction.mock.calls.length).toBe(validations)
            // Nothing was counted against the address either.
            expect(status(await execute(nativeTx, "198.51.100.22"))).toBe(200)
        } finally {
            config.mockRestore()
        }
    })
})
