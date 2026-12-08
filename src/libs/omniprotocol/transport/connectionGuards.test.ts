/**
 * Limits one Omni connection lives under, whatever its peer proves: a frame
 * that starts must finish in time, partial frames count against a node-wide
 * and a per-IP budget, repeated bad auth blocks end the connection, and a
 * connection runs a bounded number of handlers at once.
 */

import { afterEach, describe, expect, it, mock } from "bun:test"
import { EventEmitter } from "events"

mock.module("src/utilities/logger", () => ({
    __esModule: true,
    default: {
        debug: mock(() => {}),
        info: mock(() => {}),
        warn: mock(() => {}),
        warning: mock(() => {}),
        error: mock(() => {}),
        only: mock(() => {}),
        custom: mock(() => {}),
    },
}))
mock.module("src/utilities/sharedState", () => ({
    getSharedState: {
        genesisBlockHash: "d5".repeat(32),
        publicKeyHex: "0x" + "cd".repeat(32),
        getConnectionString: async () => "",
        version: "test",
        getInfo: async () => ({}),
    },
}))

const { PeerConnection } = await import("./PeerConnection")
const { ConnectionState } = await import("./types")
const { BufferBudget, omniBufferBudget, partialFrameDeadlineMs } = await import("./bufferBudget")
const {
    OMNI_BUFFER_BUDGET_PER_IP_BYTES,
    OMNI_MAX_FAILED_AUTH,
    OMNI_MAX_SERVING_PER_CONNECTION,
    OMNI_MAX_UNSENT_REPLY_BYTES,
    PREAUTH_MAX_PAYLOAD_SIZE,
} = await import("../constants")
const { SignatureAlgorithm, SignatureMode } = await import("../auth/types")

class FakeSocket extends EventEmitter {
    remotePort = 41000
    writable = true
    destroyed = false
    ended = false
    written: Buffer[] = []
    writableLength = 0
    paused = false
    constructor(public remoteAddress = "203.0.113.70") {
        super()
    }
    setNoDelay() {}
    setKeepAlive() {}
    write(buf: Buffer, cb?: (e?: Error) => void) {
        this.written.push(buf)
        cb?.()
        return true
    }
    end() {
        this.ended = true
    }
    pause() {
        this.paused = true
    }
    resume() {
        this.paused = false
    }
    destroy() {
        if (this.destroyed) return
        this.destroyed = true
        setImmediate(() => this.emit("close"))
    }
}

function header(payloadLength: number, opcode = 0x10, sequence = 1): Buffer {
    const h = Buffer.alloc(12)
    h.writeUInt16BE(1, 0)
    h.writeUInt8(opcode, 2)
    h.writeUInt8(0, 3)
    h.writeUInt32BE(payloadLength, 4)
    h.writeUInt32BE(sequence, 8)
    return h
}

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
const open: any[] = []
function inbound(ip?: string) {
    const socket = new FakeSocket(ip)
    const conn: any = new PeerConnection("pending:test", "", socket as any)
    open.push(conn)
    return { conn, socket }
}

afterEach(async () => {
    PeerConnection.partialFrameDeadline = partialFrameDeadlineMs
    await Promise.all(open.splice(0).map(conn => conn.close().catch(() => {})))
})

describe("partial frame deadline", () => {
    it("grows with the frame and never drops under the floor", () => {
        expect(partialFrameDeadlineMs(100)).toBe(10_000)
        expect(partialFrameDeadlineMs(16 * 1024 * 1024)).toBe(64_000)
    })

    it("closes a connection whose started frame does not finish in time", async () => {
        PeerConnection.partialFrameDeadline = () => 30
        const { conn, socket } = inbound()
        socket.emit("data", Buffer.concat([header(1024 * 1024), Buffer.alloc(4096)]))

        await sleep(80)

        expect(socket.ended).toBe(true)
        expect(conn.getState()).toBeLessThanOrEqual(ConnectionState.CLOSING)
    })

    it("gives a frame whose header came split the deadline of its announced size, from its first byte", async () => {
        PeerConnection.partialFrameDeadline = bytes => (bytes < 1024 ? 30 : 150)
        const { socket } = inbound()
        const head = header(1024 * 1024)
        socket.emit("data", head.subarray(0, 6))
        await sleep(10)
        socket.emit("data", Buffer.concat([head.subarray(6), Buffer.alloc(4096)]))

        await sleep(60)
        expect(socket.ended).toBe(false)
        await sleep(150)
        expect(socket.ended).toBe(true)
    })

    it("leaves a connection alone once the frame completes", async () => {
        PeerConnection.partialFrameDeadline = () => 30
        const { conn, socket } = inbound()
        socket.emit("data", header(8, 0xff, 7))
        socket.emit("data", Buffer.alloc(8 + 4)) // payload and checksum

        await sleep(80)

        expect(socket.ended).toBe(false)
        expect(conn.getState()).toBe(ConnectionState.PENDING_AUTH)
    })
})

