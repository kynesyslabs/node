/**
 * A message routed through the signalling server is kept as a transaction the
 * node signs and adds to its own mempool, addressed to the message's target
 * ID, and, while the target is offline, as an `offline_messages` row keyed by
 * it. The target ID is held to the bytes those columns index before either is
 * written.
 *
 * The server, its sockets and its routing are real. The chain, the database
 * and the signer are replaced, and the mempool by a recorder.
 */

import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test"
import { Cryptography } from "@kynesyslabs/demosdk/encryption"
import { mockLogger } from "@/utilities/testSupport/coreMocks"

mockLogger("@/utilities/logger")

const added: Array<Record<string, any>> = []
const stored: Array<Record<string, any>> = []

mock.module("@/libs/blockchain/nodeTxNonce", () => ({ withNodeTxNonce: async (build: (nonce: number) => unknown) => build(1) }))
mock.module("@/libs/blockchain/mempool", () => ({
    __esModule: true,
    default: {
        addTransaction: async (tx: Record<string, any>) => {
            added.push(tx)
            return { confirmationBlock: 101, error: "" }
        },
    },
}))
mock.module("@/libs/blockchain/chain", () => ({
    __esModule: true,
    default: { getLastBlockNumber: async () => 100 },
}))
mock.module("@/libs/blockchain/validation/txValidatorPool", () => ({
    __esModule: true,
    default: {
        getInstance: () => ({
            verify: async () => true,
            verifyUnlessBusy: async () => true,
            sign: async () => ({ signature: new Uint8Array(64) }),
        }),
    },
}))
mock.module("@/model/datasource", () => ({
    __esModule: true,
    default: {
        getInstance: async () => ({
            getDataSource: () => ({
                getRepository: () => ({
                    find: async () => [],
                    count: async () => 0,
                    create: (row: Record<string, any>) => ({ ...row }),
                    save: async (row: Record<string, any>) => {
                        stored.push(row)
                        return Object.assign(row, { id: String(stored.length) })
                    },
                    delete: async () => ({ affected: 1 }),
                }),
            }),
        }),
    },
    dataSource: {},
}))

const { SignalingServer } = await import("./signalingServer")
const { CHAIN_WRITE_BUSY, IM_CHAIN_WRITE_LIMITS } = await import("./chainWriteBudget")
const { getSharedState } = await import("@/utilities/sharedState")
const { INDEX_KEY_MAX_BYTES } = await import("@/libs/blockchain/validation/postgresStorable")

getSharedState.keypair = { publicKey: new Uint8Array(32).fill(0xab), privateKey: new Uint8Array(64) }
getSharedState.identity = { ed25519: Cryptography.new() } as never

const ACCOUNT = "0x" + "cd".repeat(32)
const LONG_ID = "x".repeat(1100)
const ENCRYPTED = { algorithm: "ml-kem-aes", serializedEncryptedData: "AA==", serializedCipherText: "AA==" }

let server: InstanceType<typeof SignalingServer>
let url: string
let sockets: WebSocket[] = []

beforeEach(() => {
    added.length = 0
    stored.length = 0
    server = new SignalingServer(0)
    url = `ws://127.0.0.1:${(server as any).server.port}`
})

afterEach(() => {
    for (const ws of sockets) ws.close()
    sockets = []
    server.disconnect()
})

/** A client socket; `next` is the next message it receives, or null after `ms`. */
async function connect(headers?: Record<string, string>) {
    const ws = new WebSocket(url, headers ? ({ headers } as never) : undefined)
    const inbox: any[] = []
    let wake: (() => void) | null = null
    ws.onmessage = event => {
        inbox.push(JSON.parse(String(event.data)))
        wake?.()
    }
    await new Promise(resolve => (ws.onopen = resolve))
    sockets.push(ws)
    return {
        send: (message: unknown) => ws.send(JSON.stringify(message)),
        next: async (ms = 1000): Promise<any> => {
            if (inbox.length === 0) {
                await new Promise<void>(resolve => {
                    const timer = setTimeout(resolve, ms)
                    wake = () => {
                        clearTimeout(timer)
                        resolve()
                    }
                })
                wake = null
            }
            return inbox.shift() ?? null
        },
    }
}

