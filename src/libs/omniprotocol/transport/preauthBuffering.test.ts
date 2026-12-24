/**
 * An inbound socket that never authenticates must not keep memory alive.
 * close() only half-closes the socket, so a client that never sends its FIN
 * kept it open in CLOSING after the auth timeout, and every byte it sent
 * afterwards was still appended to the framer.
 */

import { beforeEach, describe, expect, it, mock } from "bun:test"
import { EventEmitter } from "events"
import forge from "node-forge"
import { OmniOpcode } from "../protocol/opcodes"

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

mock.module("src/libs/network/manageNodeCall", () => ({
    manageNodeCall: async () => ({ result: 200, response: "ok", require_reply: false, extra: null }),
}))

const { PeerConnection } = await import("./PeerConnection")
const { ConnectionPool } = await import("./ConnectionPool")
const { ConnectionState } = await import("./types")
const { MessageFramer } = await import("./MessageFramer")
const { PEER_CLOSE_GRACE_MS, PREAUTH_MAX_PAYLOAD_SIZE } = await import("../constants")
const { encodeNodeCallRequest, decodeNodeCallResponse, decodeOmniErrorReply } = await import("../serialization/control")
const { nodeCallBudget } = await import("./nodeCallBudget")
const log: any = (await import("src/utilities/logger")).default

/** A client that ignores our FIN: end() never leads to "close". */
class StubbornSocket extends EventEmitter {
    remoteAddress = "203.0.113.50"
    remotePort = 41000
    writable = true
    destroyed = false
    ended = false
    setNoDelay() {}
    setKeepAlive() {}
    write(_buf: Buffer, cb?: (e?: Error) => void) {
        cb?.()
        return true
    }
    end() {
        this.ended = true
    }
    destroy() {
        if (this.destroyed) return
        this.destroyed = true
        setImmediate(() => this.emit("close"))
    }
}

/** A frame header announcing `payloadLength` bytes that are never all sent. */
function partialFrame(payloadLength: number, bodyBytes: number): Buffer {
    const header = Buffer.alloc(12)
    header.writeUInt16BE(1, 0) // version
    header.writeUInt8(0x10, 2) // opcode
    header.writeUInt8(0, 3) // flags: no auth block
    header.writeUInt32BE(payloadLength, 4)
    header.writeUInt32BE(1, 8) // sequence
    return Buffer.concat([header, Buffer.alloc(bodyBytes, 0x41)])
}

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
const bufferedBytes = (conn: any): number => conn.framer.getBufferSize()

beforeEach(() => nodeCallBudget.reset())

