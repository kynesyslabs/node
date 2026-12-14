import { describe, expect, it } from "bun:test"

import { SMALL_REQUEST_MAX_PAYLOAD_SIZE } from "../constants"
import { OmniOpcode } from "../protocol/opcodes"
import { FrameTooLargeError, MessageFramer } from "./MessageFramer"

const frame = (opcode: number, size: number) =>
    MessageFramer.encodeMessage(
        { version: 1, opcode, sequence: 1, payloadLength: size },
        Buffer.alloc(size, 0x5b),
    )

function capped(): MessageFramer {
    const framer = new MessageFramer()
    framer.capSmallRequests()
    return framer
}

describe("MessageFramer small request caps", () => {
    it("refuses a query opcode past the small cap from its header", () => {
        const framer = capped()
        const data = frame(OmniOpcode.GET_BLOCK_BY_NUMBER, SMALL_REQUEST_MAX_PAYLOAD_SIZE + 1)
        // The header alone decides: the payload is never buffered whole.
        framer.addData(data.subarray(0, 32))
        expect(() => framer.extractMessage()).toThrow(FrameTooLargeError)
        expect(framer.getBufferSize()).toBe(0)
    })

    it("serves a query opcode inside the small cap", () => {
        const framer = capped()
        framer.addData(frame(OmniOpcode.GET_BLOCK_BY_NUMBER, 512))
        expect((framer.extractMessage()?.payload as Buffer).length).toBe(512)
    })

    it("leaves opcodes that carry transactions at the connection cap", () => {
        const framer = capped()
        framer.addData(frame(OmniOpcode.EXECUTE, SMALL_REQUEST_MAX_PAYLOAD_SIZE * 4))
        expect((framer.extractMessage()?.payload as Buffer).length).toBe(SMALL_REQUEST_MAX_PAYLOAD_SIZE * 4)
    })

    it("leaves answers alone: they travel under their own opcode", () => {
        const framer = capped()
        framer.addData(frame(0xff, SMALL_REQUEST_MAX_PAYLOAD_SIZE * 4))
        expect((framer.extractMessage()?.payload as Buffer).length).toBe(SMALL_REQUEST_MAX_PAYLOAD_SIZE * 4)
    })

    it("holds a proven validator to the small cap too", () => {
        const framer = capped()
        framer.setMaxPayloadSize(MessageFramer.MAX_PAYLOAD_SIZE)
        framer.addData(frame(OmniOpcode.GET_PEERLIST, SMALL_REQUEST_MAX_PAYLOAD_SIZE + 1).subarray(0, 32))
        expect(() => framer.extractMessage()).toThrow(FrameTooLargeError)
    })

    it("is off on a framer that only reads answers", () => {
        const framer = new MessageFramer()
        framer.addData(frame(OmniOpcode.GET_BLOCK_BY_NUMBER, SMALL_REQUEST_MAX_PAYLOAD_SIZE + 1))
        expect((framer.extractMessage()?.payload as Buffer).length).toBe(SMALL_REQUEST_MAX_PAYLOAD_SIZE + 1)
    })
})
