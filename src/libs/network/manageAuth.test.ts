import { describe, expect, it, mock } from "bun:test"

const load = mock(async () => {
    throw new Error("the retired auth method must not read the node key")
})
mock.module("../crypto/cryptography", () => ({ __esModule: true, default: { load } }))

const { manageAuth } = await import("./manageAuth")

describe("manageAuth", () => {
    it("answers 410 for a signed or read-only request without side effects", async () => {
        for (const data of ["readonly", ["127.0.0.1:1", "00", "00"]]) {
            const reply = await manageAuth(data)
            expect(reply.result).toBe(410)
        }
        expect(load).not.toHaveBeenCalled()
    })
})
