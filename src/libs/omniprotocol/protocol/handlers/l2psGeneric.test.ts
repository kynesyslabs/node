/**
 * L2PS_GENERIC forwards an operation to the node-call handler. It keeps the
 * rules NODE_CALL applies: calls bound to a signed HTTP body are refused,
 * and the handler sees the proven peer key with the connection's address.
 */

import { beforeEach, describe, expect, it, jest, mock } from "bun:test"
import { mockL2psGateDormant } from "@/utilities/testSupport/coreMocks"

const manageNodeCall = jest.fn(async (..._args: unknown[]) => ({
    result: 200,
    response: "ok",
    require_reply: false,
    extra: null,
}))

mockL2psGateDormant()
mock.module("../../../network/manageNodeCall", () => ({ manageNodeCall }))
mock.module("src/libs/network/manageNodeCall", () => ({ manageNodeCall }))
mock.module("@/utilities/logger", () => ({
    __esModule: true,
    default: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), warning: jest.fn(), error: jest.fn(), only: jest.fn() },
}))

const { handleL2PSGeneric } = await import("./l2ps")
const { encodeJsonRequest, decodeRpcResponse } = await import("../../serialization/jsonEnvelope")

const call = async (operation: unknown, context: Record<string, unknown>) =>
    decodeRpcResponse(
        await handleL2PSGeneric({
            message: { payload: encodeJsonRequest({ operation, params: {} }) },
            context,
        } as never),
    )

describe("L2PS_GENERIC", () => {
    beforeEach(() => manageNodeCall.mockClear())

    it("refuses calls bound to a signed HTTP body before the node-call handler", async () => {
        const res = await call("requestTLSNproxy", {
            peerIdentity: "0xpeer",
            isAuthenticated: true,
            remoteAddress: "198.51.100.4",
        })
        expect(res.result).toBe(401)
        expect(manageNodeCall).not.toHaveBeenCalled()
    })

    it("refuses an operation that is not a string", async () => {
        const res = await call({ toString: "getPeerlist" }, { isAuthenticated: false, remoteAddress: "198.51.100.4" })
        expect(res.result).toBe(400)
        expect(manageNodeCall).not.toHaveBeenCalled()
    })

    it("passes the proven peer key and the connection's address", async () => {
        const res = await call("getPeerlist", {
            peerIdentity: "0xpeer",
            isAuthenticated: true,
            remoteAddress: "198.51.100.4",
        })
        expect(res.result).toBe(200)
        expect(manageNodeCall.mock.calls[0].slice(1)).toEqual(["0xpeer", "198.51.100.4"])
    })

    it("passes no key for an unproven identity", async () => {
        await call("getPeerlist", { peerIdentity: "0xclaimed", isAuthenticated: false, remoteAddress: "198.51.100.4" })
        expect(manageNodeCall.mock.calls[0].slice(1)).toEqual(["", "198.51.100.4"])
    })
})
