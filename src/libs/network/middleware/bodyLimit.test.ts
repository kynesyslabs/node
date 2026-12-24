import { afterAll, beforeAll, describe, expect, it } from "bun:test"

import { BunServer, jsonResponse } from "../bunServer"
import { bodyLimit } from "./bodyLimit"

const PUBLIC_MAX = 1024
const PEER_MAX = 4096

let server: BunServer
let base: string
let parsedBodies = 0

beforeAll(() => {
    server = new BunServer(0, "127.0.0.1", { maxRequestBodySize: PEER_MAX })
    server.use(
        bodyLimit({
            maxBytes: PUBLIC_MAX,
            peerMaxBytes: PEER_MAX,
            largeBodyCaller: req => (req.headers.get("x-peer") === "1" ? "peer" : null),
            callerKey: () => "ip",
            trackedMinBytes: PUBLIC_MAX,
            inFlight: { perCaller: PUBLIC_MAX * 2, total: PUBLIC_MAX * 4 },
            largeInFlight: { perCaller: PEER_MAX, total: PEER_MAX * 2 },
        }),
    )
    server.post("/", async req => {
        const body = (await req.json()) as { pad: string }
        parsedBodies++
        return jsonResponse({ length: body.pad.length })
    })
    server.get("/ping", () => jsonResponse({ ok: true }))
    base = `http://127.0.0.1:${server.start().port}`
})

afterAll(() => {
    server.stop()
})

const post = (size: number, headers: Record<string, string> = {}) =>
    fetch(base, {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify({ pad: "x".repeat(size) }),
    })

describe("request body cap", () => {
    it("serves a body inside the public limit", async () => {
        const res = await post(100)
        expect(res.status).toBe(200)
        expect(await res.json()).toEqual({ length: 100 })
    })

    it("refuses an oversized body before the handler parses it", async () => {
        const before = parsedBodies
        const res = await post(PUBLIC_MAX * 2)
        expect(res.status).toBe(413)
        expect(await res.json()).toEqual({
            error: "Request body too large",
            limit: PUBLIC_MAX,
        })
        expect(parsedBodies).toBe(before)
    })

    it("lets a trusted caller send up to the peer limit", async () => {
        const res = await post(PUBLIC_MAX * 2, { "x-peer": "1" })
        expect(res.status).toBe(200)
    })

    it("refuses a trusted caller past the peer limit", async () => {
        const before = parsedBodies
        const res = await post(PEER_MAX * 2, { "x-peer": "1" })
        expect(res.status).toBe(413)
        expect(parsedBodies).toBe(before)
    })

    it("turns away a body with no declared length instead of streaming it", async () => {
        const stream = new ReadableStream({
            start(controller) {
                controller.enqueue(new TextEncoder().encode('{"pad":"x"}'))
                controller.close()
            },
        })
        const res = await fetch(base, {
            method: "POST",
            body: stream,
            // Bun needs this to send a stream body.
            duplex: "half",
        } as RequestInit)
        expect(res.status).toBe(411)
    })

    it("does not touch requests that carry no body", async () => {
        const res = await fetch(`${base}/ping`)
        expect(res.status).toBe(200)
    })
})

describe("bodyLimit without the server ceiling", () => {
    const mw = bodyLimit({
        maxBytes: 10,
        peerMaxBytes: 20,
        largeBodyCaller: () => null,
        callerKey: () => "ip",
        trackedMinBytes: 10,
        inFlight: { perCaller: 20, total: 40 },
        largeInFlight: { perCaller: 20, total: 40 },
    })
    const next = async () => new Response("ok")
    const req = (length: string) =>
        new Request("http://node/", {
            method: "POST",
            body: "x",
            headers: { "content-length": length },
        })

    it("rejects a malformed Content-Length", async () => {
        expect((await mw(req("abc"), next)).status).toBe(400)
        expect((await mw(req("-5"), next)).status).toBe(400)
    })

    it("does not offer the peer limit to a caller that is not trusted", async () => {
        expect((await mw(req("15"), next)).status).toBe(413)
        expect((await mw(req("10"), next)).status).toBe(200)
    })
})