async function registered(clientId: string, headers?: Record<string, string>) {
    const client = await connect(headers)
    // A proof without a challenge must sign the advertised key bytes ([1, 2, 3]).
    const proof = { algorithm: "ed25519", serializedSignedData: "AA==", serializedPublicKey: "AA==", serializedMessage: "AQID" }
    client.send({ type: "register", payload: { clientId, publicKey: [1, 2, 3], verification: proof } })
    expect(await client.next()).toMatchObject({ type: "register", payload: { success: true } })
    return client
}

/**
 * Registration refuses an ID this long, so a peer holding one is put in place
 * directly: the message path must not rely on registration for the bound.
 */
function online(clientId: string): unknown[] {
    const received: unknown[] = []
    ;(server as any).peers.set(clientId, {
        id: clientId,
        ws: { readyState: WebSocket.OPEN, send: (frame: string) => received.push(frame) },
        publicKey: new Uint8Array([1, 2, 3]),
        signingPublicKey: new Uint8Array(32),
        deliverQueued: false,
        keyBound: false,
    })
    return received
}

const send = (targetId: unknown) => ({ type: "message", payload: { targetId, message: ENCRYPTED } })
const invalid = { type: "error", payload: { errorType: "INVALID_MESSAGE" } }

describe("SignalingServer message target", () => {
    it("refuses a target ID longer than its columns index while the target is offline", async () => {
        const sender = await registered("alice")
        sender.send(send(LONG_ID))
        const reply = await sender.next()
        expect(added.map(tx => tx.content.to.length)).toEqual([])
        expect(stored.map(row => row.recipientPublicKey.length)).toEqual([])
        expect(reply).toMatchObject(invalid)
    })

    it("refuses it while the target is online", async () => {
        const sender = await registered("alice")
        const target = online(LONG_ID)
        sender.send(send(LONG_ID))
        const reply = await sender.next()
        expect(added.map(tx => tx.content.to.length)).toEqual([])
        expect(reply).toMatchObject(invalid)
        expect(target).toEqual([])
    })

    it("cannot be registered by a key it does not name", async () => {
        const client = await connect()
        const proof = { algorithm: "ed25519", serializedSignedData: "AA==", serializedPublicKey: "AA==", serializedMessage: "AQID" }
        client.send({ type: "register", payload: { clientId: LONG_ID, publicKey: [1, 2, 3], verification: proof } })
        expect(await client.next()).toMatchObject(invalid)
    })

    it("measures it in UTF-8 bytes", async () => {
        const sender = await registered("alice")
        sender.send(send("é".repeat(INDEX_KEY_MAX_BYTES / 2 + 1)))
        expect(await sender.next()).toMatchObject(invalid)
        expect(added).toEqual([])
    })

    for (const targetId of ["bob\u0000", "bob\ud800"]) {
        it(`refuses an unstorable target ID before writing (${JSON.stringify(targetId)})`, async () => {
            const sender = await registered("alice")
            sender.send(send(targetId))
            expect(await sender.next()).toMatchObject(invalid)
            expect(added).toEqual([])
            expect(stored).toEqual([])
        })
    }

    for (const targetId of [42, ["bob"], { id: "bob" }]) {
        it(`refuses a target ID that is not a string (${JSON.stringify(targetId)})`, async () => {
            const sender = await registered("alice")
            sender.send(send(targetId))
            expect(await sender.next()).toMatchObject(invalid)
            expect(added).toEqual([])
            expect(stored).toEqual([])
        })
    }

    it("refuses a message to an offline account in the default register mode, and writes nothing", async () => {
        const sender = await registered("alice")
        sender.send(send(ACCOUNT))
        expect(await sender.next()).toMatchObject({ type: "error", payload: { errorType: "PEER_NOT_FOUND" } })
        expect(added).toEqual([])
        expect(stored).toEqual([])
    })

    it("queues a message to an offline account in strict register mode as before", async () => {
        const sender = await registered("alice")
        ;(server as any).registerMode = "strict"
        sender.send(send(ACCOUNT))
        expect(await sender.next()).toMatchObject({ type: "message_queued", payload: { targetId: ACCOUNT, status: "offline" } })
        expect(added.map(tx => tx.content.to)).toEqual([ACCOUNT])
        expect(stored.map(row => row.recipientPublicKey)).toEqual([ACCOUNT])
    })

    it("forwards a message to an online account as before", async () => {
        const sender = await registered("alice")
        const target = await registered(ACCOUNT)
        sender.send(send(ACCOUNT))
        expect(await target.next()).toMatchObject({ type: "message", payload: { fromId: "alice", message: ENCRYPTED } })
        expect(added.map(tx => tx.content.to)).toEqual([ACCOUNT])
    })

    it("lets a target ID of exactly the bytes its columns index past the bound", async () => {
        const sender = await registered("alice")
        const targetId = "x".repeat(INDEX_KEY_MAX_BYTES)
        const target = online(targetId)
        sender.send(send(targetId))
        await sender.next(300)
        expect(target).toHaveLength(1)
        expect(added.map(tx => tx.content.to)).toEqual([targetId])
    })
})

