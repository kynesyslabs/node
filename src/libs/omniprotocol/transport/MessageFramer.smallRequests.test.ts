import { describe, expect, it } from "bun:test"

import { PREAUTH_MAX_PAYLOAD_SIZE, SMALL_REQUEST_MAX_PAYLOAD_SIZE, UNSIGNED_NODE_CALL_MAX_PAYLOAD_SIZE } from "../constants"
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
    it("has no obsolete close-on-budget error path", async () => {
        const module = await import("./MessageFramer") as Record<string, unknown>
        expect(module.NodeCallBudgetExceededError).toBeUndefined()
    })
    it("caps unsigned NODE_CALL from its header", () => {
        const framer = capped()
        framer.addData(frame(OmniOpcode.NODE_CALL, UNSIGNED_NODE_CALL_MAX_PAYLOAD_SIZE + 1).subarray(0, 16))
        expect(() => framer.extractMessage()).toThrow(FrameTooLargeError)
        expect(framer.getBufferSize()).toBe(0)
    })

    it("accepts unsigned NODE_CALL within its cap", () => {
        const framer = capped()
        framer.addData(frame(OmniOpcode.NODE_CALL, UNSIGNED_NODE_CALL_MAX_PAYLOAD_SIZE))
        expect((framer.extractMessage()?.payload as Buffer).length).toBe(UNSIGNED_NODE_CALL_MAX_PAYLOAD_SIZE)
    })

    it("holds an auth-flagged NODE_CALL header up to the pre-auth cap", () => {
        const framer = capped()
        const data = frame(OmniOpcode.NODE_CALL, UNSIGNED_NODE_CALL_MAX_PAYLOAD_SIZE + 1)
        data[3] = 1
        framer.addData(data.subarray(0, 16))
        expect(framer.extractMessage()).toBeNull()
        expect(framer.getBufferSize()).toBe(16)
        const tooLarge = frame(OmniOpcode.NODE_CALL, PREAUTH_MAX_PAYLOAD_SIZE + 1)
        tooLarge[3] = 1
        const other = capped()
        other.addData(tooLarge.subarray(0, 16))
        expect(() => other.extractMessage()).toThrow(FrameTooLargeError)
    })

    it("admits each untrusted NODE_CALL only once, before checksum validation", () => {
        const framer = capped()
        let admissions = 0
        framer.setNodeCallAdmission(() => { admissions++; return true })
        const data = frame(OmniOpcode.NODE_CALL, 100)
        framer.addData(data.subarray(0, 16))
        expect(framer.extractMessage()).toBeNull()
        framer.addData(data.subarray(16, 32))
        expect(framer.extractMessage()).toBeNull()
        framer.addData(data.subarray(32))
        expect(framer.extractMessage()?.payload.length).toBe(100)
        expect(admissions).toBe(1)
    })

    it("marks an over-budget frame busy without checking its bad checksum", () => {
        const framer = capped()
        framer.setNodeCallAdmission(() => false)
        const data = frame(OmniOpcode.NODE_CALL, 128)
        framer.addData(data.subarray(0, 16))
        expect(framer.extractMessage()).toBeNull()
        data[data.length - 1] ^= 0xff
        framer.addData(data.subarray(16))
        expect(framer.extractMessage()?.budgetRejected).toBe(true)
        expect(framer.getBufferSize()).toBe(0)
    })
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

    it("lets a proven validator send larger NODE_CALL requests", () => {
        const framer = capped()
        framer.trustNodeCalls()
        framer.setMaxPayloadSize(MessageFramer.MAX_PAYLOAD_SIZE)
        framer.setNodeCallAdmission(() => { throw new Error("validator was budgeted") })
        framer.addData(frame(OmniOpcode.NODE_CALL, UNSIGNED_NODE_CALL_MAX_PAYLOAD_SIZE + 1))
        expect(framer.extractMessage()?.payload.length).toBe(UNSIGNED_NODE_CALL_MAX_PAYLOAD_SIZE + 1)
    })

    it("is off on a framer that only reads answers", () => {
        const framer = new MessageFramer()
        framer.addData(frame(OmniOpcode.GET_BLOCK_BY_NUMBER, SMALL_REQUEST_MAX_PAYLOAD_SIZE + 1))
        expect((framer.extractMessage()?.payload as Buffer).length).toBe(SMALL_REQUEST_MAX_PAYLOAD_SIZE + 1)
    })
})

describe("PROTO_ERROR frame cap", () => {
    it("refuses an unauthenticated protocol error over the small request cap from its header", () => {
        const framer = capped()
        framer.addData(frame(OmniOpcode.PROTO_ERROR, SMALL_REQUEST_MAX_PAYLOAD_SIZE + 1).subarray(0, 16))
        expect(() => framer.extractMessage()).toThrow(FrameTooLargeError)
        expect(framer.getBufferSize()).toBe(0)
    })
})