describe("bodyLimit in-flight bounds", () => {
    function gate() {
        let open: () => void = () => {}
        const held = new Promise<void>(resolve => (open = resolve))
        return { held, open: () => open() }
    }
    const req = (length: number, caller: string, headers: Record<string, string> = {}) =>
        new Request("http://node/", {
            method: "POST",
            body: "x",
            headers: { "content-length": String(length), "x-ip": caller, ...headers },
        })
    const options = {
        maxBytes: 100,
        peerMaxBytes: 1000,
        largeBodyCaller: (r: Request) => r.headers.get("x-signer"),
        callerKey: (r: Request) => r.headers.get("x-ip") ?? "",
        trackedMinBytes: 10,
        inFlight: { perCaller: 200, total: 300 },
        largeInFlight: { perCaller: 1000, total: 1500 },
    }

    it("turns away a caller's large bodies past its in-flight share until one is answered", async () => {
        const mw = bodyLimit(options)
        const g = gate()
        const slow = async () => {
            await g.held
            return new Response("ok")
        }
        const first = mw(req(100, "a"), slow)
        const second = mw(req(100, "a"), slow)
        const third = await mw(req(100, "a"), slow)
        expect(third.status).toBe(429)
        expect(third.headers.get("retry-after")).toBe("1")
        // Small bodies are not counted.
        expect((await mw(req(10, "a"), async () => new Response("ok"))).status).toBe(200)
        // Another address gets the rest of the total.
        const fourth = mw(req(100, "b"), slow)
        expect((await mw(req(100, "c"), slow)).status).toBe(429)
        g.open()
        expect((await first).status).toBe(200)
        expect((await second).status).toBe(200)
        expect((await fourth).status).toBe(200)
        expect((await mw(req(100, "a"), async () => new Response("ok"))).status).toBe(200)
    })

    it("releases the reservation when the handler throws", async () => {
        const mw = bodyLimit(options)
        for (let i = 0; i < 3; i++) {
            await expect(
                mw(req(100, "a"), async () => {
                    throw new Error("boom")
                }),
            ).rejects.toThrow("boom")
        }
        expect((await mw(req(100, "a"), async () => new Response("ok"))).status).toBe(200)
    })

    it("gives each signer one merge-sized body at a time", async () => {
        const mw = bodyLimit(options)
        const g = gate()
        const slow = async () => {
            await g.held
            return new Response("ok")
        }
        const first = mw(req(1000, "a", { "x-signer": "v1" }), slow)
        expect((await mw(req(1000, "b", { "x-signer": "v1" }), slow)).status).toBe(429)
        const other = mw(req(500, "c", { "x-signer": "v2" }), slow)
        expect((await mw(req(600, "d", { "x-signer": "v3" }), slow)).status).toBe(429)
        g.open()
        expect((await first).status).toBe(200)
        expect((await other).status).toBe(200)
    })

    it("does not offer the larger limit to an unnamed caller", async () => {
        const mw = bodyLimit(options)
        expect((await mw(req(500, "a"), async () => new Response("ok"))).status).toBe(413)
    })

    it("refuses a large body when admitLargeBody rejects and frees its in-flight slot", async () => {
        let calledNext = 0
        let allow = false
        const mw = bodyLimit({
            ...options,
            admitLargeBody: () => allow,
        })
        const rejected = await mw(req(1000, "a", { "x-signer": "v1" }), async () => {
            calledNext++
            return new Response("ok")
        })
        expect(rejected.status).toBe(429)
        expect(calledNext).toBe(0)

        allow = true
        const accepted = await mw(req(1000, "a", { "x-signer": "v1" }), async () => {
            calledNext++
            return new Response("ok")
        })
        expect(accepted.status).toBe(200)
        expect(calledNext).toBe(1)
    })
})
