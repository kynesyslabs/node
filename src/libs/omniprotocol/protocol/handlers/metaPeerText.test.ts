/**
 * Protocol error and disconnect messages are the peer's text: the node logs
 * them bounded, on one line, with no control characters.
 */
import { describe, expect, it, jest, mock } from "bun:test"

const errors: string[] = []
const infos: string[] = []
mock.module("src/utilities/logger", () => ({
    default: {
        error: jest.fn((line: string) => errors.push(line)),
        warn: jest.fn(),
        info: jest.fn((line: string) => infos.push(line)),
        debug: jest.fn(),
    },
}))

const { handleProtoError, peerText } = await import("./meta")
const { encodeProtocolError } = await import("../../serialization/meta")
const { PROTO_ERROR_LOGGED_CHARS } = await import("../../constants")

describe("peer text in the log", () => {
    it("cuts a long message and removes line breaks and control characters", () => {
        expect(peerText("ok\nFAKE [ERROR] line\r\u001b[31m x")).toBe("ok FAKE [ERROR] line  [31m x")
        const long = peerText("a".repeat(60_000))
        expect(long.startsWith("a".repeat(PROTO_ERROR_LOGGED_CHARS) + "...")).toBe(true)
        expect(long).toContain("(60000 characters)")
        expect(long.length).toBeLessThan(PROTO_ERROR_LOGGED_CHARS + 40)
    })

    it("logs a reported protocol error as one bounded line", async () => {
        const payload = encodeProtocolError({ errorCode: 7, message: "x\n".repeat(30_000) })
        await handleProtoError({ message: { payload }, context: { peerIdentity: "peer" } } as never)
        expect(errors).toHaveLength(1)
        expect(errors[0]).not.toContain("\n")
        expect(errors[0].length).toBeLessThan(PROTO_ERROR_LOGGED_CHARS + 120)
    })
})