describe("PeerConnection small request caps", () => {
    it("accepts an old peer's unsigned 1,000-hash transaction request", () => {
        const socket = new StubbornSocket()
        const conn = new PeerConnection("pending:old-peer", "", socket as any)
        const hashes = Array.from({ length: 1000 }, (_, i) => "0x" + i.toString(16).padStart(64, "0"))
        const payload = encodeNodeCallRequest({ method: "getTxsByHashes", params: [{ hashes }] })
        expect(payload.length).toBeGreaterThan(64 * 1024)
        socket.emit("data", MessageFramer.encodeMessage(
            { version: 1, opcode: OmniOpcode.NODE_CALL, sequence: 1, payloadLength: payload.length }, payload,
        ))
        expect(socket.ended).toBe(false)
        expect(bufferedBytes(conn)).toBe(0)
        conn.close()
    })

    it("does not budget a proven validator's 100-block sync page", async () => {
        PeerConnection.validatorLookup = async () => true
        const socket = new StubbornSocket()
        const conn: any = new PeerConnection("pending:validator", "", socket as any)
        await conn.adoptVerifiedIdentity("0x" + "ab".repeat(32))
        const hashes = Array.from({ length: 1000 }, (_, i) => "0x" + i.toString(16).padStart(64, "0"))
        const payload = encodeNodeCallRequest({ method: "getTxsByHashes", params: [{ hashes }] })
        for (let i = 0; i < 100; i++) {
            socket.emit("data", MessageFramer.encodeMessage(
                { version: 1, opcode: OmniOpcode.NODE_CALL, sequence: i + 1, payloadLength: payload.length }, payload,
            ))
        }
        expect(socket.ended).toBe(false)
        expect(bufferedBytes(conn)).toBe(0)
        conn.close()
    })

    it("counts unsigned NODE_CALL bytes from the same IP across connections without closing", () => {
        const payload = encodeNodeCallRequest({ method: "ping", params: [{ fill: "x".repeat(60 * 1024) }] })
        const send = (socket: StubbornSocket, sequence: number) => socket.emit("data", MessageFramer.encodeMessage(
            { version: 1, opcode: OmniOpcode.NODE_CALL, sequence, payloadLength: payload.length }, payload,
        ))
        const firstSocket = new StubbornSocket()
        const first = new PeerConnection("pending:first", "", firstSocket as any)
        for (let i = 0; i < 70; i++) send(firstSocket, i + 1)
        expect(firstSocket.ended).toBe(false)
        first.close()

        const secondSocket = new StubbornSocket()
        const second = new PeerConnection("pending:second", "", secondSocket as any)
        for (let i = 0; i < 70; i++) send(secondSocket, i + 71)
        expect(secondSocket.ended).toBe(false)
        second.close()
    })

    it("holds query requests to the small cap on outbound connections too", async () => {
        const { SMALL_REQUEST_MAX_PAYLOAD_SIZE } = await import("../constants")
        const outbound = new PeerConnection("peer", "tcp://127.0.0.1:1")
        const framer = (outbound as any).framer as InstanceType<typeof MessageFramer>
        const size = SMALL_REQUEST_MAX_PAYLOAD_SIZE + 1
        framer.addData(
            MessageFramer.encodeMessage(
                { version: 1, opcode: OmniOpcode.GET_BLOCK_BY_NUMBER, sequence: 1, payloadLength: size },
                Buffer.alloc(size),
            ).subarray(0, 32),
        )
        expect(() => framer.extractMessage()).toThrow(/exceeds maximum/)
    })
})

describe("PeerConnection pre-auth buffering", () => {
    it("destroys a socket that ignores the FIN after the auth timeout", async () => {
        const socket = new StubbornSocket()
        const conn: any = new PeerConnection("pending:test", "", socket as any)
        const closed = mock(() => {})
        conn.on("close", closed)

        // Restart the auth timer with a short timeout instead of waiting 5 s.
        clearTimeout(conn.authTimer)
        conn.authTimeout = 20
        conn.startAuthTimeout()

        await sleep(20 + PEER_CLOSE_GRACE_MS + 200)

        expect(socket.ended).toBe(true)
        expect(socket.destroyed).toBe(true)
        expect(conn.getState()).toBe(ConnectionState.CLOSED)
        // The pool frees the connection's slots on this event.
        expect(closed).toHaveBeenCalledTimes(1)
    })

    it("drops what was buffered and ignores data sent after close()", async () => {
        const socket = new StubbornSocket()
        const conn: any = new PeerConnection("pending:test", "", socket as any)

        socket.emit("data", partialFrame(1024 * 1024, 64 * 1024))
        expect(bufferedBytes(conn)).toBeGreaterThan(64 * 1024)

        const closing = conn.close()
        expect(conn.getState()).toBe(ConnectionState.CLOSING)
        expect(bufferedBytes(conn)).toBe(0)

        // The client keeps streaming a new frame into the half-closed socket.
        socket.emit("data", partialFrame(1024 * 1024, 256 * 1024))
        for (let i = 0; i < 2; i++) {
            socket.emit("data", Buffer.alloc(256 * 1024, 0x42))
        }
        expect(bufferedBytes(conn)).toBe(0)

        await closing
        expect(socket.destroyed).toBe(true)
    })

    it("closes a pending connection that announces a frame above the pre-auth cap", () => {
        const socket = new StubbornSocket()
        const conn: any = new PeerConnection("pending:test", "", socket as any)

        socket.emit("data", partialFrame(PREAUTH_MAX_PAYLOAD_SIZE + 1, 64 * 1024))

        expect(bufferedBytes(conn)).toBe(0)
        expect(socket.ended).toBe(true)
        expect(conn.getState()).toBeLessThanOrEqual(ConnectionState.CLOSING)
    })

    it("accepts a frame up to the pre-auth cap before authentication", () => {
        const socket = new StubbornSocket()
        const conn: any = new PeerConnection("pending:test", "", socket as any)

        socket.emit("data", partialFrame(PREAUTH_MAX_PAYLOAD_SIZE, 64 * 1024))

        expect(bufferedBytes(conn)).toBeGreaterThan(64 * 1024)
        expect(conn.getState()).toBe(ConnectionState.PENDING_AUTH)
        expect(socket.ended).toBe(false)
        conn.close()
    })

    it("keeps the pre-auth cap for a proven key the chain does not list as a validator", async () => {
        PeerConnection.validatorLookup = async () => false
        const socket = new StubbornSocket()
        const conn: any = new PeerConnection("pending:test", "", socket as any)
        await conn.adoptVerifiedIdentity("0x" + "ab".repeat(32))

        socket.emit("data", partialFrame(PREAUTH_MAX_PAYLOAD_SIZE * 2, 64 * 1024))

        expect(bufferedBytes(conn)).toBe(0)
        expect(conn.getState()).toBe(ConnectionState.READY)
        conn.close()
    })

    it("does not close a ready peer for a different small-request cap", async () => {
        PeerConnection.validatorLookup = async () => false
        const socket = new StubbornSocket()
        const conn: any = new PeerConnection("pending:test", "", socket as any)
        await conn.adoptVerifiedIdentity("0x" + "ab".repeat(32))
        const size = 64 * 1024 + 1
        socket.emit("data", MessageFramer.encodeMessage(
            { version: 1, opcode: OmniOpcode.GET_BLOCK_BY_NUMBER, sequence: 1, payloadLength: size },
            Buffer.alloc(size),
        ))
        expect(socket.ended).toBe(false)
        conn.close()
    })

    it("restores the full frame limit once the identity is a proven validator", async () => {
        PeerConnection.validatorLookup = async () => true
        const socket = new StubbornSocket()
        const conn: any = new PeerConnection("pending:test", "", socket as any)
        await conn.adoptVerifiedIdentity("0x" + "ab".repeat(32))

        socket.emit("data", partialFrame(PREAUTH_MAX_PAYLOAD_SIZE * 2, 64 * 1024))

        expect(bufferedBytes(conn)).toBeGreaterThan(64 * 1024)
        expect(conn.getState()).toBe(ConnectionState.READY)
        expect(socket.ended).toBe(false)
        conn.close()
    })
})

