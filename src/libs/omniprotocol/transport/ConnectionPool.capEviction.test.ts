/**
 * Free keys could fill the Omni server's connection cap with authenticated
 * connections, and every later socket was destroyed at accept: a validator
 * that reconnected stayed locked out. At the cap the least recently active
 * inbound connection that is not a proven validator's makes room instead.
 * Our own dialing counts only the sockets we opened.
 */

import { describe, expect, it, mock } from "bun:test"
import { EventEmitter } from "events"

const noopLog = { debug: () => {}, info: () => {}, warn: () => {}, warning: () => {}, error: () => {}, only: () => {}, custom: () => {} }
mock.module("src/utilities/logger", () => ({ __esModule: true, default: noopLog }))
mock.module("@/utilities/logger", () => ({ __esModule: true, default: noopLog }))

const { ConnectionPool } = await import("./ConnectionPool")
const { ConnectionLostError } = await import("../types/errors")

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

function inbound(pool: any, identity: string, lastActivity: number, validator = false) {
    const conn = pool.handleInboundSocket(fakeSocket())
    conn.adoptVerifiedIdentity(identity)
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
    async function lost(sendFirst: boolean): Promise<InstanceType<typeof ConnectionLostError>> {
        const pool: any = new ConnectionPool()
        const socket = fakeSocket()
        const conn = pool.handleInboundSocket(socket)
        let error: any
        conn.inFlightRequests.set(1, { resolve: () => {}, reject: (e: Error) => (error = e), timer: setTimeout(() => {}, 0), sentAt: 0 })
        if (sendFirst) socket.emit("data", Buffer.alloc(0))
        socket.emit("close")
        await pool.shutdown?.()
        return error
    }

    it("says nothing was received when the peer never sent a byte", async () => {
        const error = await lost(false)
        expect(error).toBeInstanceOf(ConnectionLostError)
        expect(error.nothingReceived).toBe(true)
    })

    it("says the peer may have acted once it sent anything", async () => {
        expect((await lost(true)).nothingReceived).toBe(false)
    })
})
