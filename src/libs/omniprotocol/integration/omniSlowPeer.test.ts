/**
 * A slow peer must not push its other calls back onto HTTP. A request that
 * times out leaves the shared connection open for the requests beside it,
 * and an Omni port that does not answer is retried less and less often.
 */

import { afterEach, describe, expect, it, jest, setSystemTime } from "bun:test"
import { mockCore } from "src/utilities/testSupport/coreMocks"

const sharedState: Record<string, any> = {
    publicKeyHex: "0xself",
    omniConfig: { port: 0, rateLimit: { enabled: false } },
}
mockCore(sharedState)

// What the next sendAuthenticated on a stub connection does
const script: ("timeout" | "slow-ok" | "refused" | "silent-close" | { error: string; code?: number })[] = []
const connectOptions: any[] = []
const sendOptions: any[] = []
let created = 0
let connectGate: Promise<void> = Promise.resolve()

jest.mock("../transport/PeerConnection", () => {
    const { EventEmitter } = require("events")
    const errors = require("../types/errors")
    const { encodeNodeCallResponse } = require("../serialization/control")
    class PeerConnection extends EventEmitter {
        origin = "outbound"
        state = 1 // CONNECTING
        pending = new Set<(e: Error) => void>()
        constructor(
            public peerIdentity: string,
            public connectionString: string,
        ) {
            super()
            created++
        }
        getState() {
            return this.state
        }
        getInfo() {
            return {
                peerIdentity: this.peerIdentity,
                lastActivity: 0,
                inFlightCount: this.pending.size,
            }
        }
        async connect(options: unknown) {
            connectOptions.push(options)
            await connectGate
            this.state = 11 // READY
        }
        sendAuthenticated(...args: any[]) {
            sendOptions.push(args[4])
            const step = script.shift()
            return new Promise((resolve, reject) => {
                this.pending.add(reject)
                const delay = step === "timeout" ? 10 : 50
                setTimeout(() => {
                    if (!this.pending.delete(reject)) return
                    if (step === "timeout") {
                        reject(new errors.RequestTimeoutError("Request timeout after 10ms"))
                    } else if (step === "refused") {
                        reject(new errors.ConnectionLostError("Connection closed", true))
                    } else if (step === "silent-close") {
                        reject(new errors.ConnectionLostError("Connection closed"))
                    } else if (typeof step === "object") {
                        // The JSON body a peer writes when dispatch throws
                        resolve(Buffer.from(JSON.stringify(step)))
                    } else {
                        resolve(
                            encodeNodeCallResponse({
                                status: 200,
                                value: "ok",
                                requireReply: false,
                                extra: null,
                            }),
                        )
                    }
                }, delay)
            })
        }
        async close() {
            this.state = 13
            for (const reject of this.pending) {
                reject(new (errors.ConnectionLostError ?? Error)("Connection closing"))
            }
            this.pending.clear()
        }
    }
    return { PeerConnection }
})

const { PeerOmniAdapter } = await import("./peerAdapter")
const { ConnectionPool } = await import("../transport/ConnectionPool")
const { DEFAULT_OMNIPROTOCOL_CONFIG } = await import("../types/config")
const { PoolCapacityError, RequestTimeoutError } = await import("../types/errors")

const PEER = "0x" + "ab".repeat(32)
const URL_A = "http://10.0.0.9:53550"
const T0 = new Date("2026-01-01T00:00:00.000Z")

afterEach(() => {
    setSystemTime()
    script.length = 0
    connectOptions.length = 0
    sendOptions.length = 0
    created = 0
    connectGate = Promise.resolve()
})

function adapterWithPool(pool: InstanceType<typeof ConnectionPool>) {
    const adapter = new PeerOmniAdapter()
    adapter.migrationMode = "OMNI_PREFERRED"
    ;(adapter as any).getPrivateKey = () => Buffer.alloc(64)
    ;(adapter as any).getPublicKey = () => Buffer.alloc(32)
    ;(adapter as any).connectionPool = pool
    adapter.recordOmniEndpoint(PEER, URL_A, 63551)
    return adapter
}

function fakePeer() {
    return {
        identity: PEER,
        isLocalNode: false,
        connection: { string: URL_A },
        httpCall: jest.fn(async () => ({
            result: 200,
            response: "http",
            require_reply: false,
            extra: null,
        })),
    } as any
}