describe("SignalingServer chain write budget", () => {
    const busy = { type: "error", payload: { errorType: "INTERNAL_ERROR", details: CHAIN_WRITE_BUSY } }
    async function drain(client: { next: (ms?: number) => Promise<any> }) {
        const frames: any[] = []
        for (let f = await client.next(300); f !== null; f = await client.next(300)) frames.push(f)
        return frames
    }

    it("writes at most a sender's burst of online messages at once, and refuses the rest unwritten", async () => {
        const sender = await registered("alice")
        const target = await registered(ACCOUNT)
        for (let i = 0; i < IM_CHAIN_WRITE_LIMITS.perSenderBurst + 5; i++) sender.send(send(ACCOUNT))
        const refusals = await drain(sender)
        const delivered = await drain(target)
        expect(added).toHaveLength(IM_CHAIN_WRITE_LIMITS.perSenderBurst)
        expect(delivered).toHaveLength(IM_CHAIN_WRITE_LIMITS.perSenderBurst)
        expect(refusals).toHaveLength(5)
        for (const r of refusals) expect(r).toMatchObject(busy)
    })

    it("holds the offline path to the same budget, and keeps no row for a refused message", async () => {
        const sender = await registered("alice")
        ;(server as any).registerMode = "strict"
        for (let i = 0; i < IM_CHAIN_WRITE_LIMITS.perSenderBurst + 5; i++) sender.send(send(ACCOUNT))
        const frames = await drain(sender)
        expect(frames.filter(f => f.type === "message_queued")).toHaveLength(IM_CHAIN_WRITE_LIMITS.perSenderBurst)
        expect(frames.filter(f => f.type === "error")).toHaveLength(5)
        expect(added).toHaveLength(IM_CHAIN_WRITE_LIMITS.perSenderBurst)
        expect(stored).toHaveLength(IM_CHAIN_WRITE_LIMITS.perSenderBurst)
    })

    it("tells clients behind a trusted proxy apart by their forwarded address", async () => {
        const { RateLimiter } = await import("@/libs/network/middleware/rateLimiter")
        const limiter = new RateLimiter({ ...getSharedState.rateLimitConfig, trustedProxies: ["127.0.0.1/32"], xffMode: "strict" })
        server.disconnect()
        server = new SignalingServer(0, (req, s) => limiter.getClientIP(req, s))
        url = `ws://127.0.0.1:${(server as any).server.port}`
        const target = await registered(ACCOUNT)
        const behind = (ip: string) => ({ "X-Forwarded-For": ip })
        // Two keys on one forwarded address fill that address; a third key on
        // another address still has its own burst
        const senders = [
            await registered("a1", behind("203.0.113.1")),
            await registered("a2", behind("203.0.113.1")),
            await registered("b1", behind("203.0.113.2")),
        ]
        for (const s of senders) for (let i = 0; i < IM_CHAIN_WRITE_LIMITS.perSenderBurst; i++) s.send(send(ACCOUNT))
        await drain(target)
        for (const s of senders) await drain(s)
        expect(added).toHaveLength(IM_CHAIN_WRITE_LIMITS.perAddressBurst + IM_CHAIN_WRITE_LIMITS.perSenderBurst)
        limiter.destroy()
    })

    it("counts fresh sender IDs on one address against that address", async () => {
        const target = await registered(ACCOUNT)
        const senders = await Promise.all(["s1", "s2", "s3"].map(id => registered(id)))
        for (const s of senders) for (let i = 0; i < IM_CHAIN_WRITE_LIMITS.perSenderBurst; i++) s.send(send(ACCOUNT))
        await drain(target)
        for (const s of senders) await drain(s)
        expect(added).toHaveLength(IM_CHAIN_WRITE_LIMITS.perAddressBurst)
    })
})

