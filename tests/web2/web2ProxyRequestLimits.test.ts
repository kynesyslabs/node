import { afterEach, beforeEach, describe, expect, it, jest, mock, spyOn } from "bun:test"
import { readFileSync } from "node:fs"

mock.module("@/utilities/sharedState", () => ({
    __esModule: true,
    default: { getInstance: () => ({ PROD: false }) },
    getSharedState: {
        genesisSudoPubkey: "",
        signingAlgorithm: "ed25519",
        publicKeyHex: "00".repeat(32),
        lastBlockNumber: 1,
    },
}))

const debugLogs: string[] = []
const quietLog = {
    debug: jest.fn((msg: unknown) => {
        debugLogs.push(String(msg))
    }),
    info: jest.fn(),
    warn: jest.fn(),
    warning: jest.fn(),
    error: jest.fn(),
    only: jest.fn(),
}
mock.module("@/utilities/logger", () => ({ __esModule: true, default: quietLog }))
mock.module("src/utilities/logger", () => ({ __esModule: true, default: quietLog }))

const { EnumWeb2Actions } = await import("@kynesyslabs/demosdk/types")
const { SMALL_REQUEST_MAX_PAYLOAD_SIZE } = await import("src/libs/omniprotocol/constants")
const { OmniOpcode } = await import("src/libs/omniprotocol/protocol/opcodes")
const { FrameTooLargeError, MessageFramer } = await import(
    "src/libs/omniprotocol/transport/MessageFramer"
)
const { readRpcBody } = await import("src/libs/network/rpcBody")
const { parseWeb2ProxyRequest } = await import("src/libs/utils/web2RequestUtils")
const { handleWeb2 } = await import("src/features/web2/handleWeb2")
const { handleWeb2ProxyRequest } = await import(
    "src/libs/network/routines/transactions/handleWeb2ProxyRequest"
)
const { exceedsJsonBytes, WEB2_PROXY_MAX_HEADERS, WEB2_PROXY_REQUEST_MAX_BYTES } = await import(
    "src/features/web2/web2RequestLimits"
)

const PUBLIC_RPC_MAX_BYTES = 4 * 1024 * 1024
const UNSIGNED = { verified: false, bodyHash: null }

function makeHeaders(count: number): Record<string, string> {
    const headers: Record<string, string> = {}
    for (let i = 0; i < count; i++) {
        headers[`x-h-${i}`] = "1"
    }
    return headers
}

/** Whether JSON.parse was handed text longer than the web2ProxyRequest cap. */
function parsedLongText(parseSpy: { mock: { calls: unknown[][] } }): boolean {
    return parseSpy.mock.calls.some(
        ([text]) => typeof text === "string" && text.length > SMALL_REQUEST_MAX_PAYLOAD_SIZE,
    )
}

function makeCreateBody(extra: Record<string, unknown> = {}): string {
    return JSON.stringify({
        method: "web2ProxyRequest",
        params: [
            {
                message: {
                    web2Request: {
                        raw: {
                            action: EnumWeb2Actions.CREATE,
                            method: "GET",
                            url: "https://example.com/api?token=secret-query",
                            headers: { "x-custom": "ok" },
                            ...extra,
                        },
                    },
                },
            },
        ],
    })
}

beforeEach(() => {
    debugLogs.length = 0
    quietLog.debug.mockClear()
})

afterEach(() => {
    jest.restoreAllMocks()
})

