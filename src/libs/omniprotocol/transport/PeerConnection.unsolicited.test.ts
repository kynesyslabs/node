/**
 * An outbound connection drops answers no request of ours waits for from
 * their header, lets the late answers of its timed-out requests pass, and
 * closes once the peer keeps sending others.
 */

import { describe, expect, it, spyOn } from "bun:test"
import { EventEmitter } from "events"

import "./__fixtures__/omniTestMocks"

const { PeerConnection } = await import("./PeerConnection")
const { ConnectionState } = await import("./types")
const { MessageFramer } = await import("./MessageFramer")
const { UNSOLICITED_REPLIES_PER_MINUTE, PREAUTH_MAX_PAYLOAD_SIZE } = await import("../constants")
const { CONNECTION_REPLY_SEQUENCE } = await import("./types")

class FakeSocket extends EventEmitter {
    remoteAddress = "203.0.113.80"
    remotePort = 41000
    writable = true
    destroyed = false
    written: Buffer[] = []
    writableLength = 0
    setNoDelay() {}
    setKeepAlive() {}
    write(buf: Buffer, cb?: (e?: Error) => void) {
        this.written.push(buf)
        cb?.()
        return true
    }
    end() {}
    pause() {}
    resume() {}
    destroy() {
        this.destroyed = true
    }
}

const answer = (sequence: number, size = 64) =>
    MessageFramer.encodeMessage({ version: 1, opcode: 0xff, sequence, payloadLength: size }, Buffer.alloc(size, 0x5b))

function outbound() {
    const conn = new PeerConnection("0x" + "ab".repeat(32), "tcp://203.0.113.80:53551")
    const socket = new FakeSocket()
    const c = conn as any
    c.socket = socket
    c._state = ConnectionState.READY
    c.setupSocketHandlers()
    const close = spyOn(conn, "close")
    return { conn, socket, close }
}

describe("unsolicited answers on an outbound connection", () => {
    it("drops them without reading their bodies and closes once the peer keeps sending them", async () => {
        const { socket, close } = outbound()
        for (let i = 0; i < UNSOLICITED_REPLIES_PER_MINUTE - 1; i++) socket.emit("data", answer(10_000 + i, 4096))
        expect(close).not.toHaveBeenCalled()
        socket.emit("data", answer(20_000))
        expect(close).toHaveBeenCalledTimes(1)
    })

    it("still resolves the answer a request waits for", async () => {
        const { conn, socket, close } = outbound()
        const reply = conn.send(0x00, Buffer.from("{}"), { timeout: 5_000 })
        await new Promise(resolve => setTimeout(resolve, 0))
        const sequence = (conn as any).inFlightRequests.keys().next().value as number
        socket.emit("data", answer(sequence, 8))
        expect((await reply).equals(Buffer.alloc(8, 0x5b))).toBe(true)
        expect(close).not.toHaveBeenCalled()
    })

    it("lets the late answers of its timed-out requests pass uncounted", async () => {
        const { conn, socket, close } = outbound()
        const late = Array.from({ length: 8 }, () => conn.send(0x00, Buffer.from("{}"), { timeout: 50 }).catch(() => null))
        await new Promise(resolve => setTimeout(resolve, 0))
        const sequences = [...(conn as any).inFlightRequests.keys()] as number[]
        expect(sequences).toHaveLength(8)
        await Promise.all(late)
        for (const sequence of sequences) socket.emit("data", answer(sequence))
        for (let i = 0; i < UNSOLICITED_REPLIES_PER_MINUTE - 1; i++) socket.emit("data", answer(30_000 + i))
        expect(close).not.toHaveBeenCalled()
        socket.emit("data", answer(40_000))
        expect(close).toHaveBeenCalledTimes(1)
    })
})

describe("answers larger than their request allows", () => {
    it("refuses one from its header without reading it, and keeps the connection", async () => {
        const { ReplyTooLargeError } = await import("../types/errors")
        const { conn, socket, close } = outbound()
        const big = conn.send(0x00, Buffer.from("{}"), { timeout: 5_000, maxReplyBytes: 1024 })
        const small = conn.send(0x00, Buffer.from("{}"), { timeout: 5_000, maxReplyBytes: 1024 })
        await new Promise(resolve => setTimeout(resolve, 0))
        const [first, second] = [...(conn as any).inFlightRequests.keys()] as number[]
        const frame = answer(first, 8 * 1024 * 1024)
        socket.emit("data", frame.subarray(0, 64))
        const error = await big.catch(e => e)
        expect(error).toBeInstanceOf(ReplyTooLargeError)
        // The rest of it is dropped as it arrives.
        socket.emit("data", frame.subarray(64))
        expect((conn as any).framer.getBufferSize()).toBe(0)
        socket.emit("data", answer(second, 1024))
        expect((await small).length).toBe(1024)
        expect(close).not.toHaveBeenCalled()
    })
})

