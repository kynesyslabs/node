/**
 * The framer's storage is counted and given up: it grows only as far as the
 * frame its header announces, and storage left over after a large frame is
 * released once nothing buffered needs it.
 */
import { describe, expect, it } from "bun:test"

import { MessageFramer } from "./MessageFramer"

const frame = (sequence: number, size: number) =>
    MessageFramer.encodeMessage({ version: 1, opcode: 0xff, sequence, payloadLength: size }, Buffer.alloc(size, 0x5b))

describe("framer storage", () => {
    it("releases a large frame's storage once it is read", () => {
        const framer = new MessageFramer()
        const big = frame(1, 4 * 1024 * 1024)
        for (let at = 0; at < big.length; at += 256 * 1024) framer.addData(big.subarray(at, at + 256 * 1024))
        expect(framer.getRetainedBytes()).toBeGreaterThanOrEqual(big.length)
        expect(framer.extractMessage()?.header.sequence).toBe(1)
        // A few bytes of the next frame arrive, then the socket goes quiet.
        framer.addData(frame(2, 10).subarray(0, 20))
        framer.releaseSpare()
        expect(framer.getRetainedBytes()).toBe(20)
        framer.addData(frame(2, 10).subarray(20))
        expect(framer.extractMessage()?.header.sequence).toBe(2)
        framer.releaseSpare()
        expect(framer.getRetainedBytes()).toBeLessThanOrEqual(64 * 1024)
    })

    it("keeps storage sized for the frame still arriving, and never past it", () => {
        const framer = new MessageFramer()
        const big = frame(1, 2 * 1024 * 1024)
        let copies = 0
        let last = -1
        for (let at = 0; at < big.length; at += 4096) {
            framer.addData(big.subarray(at, at + 4096))
            framer.releaseSpare()
            const retained = framer.getRetainedBytes()
            if (retained !== last) copies++
            last = retained
            expect(retained).toBeLessThanOrEqual(Math.max(2 * framer.getBufferSize(), big.length + 4096))
        }
        // Doubling: a bounded number of copies, not one per chunk.
        expect(copies).toBeLessThan(16)
        expect(framer.extractMessage()?.header.sequence).toBe(1)
    })
})
