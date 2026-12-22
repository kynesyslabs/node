import { afterAll, beforeEach, describe, expect, it } from "bun:test"
import { createHash, generateKeyPairSync, sign } from "node:crypto"

import { getSharedState } from "src/utilities/sharedState"
import { httpAuthMessage } from "../peerHttpAuth"
import {
    GATE_HEADERS,
    gateEnabled,
    gatewayIdentity,
    getGatewayContext,
    isDirectLoopback,
    targetHash,
    verifyGatewayRequest,
} from "./gatewayAuth"
import { GATEWAY_KEYS } from "./gatewayKeys"

const TEST_CHAIN = 990_001
const OFF_CHAIN = 990_002
const GENESIS = "ab".repeat(32)
const NODE_KEY = "cd".repeat(32)
const OTHER_NODE_KEY = "ef".repeat(32)

function keypair() {
    const { privateKey, publicKey } = generateKeyPairSync("ed25519")
    const pub = (publicKey.export({ format: "der", type: "spki" }) as Buffer).subarray(12).toString("hex")
    return { privateKey, pub }
}

const gateway = keypair()
const stranger = keypair()
const keys = GATEWAY_KEYS as Record<number, readonly string[]>
keys[TEST_CHAIN] = [gateway.pub]

const saved = {
    chainId: getSharedState.chainId,
    genesis: getSharedState.genesisBlockHash,
}
let nodeKey = NODE_KEY
// publicKeyHex is a getter on the class; an own property shadows it for these tests.
Object.defineProperty(getSharedState, "publicKeyHex", { configurable: true, get: () => nodeKey })

interface SignOptions {
    signer?: ReturnType<typeof keypair>
    id?: string
    client?: string
    signedClient?: string
    timestamp?: number
    audience?: string
    bodyHash?: string
}

function sha256(data: string): string {
    return createHash("sha256").update(data).digest("hex")
}

function gatewayRequest(url: string, init: { method?: string; body?: string }, opts: SignOptions = {}) {
    const method = init.method ?? "POST"
    const signer = opts.signer ?? gateway
    const timestamp = String(opts.timestamp ?? Date.now())
    const client = opts.client ?? "203.0.113.7"
    const bodyHash =
        opts.bodyHash ?? (method === "POST" ? sha256(init.body ?? "") : targetHash(method, new URL(url)))
    const message = httpAuthMessage(
        GENESIS,
        gatewayIdentity(opts.id ?? signer.pub, opts.signedClient ?? client),
        timestamp,
        bodyHash,
        opts.audience ?? NODE_KEY,
    )
    return new Request(url, {
        method,
        body: init.body,
        headers: {
            [GATE_HEADERS.id]: opts.id ?? signer.pub,
            [GATE_HEADERS.signature]: sign(null, Buffer.from(message), signer.privateKey).toString("hex"),
            [GATE_HEADERS.timestamp]: timestamp,
            [GATE_HEADERS.bodyHash]: bodyHash,
            [GATE_HEADERS.client]: client,
        },
    })
}

function verify(req: Request) {
    return verifyGatewayRequest(req, new URL(req.url))
}