describe("storage after a large answer", () => {
    it("is given up and leaves the buffer budget when the socket goes quiet", async () => {
        const { omniBufferBudget } = await import("./bufferBudget")
        const { conn, socket } = outbound()
        socket.remoteAddress = "203.0.113.81"
        const reply = conn.send(0x00, Buffer.from("{}"), { timeout: 5_000 })
        await new Promise(resolve => setTimeout(resolve, 0))
        const [sequence] = [...(conn as any).inFlightRequests.keys()] as number[]
        const frame = answer(sequence, 4 * 1024 * 1024)
        for (let at = 0; at < frame.length; at += 256 * 1024) socket.emit("data", frame.subarray(at, at + 256 * 1024))
        expect((await reply).length).toBe(4 * 1024 * 1024)
        // A few bytes of a next frame, then nothing more.
        socket.emit("data", answer(sequence + 1, 10).subarray(0, 20))
        expect((conn as any).framer.getRetainedBytes()).toBe(20)
        expect(omniBufferBudget.heldBy(socket.remoteAddress)).toBe(20)
        await conn.close()
        expect(omniBufferBudget.heldBy(socket.remoteAddress)).toBe(0)
    })
})

describe("an answer sent on another connection of the same peer", () => {
    it("is held to its request's bound from its header, on a connection the peer opened", async () => {
        const { ReplyTooLargeError } = await import("../types/errors")
        const { ConnectionPool } = await import("./ConnectionPool")
        const { conn: ours } = outbound()
        const socket = new FakeSocket()
        const theirs = new PeerConnection(ours.peerIdentity, "tcp://203.0.113.80:53552", socket as any)
        ;(theirs as any)._state = ConnectionState.READY
        const pool = spyOn(ConnectionPool, "getInstance").mockReturnValue({
            getConnections: () => [ours, theirs],
        } as any)
        try {
            const big = ours.send(0x00, Buffer.from("{}"), { timeout: 5_000, maxReplyBytes: 1024 })
            const small = ours.send(0x00, Buffer.from("{}"), { timeout: 5_000, maxReplyBytes: 1024 })
            await new Promise(resolve => setTimeout(resolve, 0))
            const [first, second] = [...(ours as any).inFlightRequests.keys()] as number[]
            const frame = answer(first, 4 * 1024 * 1024)
            socket.emit("data", frame.subarray(0, 64))
            expect(await big.catch(e => e)).toBeInstanceOf(ReplyTooLargeError)
            expect((ours as any).inFlightRequests.has(first)).toBe(false)
            socket.emit("data", frame.subarray(64))
            expect((theirs as any).framer.getBufferSize()).toBe(0)
            socket.emit("data", answer(second, 1024))
            expect((await small).length).toBe(1024)
        } finally {
            pool.mockRestore()
        }
    })
})

describe("connection replies and large frames on an outbound connection", () => {
    it("drops repeated connection replies from their header and closes once the peer keeps sending them", async () => {
        const { conn, socket, close } = outbound()
        const checks = spyOn(MessageFramer.prototype as any, "validateChecksum")
        ;(conn as any).receivedReply = true
        for (let i = 0; i < UNSOLICITED_REPLIES_PER_MINUTE - 1; i++) {
            socket.emit("data", answer(CONNECTION_REPLY_SEQUENCE, 64 * 1024))
        }
        expect(checks).not.toHaveBeenCalled()
        expect(close).not.toHaveBeenCalled()
        socket.emit("data", answer(CONNECTION_REPLY_SEQUENCE, 64 * 1024))
        expect(close).toHaveBeenCalledTimes(1)
        checks.mockRestore()
    })

    it("drops a first connection reply larger than a capacity refusal, and closes on one past the pre-auth size", async () => {
        const { socket, close } = outbound()
        const checks = spyOn(MessageFramer.prototype as any, "validateChecksum")
        socket.emit("data", answer(CONNECTION_REPLY_SEQUENCE, 64 * 1024))
        expect(close).not.toHaveBeenCalled()
        socket.emit("data", answer(CONNECTION_REPLY_SEQUENCE, 16 * 1024 * 1024 - 64).subarray(0, 64 * 1024))
        expect(checks).not.toHaveBeenCalled()
        expect(close).toHaveBeenCalledTimes(1)
        checks.mockRestore()
    })

    it("holds requests from the peer to the pre-auth size; an awaited answer may still be full size", async () => {
        const { conn, socket, close } = outbound()
        const big = MessageFramer.encodeMessage(
            { version: 1, opcode: 0x10, sequence: 5, payloadLength: PREAUTH_MAX_PAYLOAD_SIZE + 1 },
            Buffer.alloc(PREAUTH_MAX_PAYLOAD_SIZE + 1),
        )
        const ends = spyOn(socket, "end")
        socket.emit("data", big.subarray(0, 64 * 1024))
        expect((conn as any).framer.buffer.length).toBe(0)
        expect(ends.mock.calls.length + close.mock.calls.length + (socket.destroyed ? 1 : 0)).toBeGreaterThan(0)

        const { conn: other, socket: otherSocket, close: otherClose } = outbound()
        const reply = other.send(0x00, Buffer.from("{}"), { timeout: 5_000 })
        await new Promise(resolve => setTimeout(resolve, 0))
        const sequence = (other as any).inFlightRequests.keys().next().value as number
        otherSocket.emit("data", answer(sequence, PREAUTH_MAX_PAYLOAD_SIZE + 1))
        expect((await reply).length).toBe(PREAUTH_MAX_PAYLOAD_SIZE + 1)
        expect(otherClose).not.toHaveBeenCalled()
        void conn
    })
})