describe("web2ProxyRequest body size cap", () => {
    it("refuses an oversized web2ProxyRequest body before JSON.parse", async () => {
        const body = makeCreateBody({ pad: "x".repeat(SMALL_REQUEST_MAX_PAYLOAD_SIZE) })
        expect(Buffer.byteLength(body, "utf8")).toBeGreaterThan(SMALL_REQUEST_MAX_PAYLOAD_SIZE)

        const parseSpy = spyOn(JSON, "parse")
        const req = new Request("http://node/", { method: "POST", body })
        const res = await readRpcBody(req, UNSIGNED, PUBLIC_RPC_MAX_BYTES)

        expect(res).toMatchObject({ ok: false, status: 413 })
        expect(parseSpy).not.toHaveBeenCalled()
    })

    it("refuses an oversized web2ProxyRequest with whitespace before method before JSON.parse", async () => {
        const pad = "x".repeat(SMALL_REQUEST_MAX_PAYLOAD_SIZE)
        const body = `  {\n  "method" : "web2ProxyRequest" ,\n  "params": [{"pad":"${pad}"}]\n}`

        const parseSpy = spyOn(JSON, "parse")
        const req = new Request("http://node/", { method: "POST", body })
        const res = await readRpcBody(req, UNSIGNED, PUBLIC_RPC_MAX_BYTES)

        expect(res).toMatchObject({ ok: false, status: 413 })
        expect(parseSpy).not.toHaveBeenCalled()
    })

    it("refuses an oversized web2ProxyRequest when method appears after params, before JSON.parse", async () => {
        const body = JSON.stringify({
            params: [{ message: { web2Request: { raw: { action: EnumWeb2Actions.CREATE, pad: "x".repeat(SMALL_REQUEST_MAX_PAYLOAD_SIZE) } } } }],
            method: "web2ProxyRequest",
        })
        const parseSpy = spyOn(JSON, "parse")
        const req = new Request("http://node/", { method: "POST", body })
        const res = await readRpcBody(req, UNSIGNED, PUBLIC_RPC_MAX_BYTES)

        expect(res).toMatchObject({ ok: false, status: 413 })
        expect(parsedLongText(parseSpy)).toBe(false)
    })

    it("refuses an oversized web2ProxyRequest named with escapes or as a later duplicate, before JSON.parse", async () => {
        const pad = "x".repeat(SMALL_REQUEST_MAX_PAYLOAD_SIZE)
        const bodies = [
            `{"params":[{"pad":"${pad}"}],"\\u006dethod":"web2\\u0050roxyRequest"}`,
            `{"method":"ping","params":[{"pad":"${pad}"}],"method":"web2ProxyRequest"}`,
        ]
        for (const body of bodies) {
            const parseSpy = spyOn(JSON, "parse")
            const req = new Request("http://node/", { method: "POST", body })
            const res = await readRpcBody(req, UNSIGNED, PUBLIC_RPC_MAX_BYTES)

            expect(res).toMatchObject({ ok: false, status: 413 })
            expect(parsedLongText(parseSpy)).toBe(false)
            parseSpy.mockRestore()
        }
    })

    it("parses an oversized body whose top-level method JSON.parse keeps is not web2ProxyRequest", async () => {
        const pad = "x".repeat(SMALL_REQUEST_MAX_PAYLOAD_SIZE)
        const bodies = [
            `{"method":"web2ProxyRequest","params":[{"pad":"${pad}"}],"method":"ping"}`,
            `{"method":"ping","params":[{"method":"web2ProxyRequest","pad":"${pad}"}]}`,
        ]
        for (const body of bodies) {
            const req = new Request("http://node/", { method: "POST", body })
            const res = await readRpcBody(req, UNSIGNED, PUBLIC_RPC_MAX_BYTES)

            expect(res.ok).toBe(true)
            expect((res as { payload: { method: string } }).payload.method).toBe("ping")
        }
    })

    it("accepts a normal web2ProxyRequest body within the limit", async () => {
        const body = makeCreateBody()
        expect(Buffer.byteLength(body, "utf8")).toBeLessThanOrEqual(SMALL_REQUEST_MAX_PAYLOAD_SIZE)

        const req = new Request("http://node/", { method: "POST", body })
        const res = await readRpcBody(req, UNSIGNED, PUBLIC_RPC_MAX_BYTES)

        expect(res.ok).toBe(true)
    })
})

