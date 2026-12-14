/**
 * Limits one Omni connection lives under, whatever its peer proves: a frame
 * that starts must finish in time, partial frames count against a node-wide
 * and a per-IP budget, repeated bad auth blocks end the connection, and a
 * connection runs a bounded number of handlers at once.
 */

import { afterEach, describe, expect, it, spyOn } from "bun:test"
import { EventEmitter } from "events"

import "./__fixtures__/omniTestMocks"

const { PeerConnection } = await import("./PeerConnection")
const { ConnectionState } = await import("./types")
const { BufferBudget, omniBufferBudget, omniUnsentBudget, partialFrameDeadlineMs } = await import("./bufferBudget")
const { ConnectionPool } = await import("./ConnectionPool")
const {
    OMNI_BUFFER_BUDGET_PER_IP_BYTES,
    OMNI_MAX_FAILED_AUTH,
    OMNI_MAX_SERVING_PER_CONNECTION,
    OMNI_MAX_READ_HOLD_MS,
    OMNI_MAX_UNSENT_REPLY_BYTES,
    OMNI_UNSENT_BUDGET_PER_IP_BYTES,
    PREAUTH_MAX_PAYLOAD_SIZE,
} = await import("../constants")
const { SignatureAlgorithm, SignatureMode } = await import("../auth/types")

