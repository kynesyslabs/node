/**
 * Free keys could fill the Omni server's connection cap with authenticated
 * connections, and every later socket was destroyed at accept: a validator
 * that reconnected stayed locked out. At the cap the least recently active
 * inbound connection that is not a proven validator's makes room instead.
 * Our own dialing counts only the sockets we opened.
 */

import { describe, expect, it, mock, spyOn } from "bun:test"
import { EventEmitter } from "events"

const noopLog = { debug: () => {}, info: () => {}, warn: () => {}, warning: () => {}, error: () => {}, only: () => {}, custom: () => {} }
mock.module("src/utilities/logger", () => ({ __esModule: true, default: noopLog }))
mock.module("@/utilities/logger", () => ({ __esModule: true, default: noopLog }))

const { ConnectionPool } = await import("./ConnectionPool")
const { ConnectionLostError, RequestTimeoutError } = await import("../types/errors")
const { PeerConnection } = await import("./PeerConnection")
const { refuseAtCapacity } = await import("../server/socketCap")
const { MessageFramer } = await import("./MessageFramer")
const { ERROR_CODE_POOL_CAPACITY } = await import("../constants")

function refusalFrame(sequence = 0): Buffer {
    const payload = Buffer.from(JSON.stringify({ error: "full", code: ERROR_CODE_POOL_CAPACITY }))
    return MessageFramer.encodeMessage({ version: 1, opcode: 0xff, sequence, payloadLength: payload.length }, payload)
}

function capacityFrame(): Buffer {
    const server = fakeSocket()
    server.pause = () => {}
    let refusal!: Buffer
    server.end = (frame: Buffer) => { refusal = frame }
    refuseAtCapacity(server)
    return refusal
}

let port = 43000
function fakeSocket() {
    const s: any = new EventEmitter()
    s.remoteAddress = "203.0.113.9"
    s.remotePort = port++
    s.localAddress = "10.0.0.1"
    s.localPort = 53551
    s.destroyed = false
    s.writable = true
    s.write = (_buf: Buffer, cb?: (e?: Error) => void) => {
        cb?.()
        return true
    }
    s.destroy = () => {
        s.destroyed = true
        s.writable = false
        s.emit("close")
    }
    s.end = () => {}
    s.setKeepAlive = () => {}
    s.setNoDelay = () => {}
    s.setTimeout = () => {}
    return s
}
const settle = () => new Promise(r => setTimeout(r, 0))
const key = (n: number) => "0x" + n.toString(16).padStart(64, "0")

function adoptIdentity(conn: InstanceType<typeof PeerConnection>, identity: string) {
    return conn["adoptVerifiedIdentity"](identity)
}

function inbound(pool: any, identity: string, lastActivity: number, validator = false) {
    const conn = pool.handleInboundSocket(fakeSocket())
    adoptIdentity(conn, identity)
    if (validator) conn.markProvenValidator()
    ;(conn as any).lastActivity = lastActivity
    return conn
}

describe("the server's connection cap", () => {
    it("closes the least recently active non-validator connection for a newcomer, never a validator's", async () => {
        const pool: any = new ConnectionPool()
        const validator = inbound(pool, key(1), 500, true)
        const oldOutsider = inbound(pool, key(2), 1_000)
        const newOutsider = inbound(pool, key(3), 9_000)
        await settle()

        expect(pool.evictForNewcomer()).toBe(true)
        await settle()
        expect(oldOutsider.isUsable()).toBe(false)
        expect(newOutsider.isUsable()).toBe(true)
        expect(validator.isUsable()).toBe(true)
        await pool.shutdown?.()
    })

    it("leaves a pool of validators alone", async () => {
        const pool: any = new ConnectionPool()
        const a = inbound(pool, key(1), 500, true)
        await settle()
        expect(pool.evictForNewcomer()).toBe(false)
        expect(a.isUsable()).toBe(true)
        await pool.shutdown?.()
    })

    it("does not count inbound connections against our own dialing", async () => {
        const pool: any = new ConnectionPool()
        inbound(pool, key(1), 500)
        inbound(pool, key(2), 500)
        await settle()
        expect(pool.getTotalConnectionCount()).toBe(2)
        expect(pool.getOutboundConnectionCount()).toBe(0)
        await pool.shutdown?.()
    })
})

