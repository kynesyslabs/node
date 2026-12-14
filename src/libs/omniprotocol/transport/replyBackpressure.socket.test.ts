/**
 * Reply backpressure on real Bun TCP sockets: Bun reports queued bytes and
 * fires "drain" only after a refused write, which the fake socket in
 * connectionGuards.test.ts imitates. This file checks the real thing.
 */
import { afterEach, describe, expect, it } from "bun:test"
import net from "node:net"

import "./__fixtures__/omniTestMocks"

const { PeerConnection } = await import("./PeerConnection")
const { ConnectionState } = await import("./types")
const { omniUnsentBudget } = await import("./bufferBudget")
const {
    OMNI_MAX_READ_HOLD_MS,
    OMNI_MAX_SERVING_PER_CONNECTION,
    OMNI_MAX_SERVING_PER_VALIDATOR_CONNECTION,
    OMNI_UNSENT_BUDGET_PER_IP_BYTES,
    OMNI_UNSENT_VALIDATOR_CONNECTION_BYTES,
} = await import("../constants")

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
const cleanup: Array<() => void> = []

afterEach(() => {
    PeerConnection.readHoldLimitMs = OMNI_MAX_READ_HOLD_MS
    for (const fn of cleanup.splice(0)) fn()
})

/** A node-side connection whose peer reads only when told to. */
async function pair() {
    let serverSide!: net.Socket
    const accepted = new Promise<void>(resolve => {
        const server = net.createServer(sock => {
            serverSide = sock
            sock.on("error", () => {})
            resolve()
        })
        server.listen(0, "127.0.0.1")
        cleanup.push(() => server.close())
        server.on("listening", () => {
            const port = (server.address() as net.AddressInfo).port
            const peer = net.connect(port, "127.0.0.1")
            peer.on("error", () => {})
            peer.pause()
            cleanup.push(() => peer.destroy())
            ;(pairState as any).peer = peer
        })
    })
    const pairState: { peer?: net.Socket } = {}
    await accepted
    const conn: any = new PeerConnection("pending:test", "", serverSide as any)
    conn._state = ConnectionState.READY
    // The pool listens for these in the node; a reset peer must not throw here.
    conn.on("error", () => {})
    cleanup.push(() => {
        conn.close().catch(() => {})
    })
    return { conn, socket: serverSide, peer: pairState.peer! }
}

describe("replies to a peer that does not read, on a real socket", () => {
    it("hold its reads, then close it once the hold limit passes", async () => {
        PeerConnection.readHoldLimitMs = 300
        const { conn, socket } = await pair()
        const reply = Buffer.alloc(1024 * 1024)

        for (let i = 0; i < 12 && !conn.readHoldTimer; i++) {
            void conn.sendResponse(i + 1, reply)
        }
        expect(conn.readHoldTimer).not.toBeNull()
        expect(socket.isPaused()).toBe(true)

        await sleep(450)
        expect(conn.getState()).toBeLessThanOrEqual(ConnectionState.CLOSING)
        await sleep(50)
        expect(omniUnsentBudget.heldBy("127.0.0.1")).toBe(0)
    })

    it("read again once the peer reads its replies", async () => {
        const { conn, socket, peer } = await pair()
        const reply = Buffer.alloc(1024 * 1024)

        for (let i = 0; i < 12 && !conn.readHoldTimer; i++) {
            void conn.sendResponse(i + 1, reply)
        }
        expect(socket.isPaused()).toBe(true)

        peer.on("data", () => {})
        peer.resume()
        for (let i = 0; i < 100 && conn.readHoldTimer; i++) await sleep(20)

        expect(conn.readHoldTimer).toBeNull()
        expect(socket.isPaused()).toBe(false)
        expect(conn.getState()).toBe(ConnectionState.READY)
    })
})

describe("a peer that never reads, with every serving slot answering at the reply cap", () => {
    it("is closed once its unsent replies pass the per-address budget, not left holding them", async () => {
        const { conn, socket } = await pair()
        // getTxsByHashes caps a reply at 12 MiB; a full serving window of
        // them is 384 MiB queued on one connection.
        const reply = Buffer.alloc(12 * 1024 * 1024)
        let peak = 0
        for (let i = 0; i < OMNI_MAX_SERVING_PER_CONNECTION; i++) {
            if (conn.getState() <= ConnectionState.CLOSING) break
            void conn.sendResponse(i + 1, reply)
            peak = Math.max(peak, socket.writableLength ?? 0)
        }

        expect(conn.getState()).toBeLessThanOrEqual(ConnectionState.CLOSING)
        // The write that crossed the budget is the last one queued
        expect(peak).toBeLessThanOrEqual(OMNI_UNSENT_BUDGET_PER_IP_BYTES + reply.length + 64)
        await sleep(50)
        expect(omniUnsentBudget.heldBy("127.0.0.1")).toBe(0)
    })
})

describe("a proven validator that never reads its replies", () => {
    it("is closed past its own connection budget, not left holding gigabytes", async () => {
        const { conn, socket } = await pair()
        conn.provenValidator = true
        const reply = Buffer.alloc(12 * 1024 * 1024)
        let peak = 0
        for (let i = 0; i < OMNI_MAX_SERVING_PER_VALIDATOR_CONNECTION; i++) {
            if (conn.getState() <= ConnectionState.CLOSING) break
            void conn.sendResponse(i + 1, reply)
            peak = Math.max(peak, socket.writableLength ?? 0)
        }

        expect(conn.getState()).toBeLessThanOrEqual(ConnectionState.CLOSING)
        expect(peak).toBeLessThanOrEqual(
            OMNI_UNSENT_VALIDATOR_CONNECTION_BYTES + reply.length + 64,
        )
        await sleep(50)
        expect(omniUnsentBudget.heldBy("127.0.0.1")).toBe(0)
    })

    it("is not closed for what other peers hold of the shared budget", async () => {
        const { conn } = await pair()
        conn.provenValidator = true
        const reply = Buffer.alloc(12 * 1024 * 1024)
        // Past the per-address budget, within the validator's own
        for (let i = 0; i < 4; i++) void conn.sendResponse(i + 1, reply)

        expect(OMNI_UNSENT_BUDGET_PER_IP_BYTES).toBeLessThan(4 * reply.length)
        expect(conn.getState()).toBe(ConnectionState.READY)
    })
})