describe("MessageFramer partial auth block", () => {
    it("waits for more data without logging an error", () => {
        // Header with the auth flag, then an auth block whose identity claims
        // 3000 bytes (within the bound) and is cut short.
        const header = Buffer.alloc(12)
        header.writeUInt16BE(1, 0)
        header.writeUInt8(0x10, 2)
        header.writeUInt8(0x01, 3)
        header.writeUInt32BE(8, 4)
        header.writeUInt32BE(1, 8)
        const authHead = Buffer.alloc(12)
        authHead.writeUInt8(1, 0) // algorithm
        authHead.writeUInt8(1, 1) // signature mode
        authHead.writeUInt16BE(3000, 10) // identity length
        const framer = new MessageFramer()
        framer.addData(Buffer.concat([header, authHead, Buffer.alloc(2 * 1024, 0x43)]))

        log.error.mockClear()
        expect(framer.extractMessage()).toBeNull()
        expect(log.error.mock.calls.length).toBe(0)
    })
})

/** One end of an in-memory TCP link; closing either end closes both. */
class LinkedSocket extends EventEmitter {
    peer!: LinkedSocket
    remoteAddress = "198.51.100.1"
    remotePort = 42000
    localAddress = "198.51.100.2"
    localPort = 53551
    writable = true
    destroyed = false
    ended = false
    written: Buffer[] = []
    setNoDelay() {}
    setKeepAlive() {}
    write(buf: Buffer, cb?: (e?: Error) => void) {
        this.written.push(buf)
        const peer = this.peer
        setImmediate(() => {
            if (!peer.destroyed) peer.emit("data", buf)
        })
        cb?.()
        return true
    }
    end() {
        this.ended = true
        this.destroy()
    }
    destroy() {
        for (const side of [this, this.peer]) {
            if (side.destroyed) continue
            side.destroyed = true
            side.writable = false
            setImmediate(() => side.emit("close"))
        }
    }
}

function link(): [LinkedSocket, LinkedSocket] {
    const a = new LinkedSocket()
    const b = new LinkedSocket()
    a.peer = b
    b.peer = a
    return [a, b]
}