describe("a request lost with its connection", () => {
    async function lost(received: Buffer | null): Promise<InstanceType<typeof ConnectionLostError>> {
        const pool: any = new ConnectionPool()
        const socket = fakeSocket()
        const conn = pool.handleInboundSocket(socket)
        let error: any
        conn.inFlightRequests.set(1, { resolve: () => {}, reject: (e: Error) => (error = e), timer: setTimeout(() => {}, 0), sentAt: 0 })
        if (received) socket.emit("data", received)
        await new Promise(r => setTimeout(r, 0))
        socket.emit("close")
        await pool.shutdown?.()
        return error
    }

    it("does not accept a capacity refusal on an inbound socket", async () => {
        const refusal = capacityFrame()

        const socket = fakeSocket()
        socket.end = () => socket.destroy()
        const conn = new PeerConnection("pending", "", socket)
        const lookup = spyOn(PeerConnection, "validatorLookup").mockResolvedValue(false)
        try {
            await adoptIdentity(conn, key(4))
            const pending = conn.send(0x01, Buffer.from("B"), { timeout: 2000 })
            const [sequence] = conn.inFlightRequests.keys()
            socket.emit("data", refusal)
            await settle()
            expect(conn.inFlightRequests.has(sequence)).toBe(true)

            const payload = Buffer.from("answer")
            socket.emit("data", MessageFramer.encodeMessage(
                { version: 1, opcode: 0xff, sequence, payloadLength: payload.length },
                payload,
            ))
            expect(await pending).toEqual(payload)
        } finally {
            lookup.mockRestore()
            await conn.close()
        }
    })

    for (const sequence of [0, 7]) {
        it(`counts and closes before parsing unmatched reply ${sequence}`, async () => {
            const { omniAuthFailures } = await import("./authFailures")
            const socket = fakeSocket()
            socket.end = mock(() => socket.destroy())
            const checkIPRequest = mock(() => ({ allowed: true }))
            const conn = new PeerConnection("pending", "", socket, { checkIPRequest } as any)
            const note = spyOn(omniAuthFailures, "note")
            const parse = spyOn(JSON, "parse")
            try {
                socket.emit("data", refusalFrame(sequence))
                expect(parse).not.toHaveBeenCalled()
                expect(checkIPRequest).toHaveBeenCalledWith(socket.remoteAddress)
                expect(note).toHaveBeenCalledWith(socket.remoteAddress)
                expect(socket.end).toHaveBeenCalledTimes(1)
            } finally {
                parse.mockRestore()
                note.mockRestore()
                await conn.close()
            }
        })
    }

    for (const delay of [5, 200]) {
        it(`delivers B at 350ms when A replies at ${delay}ms with a 100ms timeout`, async () => {
            const net = await import("node:net")
            const server = net.createServer(socket => {
                const framer = new MessageFramer()
                socket.on("data", chunk => {
                    if (!Buffer.isBuffer(chunk)) return
                    framer.addData(chunk)
                    for (let message = framer.extractMessage(); message; message = framer.extractMessage()) {
                        const { header, payload } = message
                        const reply = MessageFramer.encodeMessage(
                            { ...header, opcode: 0xff },
                            payload as Buffer,
                        )
                        setTimeout(() => {
                            if (!socket.destroyed) socket.write(reply)
                        }, payload.toString() === "A" ? delay : 350)
                    }
                })
            })
            await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve))
            const port = (server.address() as any).port
            const conn = new PeerConnection("peer", `tcp://127.0.0.1:${port}`)
            conn.on("error", () => undefined)
            try {
                await conn.connect({ timeout: 2000 })
                const [a, b] = await Promise.all([
                    conn.send(0x01, Buffer.from("A"), { timeout: 100 }).catch(error => error),
                    conn.send(0x01, Buffer.from("B"), { timeout: 2000 }),
                ])
                if (delay === 5) expect(a.toString()).toBe("A")
                else expect(a).toBeInstanceOf(RequestTimeoutError)
                expect(b.toString()).toBe("B")
            } finally {
                await conn.close()
                server.close()
            }
        })
    }

    it("keeps B live when the server reroutes A's delayed answer after reconnect", async () => {
        const sockets = Array.from({ length: 4 }, () => fakeSocket())
        const [oldClient, oldServer, newClient, newServer] = sockets.map(socket => {
            socket.end = () => socket.destroy()
            return new PeerConnection("pending", "", socket)
        })
        const lookup = spyOn(PeerConnection, "validatorLookup").mockResolvedValue(false)
        const pool = new ConnectionPool()
        const instance = spyOn(ConnectionPool, "getInstance").mockReturnValue(pool)
        const peers = spyOn(pool, "getConnections").mockImplementation(identity =>
            identity === key(7) ? [newServer] : [newClient],
        )
        try {
            await adoptIdentity(oldClient, key(8))
            await adoptIdentity(oldServer, key(7))
            const a = oldClient.send(0x01, Buffer.from("A")).catch(error => error)
            const [sequenceA] = oldClient.inFlightRequests.keys()
            sockets[0].destroy()
            sockets[1].destroy()
            expect(await a).toBeInstanceOf(ConnectionLostError)

            await adoptIdentity(newClient, key(8))
            await adoptIdentity(newServer, key(7))
            const b = newClient.send(0x01, Buffer.from("B")).catch(error => error)
            const [sequenceB] = newClient.inFlightRequests.keys()
            const write = sockets[3].write
            sockets[3].write = mock((frame: Buffer, cb?: () => void) => {
                sockets[2].emit("data", frame)
                return write(frame, cb)
            })
            await oldServer.sendResponse(sequenceA, Buffer.from("A"))
            expect(sockets[3].write).toHaveBeenCalledTimes(1)
            expect(newClient.getInfo().inFlightCount).toBe(1)
            await newServer.sendResponse(sequenceB, Buffer.from("B"))
            expect(await b).toEqual(Buffer.from("B"))
            expect(sockets[2].destroyed).toBe(false)
        } finally {
            peers.mockRestore()
            instance.mockRestore()
            lookup.mockRestore()
            await Promise.all([oldClient, oldServer, newClient, newServer].map(c => c.close()))
            await pool.shutdown()
        }
    })

    for (const role of ["outbound", "proven validator"]) {
        for (const rerouted of [false, true]) {
            const count = rerouted ? 70 : 64
            const label = rerouted ? "X" : "B"
            const scenario = rerouted ? "rerouted" : "late"
            it(`keeps ${role} READY and delivers ${label} after ${count} ${scenario} answers`, async () => {
                const net = await import("node:net")
                const server = net.createServer()
                await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve))
                const port = (server.address() as any).port
                const accepted = new Promise<import("node:net").Socket>(resolve =>
                    server.once("connection", resolve),
                )
                const lookup = spyOn(PeerConnection, "validatorLookup").mockResolvedValue(true)
                const dropped = fakeSocket()
                const old = new PeerConnection("pending", "", dropped)
                let conn: InstanceType<typeof PeerConnection> | undefined
                let sender: import("node:net").Socket | undefined
                try {
                    if (role === "proven validator") {
                        sender = net.connect(port, "127.0.0.1")
                        conn = new PeerConnection("pending", "", await accepted)
                        await adoptIdentity(conn, key(8))
                    } else {
                        conn = new PeerConnection(key(8), `tcp://127.0.0.1:${port}`)
                        conn.on("error", () => undefined)
                        await conn.connect({ timeout: 2000 })
                        sender = await accepted
                    }
                    const owner = rerouted ? old : conn
                    if (rerouted) await adoptIdentity(old, key(8))
                    const requests = Array.from({ length: count }, () =>
                        owner.send(0x01, Buffer.from("A"), { timeout: rerouted ? 3000 : 50 })
                            .catch(error => error),
                    )
                    const sequences = [...owner.inFlightRequests.keys()]
                    if (rerouted) dropped.destroy()
                    const live = conn.send(0x01, Buffer.from(label), { timeout: 3000 }).catch(error => error)
                    const liveSequence = [...conn.inFlightRequests.keys()].at(-1)!
                    for (const result of await Promise.all(requests)) {
                        expect(result).toBeInstanceOf(rerouted ? ConnectionLostError : RequestTimeoutError)
                    }
                    const reply = (sequence: number, body: string) => MessageFramer.encodeMessage(
                        { version: 1, opcode: 0xff, sequence, payloadLength: 1 },
                        Buffer.from(body),
                    )
                    sender.write(Buffer.concat([
                        ...sequences.map(sequence => reply(sequence, "A")),
                        reply(liveSequence, label),
                    ]))
                    expect(await live).toEqual(Buffer.from(label))
                    expect(conn.isReady()).toBe(true)
                } finally {
                    lookup.mockRestore()
                    sender?.destroy()
                    await Promise.all([old.close(), conn?.close()])
                    server.close()
                }
            })
        }
    }

    it("closes on the 64th unmatched reply in a rolling minute without parsing", async () => {
        const socket = fakeSocket()
        socket.end = () => socket.destroy()
        const conn = new PeerConnection("pending", "", socket)
        const lookup = spyOn(PeerConnection, "validatorLookup").mockResolvedValue(false)
        const now = spyOn(performance, "now").mockReturnValue(100)
        const parse = spyOn(JSON, "parse")
        try {
            await adoptIdentity(conn, key(9))
            parse.mockClear()
            const frame = refusalFrame(7)
            socket.emit("data", frame)
            now.mockReturnValue(200)
            for (let i = 0; i < 62; i++) socket.emit("data", frame)
            now.mockReturnValue(60100)
            socket.emit("data", refusalFrame(0))
            expect(socket.destroyed).toBe(false)
            socket.emit("data", frame)
            expect(socket.destroyed).toBe(true)
            expect(parse).not.toHaveBeenCalled()
        } finally {
            parse.mockRestore()
            now.mockRestore()
            lookup.mockRestore()
            await conn.close()
        }
    })

    it("delivers a matching reply once and ignores a second copy", async () => {
        const socket = fakeSocket()
        socket.end = () => socket.destroy()
        const conn: any = new PeerConnection("pending", "", socket)
        const lookup = spyOn(PeerConnection, "validatorLookup").mockResolvedValue(false)
        try {
            await adoptIdentity(conn, key(5))
            const resolve = mock(() => {})
            conn.inFlightRequests.set(7, { resolve, timer: setTimeout(() => {}, 0) })
            const frame = refusalFrame(7)
            socket.emit("data", frame)
            expect(resolve).toHaveBeenCalledTimes(1)
            expect(socket.destroyed).toBe(false)
            socket.emit("data", frame)
            expect(socket.destroyed).toBe(false)
            expect(resolve).toHaveBeenCalledTimes(1)
        } finally {
            lookup.mockRestore()
            await conn.close()
        }
    })

    it("removes a request from its owner when a sibling receives the reply and ignores a duplicate", async () => {
        const { omniAuthFailures } = await import("./authFailures")
        const socketA = fakeSocket()
        const socketB = fakeSocket()
        socketA.end = () => socketA.destroy()
        socketB.end = () => socketB.destroy()
        const checkIPRequest = mock(() => ({ allowed: true }))
        const a = new PeerConnection("pending", "", socketA)
        const b = new PeerConnection("pending", "", socketB, { checkIPRequest } as any)
        const lookup = spyOn(PeerConnection, "validatorLookup").mockResolvedValue(false)
        const pool = new ConnectionPool()
        const instance = spyOn(ConnectionPool, "getInstance").mockReturnValue(pool)
        const peers = spyOn(pool, "getConnections").mockReturnValue([a, b])
        const note = spyOn(omniAuthFailures, "note")
        try {
            await adoptIdentity(a, key(6))
            await adoptIdentity(b, key(6))
            const request = a.send(0x01, Buffer.from("{}"))
            const other = b.send(0x01, Buffer.from("{}")).catch(error => error)
            const [sequence] = (a as any).inFlightRequests.keys()
            const payload = Buffer.from("ok")
            const frame = MessageFramer.encodeMessage(
                { version: 1, opcode: 0xff, sequence, payloadLength: payload.length },
                payload,
            )

            expect(b.getInfo().inFlightCount).toBe(1)
            socketB.emit("data", frame)
            expect(await request).toEqual(payload)
            expect(a.getInfo().inFlightCount).toBe(0)
            expect(b.getInfo().inFlightCount).toBe(1)
            expect(note).not.toHaveBeenCalled()

            socketB.emit("data", frame)
            expect(socketB.destroyed).toBe(false)
            expect(socketA.destroyed).toBe(false)
            expect(checkIPRequest).not.toHaveBeenCalled()
            expect(note).not.toHaveBeenCalled()
            const [otherSequence] = b.inFlightRequests.keys()
            socketB.emit("data", refusalFrame(otherSequence))
            expect(await other).toBeInstanceOf(Buffer)
        } finally {
            note.mockRestore()
            peers.mockRestore()
            instance.mockRestore()
            lookup.mockRestore()
            await a.close()
            await b.close()
            await pool.shutdown()
        }
    })

    it("stays inconclusive when the peer closed without a word", async () => {
        expect((await lost(null)).refusedAtCapacity).toBe(false)
    })

    it("stays inconclusive when the peer sent anything else", async () => {
        expect((await lost(Buffer.alloc(0))).refusedAtCapacity).toBe(false)
    })
})