describe("one call timing out on a shared connection", () => {
    it("leaves the call beside it to finish over Omni", async () => {
        const pool = new ConnectionPool()
        const adapter = adapterWithPool(pool)
        const peer = fakePeer()
        script.push("slow-ok")
        await adapter.adaptCall(peer, { method: "ping", params: [] })
        script.push("timeout", "slow-ok")

        const [slow, sibling] = await Promise.all([
            adapter.adaptCall(peer, { method: "mempool", params: [] }),
            adapter.adaptCall(peer, { method: "consensus_routine", params: [] }),
        ])

        expect(slow.result).toBe(504)
        expect(sibling.result).toBe(200)
        expect(sibling.response).toBe("ok")
        expect(peer.httpCall).not.toHaveBeenCalled()
        expect(adapter.shouldUseOmni(PEER, URL_A)).toBe(true)
        expect(created).toBe(1)
        await pool.shutdown?.()
    })
})

describe("a lost connection", () => {
    it("is not resent over HTTP and does not start a cooldown", async () => {
        const pool = new ConnectionPool()
        const adapter = adapterWithPool(pool)
        const peer = fakePeer()
        script.push("slow-ok")

        const call = adapter.adaptCall(peer, { method: "consensus_routine", params: [] })
        await new Promise(resolve => setTimeout(resolve, 5))
        for (const connection of pool.getConnections(PEER)) {
            await (connection as any).close()
        }
        const response = await call

        expect(response.result).toBe(503)
        expect(peer.httpCall).not.toHaveBeenCalled()
        expect(adapter.shouldUseOmni(PEER, URL_A)).toBe(true)
        await pool.shutdown?.()
    })
})

describe("a connection the peer refused at its cap", () => {
    it("is resent over HTTP: the peer said it never read the request", async () => {
        const pool = new ConnectionPool()
        const adapter = adapterWithPool(pool)
        const peer = fakePeer()
        script.push("refused")

        const response = await adapter.adaptCall(peer, { method: "consensus_routine", params: [] })

        expect(response.response).toBe("http")
        expect(peer.httpCall).toHaveBeenCalledTimes(1)
        await pool.shutdown?.()
    })
})

describe("a connection that closed before any reply, without a refusal", () => {
    it("is not resent: the peer may have run the request before it went away", async () => {
        const pool = new ConnectionPool()
        const adapter = adapterWithPool(pool)
        const peer = fakePeer()
        script.push("silent-close")

        const response = await adapter.adaptCall(peer, { method: "consensus_routine", params: [] })

        expect(response.result).toBe(503)
        expect(peer.httpCall).not.toHaveBeenCalled()
        await pool.shutdown?.()
    })
})

describe("a pool with no room for a new connection", () => {
    it("sends the call over HTTP without taking the peer off Omni", async () => {
        const pool = new ConnectionPool()
        const adapter = adapterWithPool(pool)
        const peer = fakePeer()
        ;(pool as any).acquire = async () => {
            throw new PoolCapacityError("Pool at capacity: 100/100 connections")
        }

        const response = await adapter.adaptCall(peer, { method: "consensus_routine", params: [] })

        expect(response.response).toBe("http")
        expect(adapter.shouldUseOmni(PEER, URL_A)).toBe(true)
        await pool.shutdown?.()
    })
})

describe("an error reply", () => {
    const call = async (reply: object) => {
        const pool = new ConnectionPool()
        const adapter = adapterWithPool(pool)
        const peer = fakePeer()
        script.push(reply as { error: string; code?: number })
        const response = await adapter.adaptCall(peer, { method: "consensus_routine", params: [] })
        await pool.shutdown?.()
        return { response, peer }
    }

    it("is resent over HTTP when the peer refused it at authentication, as a full replay cache does", async () => {
        const { response, peer } = await call({
            error: "Authentication failed for opcode NODE_CALL: Replay cache full: no slot for a new sender until one expires",
            code: 0xf401,
        })
        expect(response.response).toBe("http")
        expect(peer.httpCall).toHaveBeenCalledTimes(1)
    })

    it("is resent over HTTP when a peer without the code names an authentication refusal", async () => {
        const { response, peer } = await call({
            error: "Authentication failed for opcode NODE_CALL: Replay cache full: no slot for a new sender until one expires",
        })
        expect(response.response).toBe("http")
        expect(peer.httpCall).toHaveBeenCalledTimes(1)
    })

    it("is a failed answer, never a status read from its first bytes, when the handler ran", async () => {
        const { response, peer } = await call({ error: "handler blew up", code: 0xf000 })
        expect(response.result).toBe(500)
        expect(response.response).toBe("handler blew up")
        expect(peer.httpCall).not.toHaveBeenCalled()
    })
})