describe("buffer budget", () => {
    it("counts per IP and node-wide", () => {
        const budget = new BufferBudget(100, 60)
        expect(budget.update("a", 0, 50)).toBe(false)
        expect(budget.update("a", 0, 20)).toBe(true) // a: 70 > 60
        expect(budget.update("b", 0, 40)).toBe(true) // node: 110 > 100
        budget.update("a", 70, 0)
        expect(budget.heldBy("a")).toBe(0)
        expect(budget.heldTotal()).toBe(40)
    })

    it("closes the connection that takes its IP past the budget, and frees its share on close", () => {
        const ip = "198.51.100.77"
        const share = PREAUTH_MAX_PAYLOAD_SIZE - 1024
        const conns = []
        let filled = 0
        while (filled + share <= OMNI_BUFFER_BUDGET_PER_IP_BYTES) {
            const c = inbound(ip)
            c.socket.emit("data", Buffer.concat([header(PREAUTH_MAX_PAYLOAD_SIZE), Buffer.alloc(share - 12)]))
            expect(c.socket.ended).toBe(false)
            conns.push(c)
            filled += share
        }
        expect(omniBufferBudget.heldBy(ip)).toBe(filled)

        const last = inbound(ip)
        last.socket.emit("data", Buffer.concat([header(PREAUTH_MAX_PAYLOAD_SIZE), Buffer.alloc(share - 12)]))
        expect(last.socket.ended).toBe(true)
        expect(omniBufferBudget.heldBy(ip)).toBe(filled)

        conns[0].conn.close()
        expect(omniBufferBudget.heldBy(ip)).toBe(filled - share)
    })
})

describe("bad auth blocks and handler concurrency", () => {
    const badAuth = () => ({
        algorithm: SignatureAlgorithm.ED25519,
        signatureMode: SignatureMode.SIGN_TIMESTAMPED_PAYLOAD_HASH,
        timestamp: Date.now(),
        identity: Buffer.alloc(32, 7),
        signature: Buffer.alloc(64, 9),
    })

    it("closes an authenticated connection after repeated bad auth blocks", async () => {
        const { conn, socket } = inbound()
        conn._state = ConnectionState.READY
        const request = (seq: number) =>
            conn.handleIncomingRequest({ version: 1, opcode: 0x10, sequence: seq, payloadLength: 0 }, Buffer.alloc(0), badAuth())

        for (let i = 1; i < OMNI_MAX_FAILED_AUTH; i++) await request(i)
        expect(socket.ended).toBe(false)

        await request(OMNI_MAX_FAILED_AUTH)
        expect(socket.ended).toBe(true)
    })

    it("answers past the in-flight cap without running a handler", async () => {
        const { conn } = inbound()
        conn._state = ConnectionState.READY
        conn.servingRequests = OMNI_MAX_SERVING_PER_CONNECTION
        const sent: number[] = []
        conn.sendErrorResponse = async (_seq: number, code: number) => {
            sent.push(code)
        }

        await conn.handleIncomingRequest({ version: 1, opcode: 0x10, sequence: 5, payloadLength: 0 }, Buffer.alloc(0), null)

        expect(sent).toEqual([0xf429])
        expect(conn.servingRequests).toBe(OMNI_MAX_SERVING_PER_CONNECTION)
    })
})

describe("replies the peer does not read", () => {
    it("stop reading its requests until they drain", async () => {
        const { conn, socket } = inbound()
        conn._state = ConnectionState.READY

        await conn.sendResponse(1, Buffer.alloc(16))
        expect(socket.paused).toBe(false)

        socket.writableLength = OMNI_MAX_UNSENT_REPLY_BYTES
        await conn.sendResponse(2, Buffer.alloc(16))
        await conn.sendResponse(3, Buffer.alloc(16))
        expect(socket.paused).toBe(true)
        expect(socket.listenerCount("drain")).toBe(1)

        socket.writableLength = 0
        socket.emit("drain")
        expect(socket.paused).toBe(false)

        socket.writableLength = OMNI_MAX_UNSENT_REPLY_BYTES
        await conn.sendResponse(4, Buffer.alloc(16))
        expect(socket.paused).toBe(true)
    })

    it("stop a started frame's deadline while reads are held, and give it the rest after", async () => {
        PeerConnection.partialFrameDeadline = () => 60
        const { conn, socket } = inbound()
        conn._state = ConnectionState.READY
        socket.emit("data", Buffer.concat([header(1024 * 1024), Buffer.alloc(4096)]))
        await sleep(20)

        socket.writableLength = OMNI_MAX_UNSENT_REPLY_BYTES
        await conn.sendResponse(1, Buffer.alloc(16))
        expect(socket.paused).toBe(true)
        await sleep(150)
        expect(socket.ended).toBe(false)

        socket.writableLength = 0
        socket.emit("drain")
        await sleep(20)
        expect(socket.ended).toBe(false)
        await sleep(60)
        expect(socket.ended).toBe(true)
    })
})