describe("a server refusing a connection at its cap", () => {
    it("falls back to HTTP and stops dialing a peer that refuses at capacity", async () => {
        const net = await import("node:net")
        const { PeerOmniAdapter } = await import("../integration/peerAdapter")
        let dials = 0
        const server = net.createServer(socket => {
            dials++
            refuseAtCapacity(socket)
        })
        await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve))
        const pool = new ConnectionPool()
        const adapter = new PeerOmniAdapter()
        const peer = {
            identity: key(8),
            connection: { string: "http://127.0.0.1:53550" },
            httpCall: mock(async () => ({ result: 200, response: "via-http" })),
        }
        adapter.migrationMode = "OMNI_PREFERRED"
        ;(adapter as any).connectionPool = pool
        adapter.recordOmniEndpoint(peer.identity, peer.connection.string, (server.address() as any).port)
        try {
            for (let i = 0; i < 3; i++) {
                const result = await adapter.adaptCall(
                    peer as any, { method: "ping", params: [] }, false, 3000,
                )
                expect(result.result).toBe(200)
                expect(result.response).toBe("via-http")
            }
            expect(peer.httpCall).toHaveBeenCalledTimes(3)
            expect(dials).toBe(1)
        } finally {
            await pool.shutdown()
            server.close()
        }
    })

    it("ignores a capacity frame after an unmatched reply and delivers the Omni answer", async () => {
        const net = await import("node:net")
        const { PeerOmniAdapter } = await import("../integration/peerAdapter")
        const { encodeNodeCallResponse } = await import("../serialization/control")
        const server = net.createServer(socket => {
            const framer = new MessageFramer()
            socket.on("data", chunk => {
                if (!Buffer.isBuffer(chunk)) return
                framer.addData(chunk)
                const request = framer.extractMessage()
                if (!request) return

                socket.write(refusalFrame(0))
                socket.write(capacityFrame())
                const answer = encodeNodeCallResponse({
                    status: 200, value: "ok", requireReply: false, extra: null,
                })
                socket.write(MessageFramer.encodeMessage(
                    { ...request.header, opcode: 0xff, payloadLength: answer.length },
                    answer,
                ))
            })
        })
        await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve))
        const port = (server.address() as any).port
        const pool = new ConnectionPool()
        const adapter = new PeerOmniAdapter()
        const peer = {
            identity: key(9),
            connection: { string: "http://127.0.0.1:53550" },
            httpCall: mock(async () => ({ response: "http" })),
        }
        adapter.migrationMode = "OMNI_PREFERRED"
        ;(adapter as any).connectionPool = pool
        adapter.recordOmniEndpoint(peer.identity, peer.connection.string, port)
        try {
            const result = await adapter.adaptCall(peer as any, { method: "ping", params: [] }, false, 3000)
            expect(peer.httpCall).not.toHaveBeenCalled()
            expect(result.response).toBe("ok")
        } finally {
            await pool.shutdown()
            server.close()
        }
    })

    it("reports capacity only for the refused dial, even after a local close on redial", async () => {
        const net = await import("node:net")
        let first = true
        let readB!: () => void
        const receivedB = new Promise<void>(resolve => { readB = resolve })
        const server = net.createServer(socket => {
            if (first) {
                first = false
                refuseAtCapacity(socket)
            } else {
                socket.once("data", () => readB())
            }
        })
        await new Promise<void>(r => server.listen(0, "127.0.0.1", r))
        const port = (server.address() as any).port
        const conn = new PeerConnection("peer", `tcp://127.0.0.1:${port}`)
        conn.on("error", () => undefined)
        try {
            const closed = new Promise<void>(resolve => conn.once("close", resolve))
            await conn.connect({ timeout: 2000 })
            const error = await conn.send(0x01, Buffer.from("A"), { timeout: 3000 }).then(() => null, e => e)
            expect(error).toBeInstanceOf(ConnectionLostError)
            expect(error.refusedAtCapacity).toBe(true)
            await closed

            await conn.connect({ timeout: 2000 })
            const pending = conn.send(0x01, Buffer.from("B"), { timeout: 2000 }).catch(e => e)
            await receivedB
            await conn.close()
            const localLoss = await pending
            expect(localLoss).toBeInstanceOf(ConnectionLostError)
            expect(localLoss.refusedAtCapacity).toBe(false)
        } finally {
            await conn.close()
            server.close()
        }
    })
})
