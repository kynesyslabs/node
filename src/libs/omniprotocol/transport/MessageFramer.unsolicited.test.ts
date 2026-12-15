/**
 * On our outbound connections an answer frame no request waits for is
 * dropped from its header: its bytes are never buffered, checksummed or
 * decoded, and the frames after it are read as usual.
 */
import { describe, expect, it, spyOn } from "bun:test"

import { MessageFramer } from "./MessageFramer"

const frame = (opcode: number, sequence: number, size: number, fill = 0x5b) =>
    MessageFramer.encodeMessage({ version: 1, opcode, sequence, payloadLength: size }, Buffer.alloc(size, fill))

function outbound(waiting: Set<number>): MessageFramer {
    const framer = new MessageFramer()
    framer.capSmallRequests()
    framer.setUnwantedReply(sequence => !waiting.has(sequence))
    return framer
}

describe("unsolicited answer frames", () => {
    it("drops a large unwanted answer as it arrives and reads the next frame", () => {
        const framer = outbound(new Set([7]))
        const crc = spyOn(framer as any, "validateChecksum")
        const big = frame(0xff, 99, 8 * 1024 * 1024)
        const wanted = frame(0xff, 7, 16, 0x41)

        framer.addData(big.subarray(0, 64))
        const dropped = framer.extractMessage()
        expect(dropped?.unsolicited).toBe(true)
        expect((dropped?.payload as Buffer).length).toBe(0)
        expect(framer.extractMessage()).toBeNull()
        // The rest of it arrives in pieces and is never held.
        for (let at = 64; at < big.length; at += 1024 * 1024) {
            framer.addData(big.subarray(at, Math.min(at + 1024 * 1024, big.length)))
            expect(framer.getBufferSize()).toBe(0)
        }
        framer.addData(wanted)
        const next = framer.extractMessage()
        expect(next?.unsolicited).toBeUndefined()
        expect(next?.header.sequence).toBe(7)
        expect((next?.payload as Buffer).equals(Buffer.alloc(16, 0x41))).toBe(true)
        // Only the wanted answer was checksummed.
        expect(crc).toHaveBeenCalledTimes(1)
    })

    it("drops one held whole in a chunk along with the frames sharing it, and leaves requests alone", () => {
        const framer = outbound(new Set())
        framer.addData(Buffer.concat([frame(0xff, 3, 100), frame(0x01, 4, 10)]))
        expect(framer.extractMessage()?.unsolicited).toBe(true)
        const request = framer.extractMessage()
        expect(request?.unsolicited).toBeUndefined()
        expect(request?.header.opcode).toBe(0x01)
    })

    it("forgets a drop in progress when the connection resets", () => {
        const framer = outbound(new Set([5]))
        framer.addData(frame(0xff, 9, 4096).subarray(0, 64))
        expect(framer.extractMessage()?.unsolicited).toBe(true)
        framer.clear()
        framer.addData(frame(0xff, 5, 8))
        expect(framer.extractMessage()?.header.sequence).toBe(5)
    })
})