describe("connect", () => {
    it("never takes longer than the call it serves", async () => {
        const pool = new ConnectionPool({ connectTimeout: 5000 })
        const adapter = adapterWithPool(pool)
        script.push("slow-ok")
        await adapter.adaptCall(fakePeer(), { method: "ping", params: [] }, true, 3000)
        expect(connectOptions[0].timeout).toBe(3000)
        await pool.shutdown?.()
    })

    it("is shared by a burst of first calls to one peer", async () => {
        const pool = new ConnectionPool({ maxConnectionsPerPeer: 2 })
        let open!: () => void
        connectGate = new Promise<void>(resolve => {
            open = resolve
        })
        const acquiring = [1, 2, 3].map(() =>
            pool.acquire(PEER, "tcp://10.0.0.9:63551"),
        )
        open()
        const connections = await Promise.all(acquiring)

        expect(created).toBe(1)
        expect(new Set(connections).size).toBe(1)
        await pool.shutdown?.()
    })
})

describe("a shared connect", () => {
    it("is waited for by each caller only within its own timeout", async () => {
        const pool = new ConnectionPool()
        let open!: () => void
        connectGate = new Promise<void>(resolve => {
            open = resolve
        })
        const address = "tcp://10.0.0.9:63551"
        const starter = pool.acquire(PEER, address, { timeout: 1000 })
        const joiner = pool.acquire(PEER, address, { timeout: 20 })

        const late = new Promise(resolve => setTimeout(resolve, 200, "late"))
        const outcome = await Promise.race([joiner.catch(e => e), late])
        expect(outcome).toBeInstanceOf(RequestTimeoutError)

        // The connect carries on for the call that started it
        open()
        expect(await starter).not.toBeNull()
        expect(created).toBe(1)
        await pool.shutdown?.()
    })
})

describe("a request's timeout", () => {
    const address = "tcp://10.0.0.9:63551"
    const key = Buffer.alloc(32)

    function connectAfter(ms: number) {
        connectGate = new Promise<void>(resolve => setTimeout(resolve, ms))
    }

    it("leaves the answer only what the connect did not use", async () => {
        const pool = new ConnectionPool()
        connectAfter(60)
        script.push("slow-ok")
        await pool.sendAuthenticated(PEER, address, 1, key, key, key, {
            timeout: 300,
        })
        expect(sendOptions[0].timeout).toBeLessThanOrEqual(250)
        await pool.shutdown?.()
    })

    it("is not sent once the connect used all of it, and the connection stays", async () => {
        const pool = new ConnectionPool()
        connectAfter(60)
        const outcome = await pool
            .sendAuthenticated(PEER, address, 1, key, key, key, { timeout: 20 })
            .catch(e => e)
        expect(outcome).toBeInstanceOf(RequestTimeoutError)
        expect(sendOptions).toHaveLength(0)
        expect(pool.getConnections(PEER)).toHaveLength(1)
        await pool.shutdown?.()
    })
})

describe("an Omni port that keeps failing", () => {
    function adapterWithCooldown(cooldown: number) {
        const adapter = new PeerOmniAdapter({
            config: {
                ...DEFAULT_OMNIPROTOCOL_CONFIG,
                migration: {
                    ...DEFAULT_OMNIPROTOCOL_CONFIG.migration,
                    mode: "OMNI_PREFERRED",
                    httpFallbackCooldown: cooldown,
                },
            },
        })
        adapter.recordOmniEndpoint(PEER, URL_A, 63551)
        return adapter
    }

    function httpOnlyFor(adapter: InstanceType<typeof PeerOmniAdapter>) {
        const until = (adapter as any).httpOnlyUntil.get(PEER)
        return until - Date.now()
    }

    it("is retried after a cooldown that doubles up to ten minutes", () => {
        setSystemTime(T0)
        const adapter = adapterWithCooldown(60_000)
        const cooldowns: number[] = []
        for (let i = 0; i < 6; i++) {
            adapter.markHttpPeer(PEER)
            cooldowns.push(httpOnlyFor(adapter))
        }
        expect(cooldowns).toEqual([
            60_000, 120_000, 240_000, 480_000, 600_000, 600_000,
        ])
    })

    it("starts over once the peer answers over Omni", () => {
        setSystemTime(T0)
        const adapter = adapterWithCooldown(60_000)
        adapter.markHttpPeer(PEER)
        adapter.markHttpPeer(PEER)
        adapter.noteOmniAnswer(PEER)
        adapter.markHttpPeer(PEER)
        expect(httpOnlyFor(adapter)).toBe(60_000)
    })

    it("is not cut short by the same advert in a repeated hello", () => {
        setSystemTime(T0)
        const adapter = adapterWithCooldown(60_000)
        adapter.markHttpPeer(PEER)
        adapter.recordOmniEndpoint(PEER, URL_A, 63551)
        expect(adapter.shouldUseOmni(PEER, URL_A)).toBe(false)

        // A new port is worth trying at once
        adapter.recordOmniEndpoint(PEER, URL_A, 63552)
        expect(adapter.shouldUseOmni(PEER, URL_A)).toBe(true)
    })
})