class FakeSocket extends EventEmitter {
    remotePort = 41000
    localAddress = "198.51.100.1"
    localPort = 53551
    writable = true
    destroyed = false
    ended = false
    written: Buffer[] = []
    writableLength = 0
    // Like Bun: a refused write keeps its bytes queued, and only a refused
    // write is followed by "drain".
    backlogged = false
    paused = false
    constructor(public remoteAddress = "203.0.113.70") {
        super()
    }
    setNoDelay() {}
    setKeepAlive() {}
    write(buf: Buffer, cb?: (e?: Error) => void) {
        this.written.push(buf)
        if (this.backlogged) this.writableLength += buf.length
        cb?.()
        return !this.backlogged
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
    PeerConnection.readHoldLimitMs = OMNI_MAX_READ_HOLD_MS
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

    it("closes at the first bad block a reconnecting address sends once it is past its budget", async () => {
        const { OMNI_FAILED_AUTH_PER_IP } = await import("../constants")
        const ip = "198.51.100.91"
        const failOn = async (c: { conn: any }, seq: number) =>
            c.conn.handleIncomingRequest({ version: 1, opcode: 0x10, sequence: seq, payloadLength: 0 }, Buffer.alloc(0), badAuth())

        // Fresh connections each stay under the per-connection close
        let sent = 0
        while (sent < OMNI_FAILED_AUTH_PER_IP) {
            const c = inbound(ip)
            c.conn._state = ConnectionState.READY
            for (let i = 1; i < OMNI_MAX_FAILED_AUTH && sent < OMNI_FAILED_AUTH_PER_IP; i++, sent++) {
                await failOn(c, i)
            }
            expect(c.socket.ended).toBe(false)
        }

        const next = inbound(ip)
        next.conn._state = ConnectionState.READY
        await failOn(next, 1)
        expect(next.socket.ended).toBe(true)

        // Another address is not affected
        const other = inbound("198.51.100.92")
        other.conn._state = ConnectionState.READY
        await failOn(other, 1)
        expect(other.socket.ended).toBe(false)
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
    function backlog(socket: any, bytes: number) {
        socket.backlogged = true
        socket.writableLength = bytes
    }
    function drained(socket: any) {
        socket.backlogged = false
        socket.writableLength = 0
        socket.emit("drain")
    }

    it("stop reading its requests until they drain", async () => {
        const { conn, socket } = inbound()
        conn._state = ConnectionState.READY

        await conn.sendResponse(1, Buffer.alloc(16))
        expect(socket.paused).toBe(false)

        backlog(socket, OMNI_MAX_UNSENT_REPLY_BYTES)
        await conn.sendResponse(2, Buffer.alloc(16))
        await conn.sendResponse(3, Buffer.alloc(16))
        expect(socket.paused).toBe(true)
        expect(socket.listenerCount("drain")).toBe(1)

        drained(socket)
        expect(socket.paused).toBe(false)

        backlog(socket, OMNI_MAX_UNSENT_REPLY_BYTES)
        await conn.sendResponse(4, Buffer.alloc(16))
        expect(socket.paused).toBe(true)
    })

    it("keep reading when the kernel took the write whole, since no drain would follow", async () => {
        const { conn, socket } = inbound()
        conn._state = ConnectionState.READY
        socket.writableLength = OMNI_MAX_UNSENT_REPLY_BYTES + 1

        await conn.sendResponse(1, Buffer.alloc(16))

        expect(socket.paused).toBe(false)
        expect(socket.listenerCount("drain")).toBe(0)
    })

    it("close a peer that leaves its replies unread past the hold limit", async () => {
        PeerConnection.readHoldLimitMs = 40
        const { conn, socket } = inbound()
        conn._state = ConnectionState.READY
        backlog(socket, OMNI_MAX_UNSENT_REPLY_BYTES)

        await conn.sendResponse(1, Buffer.alloc(16))
        expect(socket.paused).toBe(true)
        await sleep(80)

        expect(socket.ended).toBe(true)
    })

    it("stop a started frame's deadline while reads are held, and give it the rest after", async () => {
        PeerConnection.partialFrameDeadline = () => 60
        const { conn, socket } = inbound()
        conn._state = ConnectionState.READY
        socket.emit("data", Buffer.concat([header(1024 * 1024), Buffer.alloc(4096)]))
        await sleep(20)

        backlog(socket, OMNI_MAX_UNSENT_REPLY_BYTES)
        await conn.sendResponse(1, Buffer.alloc(16))
        expect(socket.paused).toBe(true)
        await sleep(150)
        expect(socket.ended).toBe(false)

        drained(socket)
        await sleep(20)
        expect(socket.ended).toBe(false)
        await sleep(60)
        expect(socket.ended).toBe(true)
    })

    it("close a connection that is not a proven validator past the per-IP unsent budget", async () => {
        const { conn, socket } = inbound("203.0.113.81")
        conn._state = ConnectionState.READY
        backlog(socket, OMNI_UNSENT_BUDGET_PER_IP_BYTES)

        await conn.sendResponse(1, Buffer.alloc(16))

        expect(socket.ended).toBe(true)
        await sleep(10)
        expect(omniUnsentBudget.heldBy("203.0.113.81")).toBe(0)
    })

    it("keep a proven validator past the unsent budget, and still hold its reads", async () => {
        const { conn, socket } = inbound("203.0.113.82")
        conn._state = ConnectionState.READY
        conn.provenValidator = true
        backlog(socket, OMNI_UNSENT_BUDGET_PER_IP_BYTES)

        await conn.sendResponse(1, Buffer.alloc(16))

        expect(socket.ended).toBe(false)
        expect(socket.paused).toBe(true)
        drained(socket)
        expect(omniUnsentBudget.heldBy("203.0.113.82")).toBe(0)
    })

    it("hold reads on the connection that owns the socket a reply went out on", async () => {
        const primary = inbound("203.0.113.83")
        const secondarySocket = new FakeSocket("203.0.113.83")
        secondarySocket.remotePort = 41001
        const secondary = { conn: new PeerConnection("pending:test", "", secondarySocket as any) as any, socket: secondarySocket }
        open.push(secondary.conn)
        primary.conn._state = ConnectionState.READY
        secondary.conn._state = ConnectionState.READY
        primary.socket.writable = false
        const pool = spyOn(ConnectionPool, "getInstance").mockReturnValue({
            getConnections: () => [primary.conn, secondary.conn],
        } as any)
        try {
            backlog(secondary.socket, OMNI_MAX_UNSENT_REPLY_BYTES)
            await primary.conn.sendResponse(1, Buffer.alloc(16))
        } finally {
            pool.mockRestore()
        }

        expect(secondary.socket.paused).toBe(true)
        expect(secondary.conn.readHoldTimer).not.toBeNull()
        expect(primary.conn.readHoldTimer).toBeNull()
        drained(secondary.socket)
        expect(secondary.socket.paused).toBe(false)
    })
})

describe("failed auth counts per address", () => {
    it("start over once the window passes, and track a bounded number of addresses", async () => {
        const { AuthFailureCounter } = await import("./authFailures")
        const counter = new AuthFailureCounter(2, 1_000, 3)
        expect(counter.note("a", 0)).toBe(false)
        expect(counter.note("a", 10)).toBe(false)
        expect(counter.note("a", 20)).toBe(true)
        expect(counter.note("a", 1_000)).toBe(false)
        for (const ip of ["b", "c", "d", "e"]) counter.note(ip, 1_100)
        expect(counter.tracked()).toBe(3)
    })
})
