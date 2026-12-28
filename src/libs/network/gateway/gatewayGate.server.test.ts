/**
 * The OmniPoint gateway gate on the real HTTP server: on a network that lists
 * gateway keys, user calls are served only when a listed gateway signed them
 * (or they come from this host), while peer, sync and health routes stay
 * open; the rate limiter counts a gateway request against the client the
 * gateway signed for.
 */

import { beforeEach, describe, expect, it, mock } from "bun:test"
import forge from "node-forge"
import { mockCore } from "src/utilities/testSupport/coreMocks"

const GATED_CHAIN = 990_101
const OPEN_CHAIN = 990_102
const OUR_GENESIS = "d6".repeat(32)
const OUR_NODE = "08".repeat(32)

const gatewayPair = forge.pki.ed25519.generateKeyPair()
const GATEWAY = Buffer.from(gatewayPair.publicKey).toString("hex")

const sharedState: Record<string, any> = {
    signingAlgorithm: "ed25519",
    lastBlockNumber: 10,
    keypair: { publicKey: new Uint8Array(32).fill(8) },
    publicKeyHex: OUR_NODE,
    genesisSudoPubkey: "",
    connectionString: "http://us:53550",
    genesisBlockHash: OUR_GENESIS,
    chainId: GATED_CHAIN,
    serverPort: 0,
    rateLimitConfig: {
        enabled: true,
        defaultLimit: { maxRequests: 10_000, windowMs: 60_000 },
        blockDurationMs: 60_000,
        whitelistedIPs: [],
        whitelistedKeys: [],
        methodLimits: {},
        txPerBlock: 1_000,
    },
}

mockCore(sharedState, { asInstance: true })

mock.module("src/model/datasource", () => ({
    __esModule: true,
    dataSource: {},
    default: {
        getInstance: async () => {
            throw new Error("no database in this test")
        },
    },
}))

const dispatched: { method: string; clientIP: string }[] = []
const rpcDispatch = await import("../rpcDispatch")
mock.module("../rpcDispatch", () => ({
    ...rpcDispatch,
    processPayload: async (payload: any, _sender: string, clientIP: string) => {
        dispatched.push({ method: payload.method, clientIP })
        return { result: 200, response: "ok", require_reply: false, extra: null }
    },
}))

const { GATEWAY_KEYS } = await import("./gatewayKeys")
;(GATEWAY_KEYS as Record<number, readonly string[]>)[GATED_CHAIN] = [GATEWAY]

const bunServerModule = await import("../bunServer")
bunServerModule.BunServer.prototype.start = function () {
    return null as any
}

const { serverRpcBun } = await import("../server_rpc")
const hashing = (await import("src/libs/crypto/hashing")).default
const { httpAuthMessage } = await import("../peerHttpAuth")
const { GATE_HEADERS, gatewayIdentity, targetHash } = await import("./gatewayAuth")
const { GATEWAY_REQUIRED } = await import("./gatewayPolicy")

const server: any = await serverRpcBun()
let arrivesFrom = "198.51.100.20"
const fakeServer = { requestIP: () => ({ address: arrivesFrom }) }
server.server = fakeServer

const CLIENT = "203.0.113.44"
const EXECUTE = JSON.stringify({ method: "execute", params: [{}] })
const SYNC = JSON.stringify({ method: "nodeCall", params: [{ message: "getLastBlockNumber" }] })

let nonce = 0
function gatewayHeaders(digest: string, client = CLIENT): Record<string, string> {
    const timestamp = String(Date.now() + nonce++)
    const message = httpAuthMessage(OUR_GENESIS, gatewayIdentity(GATEWAY, client), timestamp, digest, OUR_NODE)
    const signature = forge.pki.ed25519.sign({
        message: Buffer.from(message),
        privateKey: gatewayPair.privateKey,
    })
    return {
        [GATE_HEADERS.id]: GATEWAY,
        [GATE_HEADERS.signature]: Buffer.from(signature).toString("hex"),
        [GATE_HEADERS.timestamp]: timestamp,
        [GATE_HEADERS.bodyHash]: digest,
        [GATE_HEADERS.client]: client,
    }
}

function send(req: Request, from: string): Promise<Response> {
    arrivesFrom = from
    return server.handleRequest(req, fakeServer)
}

function post(body: string, from = "198.51.100.20", headers: Record<string, string> = {}) {
    return send(
        new Request("http://node/", {
            method: "POST",
            body,
            headers: {
                "Content-Type": "application/json",
                "Content-Length": String(Buffer.byteLength(body)),
                ...headers,
            },
        }),
        from,
    )
}

function get(path: string, from = "198.51.100.20", headers: Record<string, string> = {}) {
    return send(new Request(`http://node${path}`, { headers }), from)
}

