import { afterEach, beforeEach, describe, expect, it, jest, mock, spyOn } from "bun:test"
import { mockCore } from "src/utilities/testSupport/coreMocks"

const sharedState: Record<string, any> = {
    signingAlgorithm: "ed25519",
    lastBlockNumber: 10,
    keypair: { publicKey: new Uint8Array(32).fill(7) },
    publicKeyHex: "07".repeat(32),
    genesisSudoPubkey: "",
    connectionString: "http://us:53550",
    serverPort: 0,
    PROD: false,
    rateLimitConfig: {
        enabled: true,
        defaultLimit: { maxRequests: 100_000, windowMs: 60_000 },
        blockDurationMs: 60_000,
        whitelistedIPs: ["127.0.0.1"],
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
mock.module("src/libs/consensus/stakedSet", () => ({
    getStakedSet: async () => new Set<string>(),
    getStakedSetHeight: () => 0,
    isStaked: async () => false,
    isSelfStaked: async () => false,
    onSelfStakeChange: () => () => undefined,
    invalidateStakedSet: () => undefined,
    __resetStakedSet: () => undefined,
}))

const { EnumWeb2Actions } = await import("@kynesyslabs/demosdk/types")
const { DAHRFactory } = await import("src/features/web2/dahr/DAHRFactory")
const { WEB2_PROXY_REQUEST_MAX_BYTES, WEB2_PROXY_MAX_HEADERS } = await import(
    "src/features/web2/web2RequestLimits"
)
const { BunServer } = await import("./bunServer")
BunServer.prototype.start = function () {
    return null as any
}
const { serverRpcBun } = await import("./server_rpc")
const { processPayload } = await import("./rpcDispatch")

const server: any = await serverRpcBun()
const fakeServer = {
    requestIP: () => ({ address: "198.51.100.42" }),
}
server.server = fakeServer

async function postRpc(body: string): Promise<Response> {
    const req = new Request("http://node/", {
        method: "POST",
        body,
        headers: {
            "Content-Type": "application/json",
            "Content-Length": String(Buffer.byteLength(body, "utf8")),
        },
    })
    return await server.handleRequest(req, fakeServer)
}

let createSpy: ReturnType<typeof spyOn>

beforeEach(() => {
    createSpy = spyOn(DAHRFactory.instance, "createDAHR")
})

afterEach(() => {
    jest.restoreAllMocks()
})

describe("web2ProxyRequest HTTP RPC and dispatch limits", () => {
    it("refuses an oversized web2ProxyRequest over HTTP with 413 before JSON.parse", async () => {
        const body = JSON.stringify({
            method: "web2ProxyRequest",
            params: [
                {
                    message: {
                        web2Request: {
                            raw: {
                                action: EnumWeb2Actions.CREATE,
                                method: "GET",
                                url: "https://example.com/",
                                headers: { "x-pad": "a".repeat(WEB2_PROXY_REQUEST_MAX_BYTES) },
                            },
                        },
                    },
                },
            ],
        })
        const parseSpy = spyOn(JSON, "parse")

        const res = await postRpc(body)
        expect(res.status).toBe(413)
        expect(parseSpy).not.toHaveBeenCalled()
        expect(createSpy).not.toHaveBeenCalled()
    })

    it("refuses a web2ProxyRequest with too many headers over HTTP with RPC 400", async () => {
        const headers: Record<string, string> = {}
        for (let i = 0; i <= WEB2_PROXY_MAX_HEADERS; i++) {
            headers[`h${i}`] = "1"
        }
        const body = JSON.stringify({
            method: "web2ProxyRequest",
            params: [
                {
                    message: {
                        web2Request: {
                            raw: {
                                action: EnumWeb2Actions.CREATE,
                                method: "GET",
                                url: "https://example.com/",
                                headers,
                            },
                        },
                    },
                },
            ],
        })

        const res = await postRpc(body)
        expect(res.status).toBe(200)
        const json = (await res.json()) as { result: number; extra: string }
        expect(json.result).toBe(400)
        expect(json.extra).toMatch(/headers/i)
        expect(createSpy).not.toHaveBeenCalled()
    })

    it("refuses an oversized web2ProxyRequest passed directly to processPayload with 413", async () => {
        const reply = await processPayload(
            {
                method: "web2ProxyRequest",
                params: [
                    {
                        message: {
                            web2Request: {
                                raw: {
                                    action: EnumWeb2Actions.CREATE,
                                    method: "GET",
                                    url: "https://example.com/",
                                    headers: { "x-pad": "a".repeat(WEB2_PROXY_REQUEST_MAX_BYTES) },
                                },
                            },
                        },
                    },
                ],
            } as any,
            "",
            "198.51.100.42",
        )

        expect(reply.result).toBe(413)
        expect(createSpy).not.toHaveBeenCalled()
    })

    it("accepts a normal web2ProxyRequest CREATE over HTTP", async () => {
        const body = JSON.stringify({
            method: "web2ProxyRequest",
            params: [
                {
                    message: {
                        web2Request: {
                            raw: {
                                action: EnumWeb2Actions.CREATE,
                                method: "GET",
                                url: "https://example.com/ok",
                                headers: { accept: "application/json" },
                            },
                        },
                    },
                },
            ],
        })

        const res = await postRpc(body)
        expect(res.status).toBe(200)
        const json = (await res.json()) as { result: number; response: any }
        expect(json.result).toBe(200)
        expect(json.response?.dahr?.sessionId).toBeTruthy()
        expect(createSpy).toHaveBeenCalledTimes(1)
    })
})