describe("PeerConnection large first request", () => {
    const pair = forge.pki.ed25519.generateKeyPair()
    const publicKey = Buffer.from(pair.publicKey)
    const privateKey = Buffer.from(pair.privateKey)

    /** A dialled connection and the peer's fresh inbound side of it. */
    function connected() {
        const [outSocket, inSocket] = link()
        const outbound: any = new PeerConnection("0x" + "cd".repeat(32), "tcp://198.51.100.2:53551")
        outbound.socket = outSocket
        outbound.setupSocketHandlers()
        outbound._state = ConnectionState.READY
        const inbound: any = new PeerConnection("pending:test", "", inSocket as any)
        return { outbound, inbound, outSocket, inSocket }
    }

    // The inbound side lifts its frame cap for validators only.
    beforeEach(() => {
        PeerConnection.validatorLookup = async () => true
    })

    it("refuses a large request from a key that is not a validator", async () => {
        PeerConnection.validatorLookup = async () => false
        const { outbound, inbound } = connected()
        const payload = nodeCall(PREAUTH_MAX_PAYLOAD_SIZE + 1024)

        const sent = outbound.sendAuthenticated(OmniOpcode.NODE_CALL, payload, privateKey, publicKey, { timeout: 300 })

        await expect(sent).rejects.toThrow()
        // The proof ping did not grant validator trust; no large frame remains buffered.
        expect(bufferedBytes(inbound)).toBeLessThan(PREAUTH_MAX_PAYLOAD_SIZE)
        await outbound.close()
        await inbound.close()
    })

    const nodeCall = (bytes: number) =>
        encodeNodeCallRequest({ method: "getBulk", params: [{ blob: "x".repeat(bytes) }] })
    const opcodesSent = (socket: LinkedSocket) => socket.written.map(frame => frame.readUInt8(2))

    it("gets a request above the pre-auth cap through on a fresh connection", async () => {
        const { outbound, inbound, inSocket } = connected()
        const payload = nodeCall(PREAUTH_MAX_PAYLOAD_SIZE + 1024)
        expect(payload.length).toBeGreaterThan(PREAUTH_MAX_PAYLOAD_SIZE)

        const response = await outbound.sendAuthenticated(OmniOpcode.NODE_CALL, payload, privateKey, publicKey)

        expect(decodeNodeCallResponse(response).status).toBe(200)
        expect(inbound.getState()).toBe(ConnectionState.READY)
        expect(inbound.peerIdentity).toBe("0x" + publicKey.toString("hex"))
        expect(inSocket.destroyed).toBe(false)
        await outbound.close()
    })

    it("proves a validator before unsigned 100-block sync batches", async () => {
        const { outbound, inbound, outSocket } = connected()
        const pool: any = new ConnectionPool()
        pool.acquire = async () => outbound
        pool.release = () => {}
        const hashes = Array.from({ length: 1000 }, (_, i) => "0x" + i.toString(16).padStart(64, "0"))
        const payload = encodeNodeCallRequest({ method: "getTxsByHashes", params: [{ hashes }] })
        const address = "tcp://198.51.100.2:53551"
        expect(decodeNodeCallResponse(await pool.sendWithProof(
            "0x" + "cd".repeat(32), address, OmniOpcode.NODE_CALL, payload, privateKey, publicKey,
        )).status).toBe(200)
        for (let i = 1; i < 100; i++) {
            expect(decodeNodeCallResponse(await pool.send(
                "0x" + "cd".repeat(32), address, OmniOpcode.NODE_CALL, payload,
            )).status).toBe(200)
        }
        expect(inbound.isProvenValidator()).toBe(true)
        expect(opcodesSent(outSocket).filter(opcode => opcode === OmniOpcode.PROTO_PING)).toHaveLength(1)
        await pool.shutdown()
        await outbound.close()
    })

    it("serves a non-validator's unsigned 100-block page and returns busy after its budget", async () => {
        PeerConnection.validatorLookup = async () => false
        const { outbound, inbound } = connected()
        const hashes = Array.from({ length: 1000 }, (_, i) => "0x" + i.toString(16).padStart(64, "0"))
        const payload = encodeNodeCallRequest({ method: "getTxsByHashes", params: [{ hashes }] })
        for (let i = 0; i < 100; i++) {
            expect(decodeNodeCallResponse(await outbound.send(OmniOpcode.NODE_CALL, payload)).status).toBe(200)
        }
        let busy = false
        for (let i = 100; i < 130; i++) {
            const response = await outbound.send(OmniOpcode.NODE_CALL, payload)
            if (decodeOmniErrorReply(response)?.code === 0xf429) {
                // The base client checks for a JSON refusal before toRpcResponse.
                // It only marks a peer HTTP-only if that decoder returns null.
                const oldDecoder = (body: Buffer) => {
                    if (body[0] !== 0x7b) return null
                    const parsed = JSON.parse(body.toString("utf8"))
                    return typeof parsed.error === "string" ? parsed : null
                }
                let markedHttpPeer = false
                const oldResponse = oldDecoder(response)
                    ? { result: 500 }
                    : (markedHttpPeer = true, { result: 502 })
                expect(oldResponse.result).toBe(500)
                expect(markedHttpPeer).toBe(false)
                busy = true
                break
            }
        }
        expect(busy).toBe(true)
        expect(inbound.getState()).not.toBe(ConnectionState.CLOSING)
        const realNow = Date.now
        Date.now = () => realNow() + 10_001
        try {
            expect(decodeNodeCallResponse(await outbound.send(OmniOpcode.NODE_CALL, payload)).status).toBe(200)
        } finally {
            Date.now = realNow
        }
        await outbound.close()
    })

    it("keeps a proved throwaway key under the same byte budget", async () => {
        PeerConnection.validatorLookup = async () => false
        const { outbound, inbound } = connected()
        const hashes = Array.from({ length: 1000 }, (_, i) => "0x" + i.toString(16).padStart(64, "0"))
        const payload = encodeNodeCallRequest({ method: "getTxsByHashes", params: [{ hashes }] })
        await outbound.proveIdentity(privateKey, publicKey, {})
        let busy = false
        for (let i = 0; i < 200; i++) {
            const response = await outbound.send(OmniOpcode.NODE_CALL, payload)
            if (decodeOmniErrorReply(response)?.code === 0xf429) { busy = true; break }
        }
        expect(inbound.isProvenValidator()).toBe(false)
        expect(busy).toBe(true)
        await outbound.close()
    })

    it("proves a signed 1 MiB NODE_CALL before its first frame", async () => {
        const { outbound, inbound, outSocket } = connected()
        const payload = encodeNodeCallRequest({
            method: "nodeCall",
            params: [{ message: "mempool", data: { blob: "x".repeat(1024 * 1024) } }],
        })
        expect(decodeNodeCallResponse(await outbound.sendAuthenticated(
            OmniOpcode.NODE_CALL, payload, privateKey, publicKey,
        )).status).toBe(200)
        expect(opcodesSent(outSocket).slice(0, 2)).toEqual([OmniOpcode.PROTO_PING, OmniOpcode.NODE_CALL])
        expect(inbound.isProvenValidator()).toBe(true)
        await outbound.close()
    })

    it("proves the identity once for concurrent large requests", async () => {
        const { outbound, outSocket } = connected()
        const payload = nodeCall(PREAUTH_MAX_PAYLOAD_SIZE + 1)

        await Promise.all([
            outbound.sendAuthenticated(OmniOpcode.NODE_CALL, payload, privateKey, publicKey),
            outbound.sendAuthenticated(OmniOpcode.NODE_CALL, payload, privateKey, publicKey),
        ])
        await outbound.sendAuthenticated(OmniOpcode.NODE_CALL, payload, privateKey, publicKey)

        expect(opcodesSent(outSocket)).toEqual([
            OmniOpcode.PROTO_PING,
            OmniOpcode.NODE_CALL,
            OmniOpcode.NODE_CALL,
            OmniOpcode.NODE_CALL,
        ])
        await outbound.close()
    })

    it("adds no round trip to a request within the pre-auth cap", async () => {
        const { outbound, outSocket } = connected()

        await outbound.sendAuthenticated(OmniOpcode.NODE_CALL, nodeCall(1024), privateKey, publicKey)

        expect(opcodesSent(outSocket)).toEqual([OmniOpcode.NODE_CALL])
        await outbound.close()
    })
})