beforeEach(() => {
    dispatched.length = 0
    sharedState.chainId = GATED_CHAIN
})

describe("gateway gate on the HTTP server", () => {
    it("refuses a user call sent straight to the node", async () => {
        const res = await post(EXECUTE)
        expect(res.status).toBe(403)
        expect((await res.json()).response).toBe(GATEWAY_REQUIRED)
        expect(dispatched).toEqual([])
    })

    it("serves a sync call sent straight to the node", async () => {
        const res = await post(SYNC)
        expect(res.status).toBe(200)
        expect(dispatched).toEqual([{ method: "nodeCall", clientIP: "198.51.100.20" }])
    })

    it("serves a user call a listed gateway signed, as the client it signed for", async () => {
        const res = await post(EXECUTE, "192.0.2.9", gatewayHeaders(hashing.sha256(EXECUTE)))
        expect(res.status).toBe(200)
        expect(dispatched).toEqual([{ method: "execute", clientIP: CLIENT }])
    })

    it("refuses a gateway signature over another body", async () => {
        const other = JSON.stringify({ method: "execute", params: [{ other: true }] })
        const res = await post(EXECUTE, "192.0.2.9", gatewayHeaders(hashing.sha256(other)))
        expect(res.status).toBe(401)
        expect(dispatched).toEqual([])
    })

    it("refuses a gateway signature from a key that is not listed", async () => {
        const headers = gatewayHeaders(hashing.sha256(EXECUTE))
        headers[GATE_HEADERS.id] = "11".repeat(32)
        const res = await post(EXECUTE, "192.0.2.9", headers)
        expect(res.status).toBe(401)
        expect(dispatched).toEqual([])
    })

    it("serves this host's own user calls, but not ones a local proxy forwarded", async () => {
        expect((await post(EXECUTE, "127.0.0.1")).status).toBe(200)
        const proxied = await post(EXECUTE, "127.0.0.1", { "X-Forwarded-For": "203.0.113.9" })
        expect(proxied.status).toBe(403)
        expect(dispatched).toEqual([{ method: "execute", clientIP: "127.0.0.1" }])
    })

    it("refuses GET user routes sent straight to the node, and keeps health open", async () => {
        expect((await get("/info")).status).toBe(403)
        expect((await get("/peerlist")).status).toBe(403)
        expect((await get("/health")).status).not.toBe(403)
        expect((await get("/publickey")).status).not.toBe(403)
    })

    it("keeps the staking page routes open to an operator behind a Docker port", async () => {
        expect((await get("/staking", "172.18.0.1")).status).not.toBe(403)
        for (const [path, status] of [["/staking/submit", false], ["/staking/other", true]] as const) {
            const res = await send(
                new Request(`http://node${path}`, {
                    method: "POST",
                    body: "{}",
                    headers: { "Content-Type": "application/json", "Content-Length": "2" },
                }),
                "172.18.0.1",
            )
            expect(res.status === 403).toBe(status)
        }
    })

    it("serves a GET a listed gateway signed for that route only", async () => {
        const signed = gatewayHeaders(targetHash("GET", new URL("http://node/info")))
        // Past the gate /info needs a database this test does not have.
        expect([401, 403]).not.toContain((await get("/info", "192.0.2.9", signed)).status)
        const moved = gatewayHeaders(targetHash("GET", new URL("http://node/info")))
        expect((await get("/peerlist", "192.0.2.9", moved)).status).toBe(401)
    })

    it("gates POST routes other than the main RPC route, and holds them to the signed body", async () => {
        const proof = JSON.stringify({ attestation: "x" })
        const postTo = (headers: Record<string, string>, from = "198.51.100.20") =>
            send(
                new Request("http://node/tlsnotary/verify", {
                    method: "POST",
                    body: proof,
                    headers: {
                        "Content-Type": "application/json",
                        "Content-Length": String(Buffer.byteLength(proof)),
                        ...headers,
                    },
                }),
                from,
            )
        expect((await postTo({})).status).toBe(403)
        const wrong = gatewayHeaders(hashing.sha256(JSON.stringify({ attestation: "y" })))
        expect((await postTo(wrong, "192.0.2.9")).status).toBe(401)
        const signed = gatewayHeaders(hashing.sha256(proof))
        expect([401, 403]).not.toContain((await postTo(signed, "192.0.2.9")).status)
    })

    it("serves direct user calls on a network without gateway keys", async () => {
        sharedState.chainId = OPEN_CHAIN
        expect((await post(EXECUTE)).status).toBe(200)
        expect([401, 403]).not.toContain((await get("/info")).status)
    })
})
