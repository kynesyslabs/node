/**
 * A nodeCall reaches a handler only under its own name, given as a string.
 * Any other value (an array that would coerce to the name, an inherited key)
 * is an unknown message, so a gate that checks string names sees every
 * method the dispatcher runs.
 */

import { describe, expect, it, jest, mock } from "bun:test"

const requestTLSNproxy = jest.fn(async (_data: unknown, response: any) => response)
mock.module("./handlers", () => ({ handlerRegistry: { requestTLSNproxy } }))
mock.module("./server_rpc", () => ({
    emptyResponse: { result: 0, response: null, require_reply: false, extra: null },
}))
const quietLog = { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), warning: jest.fn(), error: jest.fn(), only: jest.fn() }
mock.module("src/utilities/logger", () => ({ __esModule: true, default: quietLog }))

// The per-caller read cap is covered in publicReadCap tests.
mock.module("./publicReadCap", () => ({ runPublicRead: (_s: string, _ip: unknown, read: () => unknown) => read() }))

const { manageNodeCall } = await import("./manageNodeCall")

describe("manageNodeCall", () => {
    it("runs a handler named by a string", async () => {
        const res = await manageNodeCall({ message: "requestTLSNproxy", data: {}, muid: "" } as any)
        expect(res.result).toBe(200)
        expect(requestTLSNproxy).toHaveBeenCalledTimes(1)
    })

    it.each([
        ["an array holding the name", ["requestTLSNproxy"]],
        ["an inherited key", "constructor"],
        ["another inherited key", "__proto__"],
        ["a number", 1],
    ])("answers %s as an unknown message", async (_label, message) => {
        requestTLSNproxy.mockClear()
        const res = await manageNodeCall({ message, data: {}, muid: "" } as any)
        expect(res.result).toBe(404)
        expect(requestTLSNproxy).not.toHaveBeenCalled()
    })
})