describe("gateway signature", () => {
    beforeEach(() => {
        getSharedState.chainId = TEST_CHAIN
        getSharedState.genesisBlockHash = GENESIS
        nodeKey = NODE_KEY
    })

    afterAll(() => {
        getSharedState.chainId = saved.chainId
        getSharedState.genesisBlockHash = saved.genesis
        delete (getSharedState as { publicKeyHex?: string }).publicKeyHex
        delete keys[TEST_CHAIN]
    })

    it("is on only for a network that lists gateway keys", () => {
        expect(gateEnabled()).toBe(true)
        getSharedState.chainId = OFF_CHAIN
        expect(gateEnabled()).toBe(false)
        getSharedState.chainId = null
        expect(gateEnabled()).toBe(false)
    })

    it("leaves a request without gateway headers, or on a network without the gate, to the direct path", () => {
        expect(verify(new Request("http://node/", { method: "POST", body: "{}" }))).toBeNull()
        getSharedState.chainId = OFF_CHAIN
        expect(verify(gatewayRequest("http://node/", { body: "{}" }))).toBeNull()
    })

    it("accepts a POST signed by a listed gateway and keeps the client it signed for", () => {
        const req = gatewayRequest("http://node/", { body: "{\"method\":\"execute\"}" })
        expect(verify(req)).toEqual({
            ok: true,
            context: { gateway: gateway.pub, clientIP: "203.0.113.7", bodyHash: sha256("{\"method\":\"execute\"}") },
        })
        expect(getGatewayContext(req)?.clientIP).toBe("203.0.113.7")
    })

    it("refuses a key that is not listed", () => {
        expect(verify(gatewayRequest("http://node/", { body: "{}" }, { signer: stranger }))).toEqual({
            ok: false,
            error: "Unknown gateway",
        })
    })

    it("refuses a listed key with another key's signature", () => {
        const verdict = verify(gatewayRequest("http://node/", { body: "{}" }, { signer: stranger, id: gateway.pub }))
        expect(verdict).toEqual({ ok: false, error: "Invalid gateway signature" })
    })

    it("refuses a timestamp outside five minutes", () => {
        const old = verify(gatewayRequest("http://node/", { body: "{}" }, { timestamp: Date.now() - 301_000 }))
        expect(old).toEqual({ ok: false, error: "Gateway Auth timestamp outside acceptable window" })
    })

    it("refuses a signature naming another node", () => {
        const verdict = verify(gatewayRequest("http://node/", { body: "{}" }, { audience: OTHER_NODE_KEY }))
        expect(verdict).toEqual({ ok: false, error: "Invalid gateway signature" })
    })

    it("refuses a client address other than the one signed", () => {
        const verdict = verify(
            gatewayRequest("http://node/", { body: "{}" }, { client: "198.51.100.1", signedClient: "203.0.113.7" }),
        )
        expect(verdict).toEqual({ ok: false, error: "Invalid gateway signature" })
    })

    it("refuses a loopback or malformed client address", () => {
        expect(verify(gatewayRequest("http://node/", { body: "{}" }, { client: "127.0.0.1" }))).toEqual({
            ok: false,
            error: "Gateway client address is loopback",
        })
        expect(verify(gatewayRequest("http://node/", { body: "{}" }, { client: "a, b" }))).toEqual({
            ok: false,
            error: "Malformed gateway client address",
        })
    })

    it("refuses the same signed request twice", () => {
        const first = gatewayRequest("http://node/", { body: "{\"n\":1}" })
        const copy = new Request(first.url, { method: "POST", body: "{\"n\":1}", headers: first.headers })
        expect(verify(first)?.ok).toBe(true)
        expect(verify(copy)).toEqual({ ok: false, error: "Replayed gateway request" })
    })

    it("binds a GET to its route and query", () => {
        expect(verify(gatewayRequest("http://node/info?x=1", { method: "GET" }))?.ok).toBe(true)
        const signed = gatewayRequest("http://node/info", { method: "GET" })
        const moved = new Request("http://node/storage-program/abc", { headers: signed.headers })
        expect(verify(moved)).toEqual({ ok: false, error: "Gateway signature is for another route" })
    })

    it("refuses before the node knows its genesis and key", () => {
        getSharedState.genesisBlockHash = ""
        expect(verify(gatewayRequest("http://node/", { body: "{}" }))).toEqual({
            ok: false,
            error: "Node identity not known yet",
        })
    })
})

describe("direct loopback", () => {
    it("is a loopback socket with no proxy header", () => {
        const plain = new Request("http://node/")
        expect(isDirectLoopback(plain, "127.0.0.1")).toBe(true)
        expect(isDirectLoopback(plain, "::1")).toBe(true)
        expect(isDirectLoopback(plain, "::ffff:127.0.0.1")).toBe(true)
        expect(isDirectLoopback(plain, "10.0.0.5")).toBe(false)
        expect(isDirectLoopback(plain, undefined)).toBe(false)
    })

    it("is not a request a reverse proxy on this host forwarded", () => {
        for (const name of ["x-forwarded-for", "x-real-ip", "forwarded", "cf-connecting-ip"]) {
            const proxied = new Request("http://node/", { headers: { [name]: "203.0.113.7" } })
            expect(isDirectLoopback(proxied, "127.0.0.1")).toBe(false)
        }
    })
})