describe("SignalingServer public key request", () => {
    it("refuses a target ID longer than its columns index", async () => {
        const client = await registered("alice")
        online(LONG_ID)
        client.send({ type: "request_public_key", payload: { targetId: LONG_ID } })
        expect(await client.next()).toMatchObject(invalid)
    })

    it("answers for an account as before", async () => {
        const client = await registered("alice")
        await registered(ACCOUNT)
        client.send({ type: "request_public_key", payload: { targetId: ACCOUNT } })
        // Registered under an ID its signing key does not prove: marked so
        expect(await client.next()).toMatchObject({
            type: "public_key_response",
            payload: { peerId: ACCOUNT, publicKey: [1, 2, 3], keyBound: false },
        })
    })
})

describe("SignalingServer error frames", () => {
    const keyRequest = (targetId: unknown, requestId?: unknown) => ({
        type: "request_public_key",
        ...(requestId === undefined ? {} : { requestId }),
        payload: { targetId },
    })

    it("name the request they refuse", async () => {
        const client = await registered("alice")
        client.send(keyRequest("nobody", "r7"))
        const error = await client.next()
        expect(error).toMatchObject({ type: "error", requestId: "r7" })
    })

    it("name no request when the frame named none", async () => {
        const client = await registered("alice")
        client.send(keyRequest("nobody"))
        const error = await client.next()
        expect(error.type).toBe("error")
        expect(error).not.toHaveProperty("requestId")
    })

    it.each([5, "", "x".repeat(65), { id: "r1" }])("do not echo a request id that is not a short string (%p)", async requestId => {
        const client = await registered("alice")
        client.send(keyRequest("nobody", requestId))
        const error = await client.next()
        expect(error.type).toBe("error")
        expect(error).not.toHaveProperty("requestId")
    })

    it("keep each request's id when requests are handled at the same time", async () => {
        const client = await registered("alice")
        client.send(keyRequest("nobody", "r1"))
        client.send(keyRequest(LONG_ID, "r2"))
        client.send({ type: "message", requestId: "r3", payload: { targetId: "nobody", message: ENCRYPTED } })
        const errors = [await client.next(), await client.next(), await client.next()]
        const byId = Object.fromEntries(errors.map(error => [error.requestId, error.payload.errorType]))
        expect(byId).toEqual({
            r1: "PEER_NOT_FOUND",
            r2: "INVALID_MESSAGE",
            r3: expect.any(String),
        })
    })

    it("keep each request's id across the awaits before the refusal", async () => {
        const sender = await registered("alice")
        ;(server as any).registerMode = "strict"
        const held = new Map<string, (error: Error) => void>()
        ;(server as any).storeOfflineMessage = (_from: string, to: string) =>
            new Promise((_resolve, reject) => held.set(to, reject))
        const first = "0x" + "a".repeat(64)
        const second = "0x" + "b".repeat(64)
        sender.send({ ...send(first), requestId: "r1" })
        sender.send({ ...send(second), requestId: "r2" })
        while (held.size < 2) await new Promise(resolve => setTimeout(resolve, 5))
        held.get(second)!(new Error("store down"))
        const secondError = await sender.next()
        held.get(first)!(new Error("store down"))
        const firstError = await sender.next()
        expect([secondError.requestId, firstError.requestId]).toEqual(["r2", "r1"])
        expect(secondError.payload.errorType).toBe("INTERNAL_ERROR")
        expect(firstError.payload.errorType).toBe("INTERNAL_ERROR")
    })

    it("name no request on a frame that is not JSON", async () => {
        const raw = new WebSocket(url)
        await new Promise(resolve => (raw.onopen = resolve))
        sockets.push(raw)
        const reply = new Promise<any>(resolve => (raw.onmessage = event => resolve(JSON.parse(String(event.data)))))
        raw.send("{not json")
        const error = await reply
        expect(error.type).toBe("error")
        expect(error).not.toHaveProperty("requestId")
    })
})