describe("parseWeb2ProxyRequest header count limit", () => {
    it("refuses requests exceeding the maximum header count", () => {
        const rawPayload = {
            message: {
                web2Request: {
                    raw: {
                        action: EnumWeb2Actions.CREATE,
                        method: "GET",
                        url: "https://example.com/",
                        headers: makeHeaders(129),
                    },
                },
            },
        } as any

        expect(() => parseWeb2ProxyRequest(rawPayload)).toThrow(/headers/i)
    })

    it("refuses non-object headers", () => {
        const rawPayload = {
            message: {
                web2Request: {
                    raw: {
                        action: EnumWeb2Actions.CREATE,
                        method: "GET",
                        url: "https://example.com/",
                        headers: ["a", "b"],
                    },
                },
            },
        } as any

        expect(() => parseWeb2ProxyRequest(rawPayload)).toThrow(/headers/i)
    })

    it("accepts requests at and below the header limit", () => {
        const atLimit = {
            message: {
                web2Request: {
                    raw: {
                        action: EnumWeb2Actions.CREATE,
                        method: "GET",
                        url: "https://example.com/",
                        headers: makeHeaders(128),
                    },
                },
            },
        } as any

        const parsed = parseWeb2ProxyRequest(atLimit)
        expect(parsed.web2Request.raw.action).toBe(EnumWeb2Actions.CREATE)
        expect(Object.keys(parsed.web2Request.raw.headers)).toHaveLength(128)
    })
})

describe("handleWeb2 summary logging and normal create flow", () => {
    it("logs a bounded summary without stringifying the full request", async () => {
        const parsed = parseWeb2ProxyRequest(JSON.parse(makeCreateBody({
            headers: {
                authorization: "Bearer top-secret",
                "x-large": "Z".repeat(4000),
            },
        })).params[0])
        const stringifySpy = spyOn(JSON, "stringify")

        const res = await handleWeb2ProxyRequest(parsed, { key: "ip:198.51.100.5", exempt: false })
        expect(res.result).toBe(200)
        expect((res.response as any)?.dahr?.sessionId).toBeTruthy()

        const requestLog = debugLogs.find(line => line.includes("Web2 Request:"))
        expect(requestLog).toBeDefined()
        expect(requestLog!.length).toBeLessThan(300)
        expect(requestLog).toContain(`action=${EnumWeb2Actions.CREATE}`)
        expect(requestLog).toContain("method=GET")
        expect(requestLog).toContain("https://example.com/api")
        expect(requestLog).not.toContain("secret-query")
        expect(requestLog).not.toContain("top-secret")
        expect(requestLog).not.toContain("ZZZZ")
        expect(stringifySpy).not.toHaveBeenCalled()
    })

    it("creates a DAHR session directly via handleWeb2 and logs a summary", async () => {
        const created = await handleWeb2(
            {
                raw: {
                    action: EnumWeb2Actions.CREATE,
                    method: "POST",
                    url: "https://user:pass@example.com/v1/items?api_key=123",
                    headers: { "content-type": "application/json" },
                },
            } as any,
            { key: "ip:198.51.100.6", exempt: false },
        )
        expect(typeof created).not.toBe("string")
        const requestLog = debugLogs.find(line => line.includes("Web2 Request:"))
        expect(requestLog).toBeDefined()
        expect(requestLog).not.toContain("pass")
        expect(requestLog).not.toContain("api_key")
        expect(requestLog).toContain("https://example.com/v1/items")
    })

    it("logs only origin and path of an http(s) URL, never userinfo of any URL", async () => {
        const cases: Array<[string, string]> = [
            ["user:secretpass@example.com/x", "url=[not logged]"],
            [`https://${"a".repeat(300)}secret@example.com/x`, "url=https://example.com/x "],
            ["https://u:q?secret@example.com/x", "url=[not logged]"],
            ["https://user:secretpass@example.com/x#secret", "url=https://example.com/x "],
            [`https://example.com/${"p".repeat(5000)}`, "url=[not logged]"],
        ]
        for (const [url, expected] of cases) {
            debugLogs.length = 0
            await handleWeb2(
                { raw: { action: EnumWeb2Actions.CREATE, method: "GET", url, headers: {} } } as any,
                { key: "ip:198.51.100.8", exempt: false },
            ).catch(() => undefined)
            const requestLog = debugLogs.find(line => line.includes("Web2 Request:"))
            expect(requestLog).toBeDefined()
            expect(requestLog).toContain(expected)
            for (const leaked of ["secret", "aaaa", "u:q", "user", "ppp"]) {
                expect(requestLog).not.toContain(leaked)
            }
        }
    })

    it("refuses excessive headers passed directly to handleWeb2ProxyRequest", async () => {
        const res = await handleWeb2ProxyRequest(
            {
                web2Request: {
                    raw: {
                        action: EnumWeb2Actions.CREATE,
                        method: "GET",
                        url: "https://example.com/",
                        headers: makeHeaders(129),
                    },
                } as any,
            },
            { key: "ip:198.51.100.7", exempt: false },
        )
        expect(res.result).toBe(400)
        expect(String(res.extra)).toMatch(/headers/i)
    })
})

describe("web2 proxy request limits in the docs", () => {
    it("INSTALL.md and CHANGELOG.md state the body and header limits the code enforces", () => {
        const repo = new URL("../../", import.meta.url)
        const bodyLimit = `\`web2ProxyRequest\` RPC body longer than ${WEB2_PROXY_REQUEST_MAX_BYTES / 1024} KiB`
        const headerLimit = `or holds more than ${WEB2_PROXY_MAX_HEADERS} headers, gets result \`400\``
        for (const doc of ["INSTALL.md", "CHANGELOG.md"]) {
            const text = readFileSync(new URL(doc, repo), "utf8")
            expect([doc, text.includes(bodyLimit), text.includes(headerLimit)]).toEqual([doc, true, true])
        }
        expect(readFileSync(new URL("INSTALL.md", repo), "utf8")).toContain("is refused with HTTP `413`")
    })
})

describe("exceedsJsonBytes", () => {
    it("accepts payloads within the limit and refuses oversized or cyclic payloads", () => {
        expect(exceedsJsonBytes({ ok: true, data: "hello" }, SMALL_REQUEST_MAX_PAYLOAD_SIZE)).toBe(false)
        expect(
            exceedsJsonBytes({ pad: "x".repeat(SMALL_REQUEST_MAX_PAYLOAD_SIZE) }, SMALL_REQUEST_MAX_PAYLOAD_SIZE),
        ).toBe(true)
        const cyclic: Record<string, unknown> = {}
        cyclic.self = cyclic
        expect(exceedsJsonBytes(cyclic, SMALL_REQUEST_MAX_PAYLOAD_SIZE)).toBe(true)
    })
})

describe("OmniProtocol WEB2_PROXY_REQUEST small-request cap", () => {
    it("refuses a WEB2_PROXY_REQUEST frame past SMALL_REQUEST_MAX_PAYLOAD_SIZE from its header", () => {
        const framer = new MessageFramer()
        framer.capSmallRequests()
        const frame = MessageFramer.encodeMessage(
            {
                version: 1,
                opcode: OmniOpcode.WEB2_PROXY_REQUEST,
                sequence: 1,
                payloadLength: SMALL_REQUEST_MAX_PAYLOAD_SIZE + 1,
            },
            Buffer.alloc(SMALL_REQUEST_MAX_PAYLOAD_SIZE + 1, 0x61),
        )
        framer.addData(frame.subarray(0, 32))
        expect(() => framer.extractMessage()).toThrow(FrameTooLargeError)
    })

    it("accepts a WEB2_PROXY_REQUEST frame within SMALL_REQUEST_MAX_PAYLOAD_SIZE", () => {
        const framer = new MessageFramer()
        framer.capSmallRequests()
        const frame = MessageFramer.encodeMessage(
            {
                version: 1,
                opcode: OmniOpcode.WEB2_PROXY_REQUEST,
                sequence: 1,
                payloadLength: 256,
            },
            Buffer.alloc(256, 0x61),
        )
        framer.addData(frame)
        expect(framer.extractMessage()?.payload.length).toBe(256)
    })
})
