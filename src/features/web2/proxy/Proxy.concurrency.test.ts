/**
 * Requests of one web2 session share its relay. Concurrent requests to
 * different URLs must not each start a relay, and a stop must leave nothing
 * listening, even when it comes while a relay is starting.
 */

import { afterEach, describe, expect, it, jest, mock } from "bun:test"
import http from "node:http"
import type { AddressInfo } from "node:net"

const quietLog = { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), warning: jest.fn(), error: jest.fn(), only: jest.fn() }
mock.module("@/utilities/logger", () => ({ __esModule: true, default: quietLog }))
mock.module("src/utilities/logger", () => ({ __esModule: true, default: quietLog }))
mock.module("@/utilities/sharedState", () => ({
    __esModule: true,
    default: { getInstance: () => ({ PROD: false }) },
}))

const { Proxy } = await import("./Proxy")

const started: http.Server[] = []

afterEach(() => {
    for (const server of started.splice(0)) server.close()
})

/** A proxy whose relay is a local server answering 200, started after `startDelay`. */
function proxyWithLocalRelay(startDelay: () => Promise<void> = async () => {}) {
    const proxy = new Proxy(
        "test-session",
        "127.0.0.1",
        { requireAuthForAll: false, exceptions: [] },
        { verifyCertificates: true },
        10_000,
        5_000,
    ) as any
    proxy.createNewServer = async () => {
        await startDelay()
        const server = http.createServer((_req, res) => {
            res.writeHead(200)
            res.end("ok")
        })
        started.push(server)
        proxy._server = server
        await new Promise<void>(r => server.listen(0, "127.0.0.1", () => r()))
        proxy._proxyPort = (server.address() as AddressInfo).port
    }
    return proxy
}

const request = (url: string) =>
    ({
        web2Request: { raw: { url } },
        targetMethod: "GET",
        targetHeaders: {},
        payload: null,
        targetAuthorization: "",
    }) as any

const listening = () => started.filter(server => server.listening).length

describe("one web2 session's relay", () => {
    it("concurrent requests to different URLs leave one relay listening", async () => {
        const proxy = proxyWithLocalRelay(() => new Promise(r => setTimeout(r, 5)))

        const replies = await Promise.allSettled(
            [1, 2, 3, 4, 5].map(n => proxy.sendHTTPRequest(request(`https://example.com/${n}`))),
        )

        // A relay replaced for the next URL may cut an earlier request; the last one is answered
        expect(replies[4]).toMatchObject({ status: "fulfilled", value: { status: 200 } })
        await new Promise(r => setTimeout(r, 20))
        expect(started.length).toBe(5)
        expect(listening()).toBe(1)
        await proxy.stopProxy()
        expect(listening()).toBe(0)
    })

    it("a stop while the relay starts leaves nothing listening", async () => {
        let release!: () => void
        const proxy = proxyWithLocalRelay(() => new Promise<void>(r => (release = r)))
        const pending = proxy.sendHTTPRequest(request("https://example.com/a"))
        await new Promise(r => setTimeout(r, 5))

        await proxy.stopProxy()
        release()

        await expect(pending).rejects.toThrow("stopped")
        await new Promise(r => setTimeout(r, 20))
        expect(listening()).toBe(0)
    })

    it("refuses requests once stopped", async () => {
        const proxy = proxyWithLocalRelay()
        await proxy.stopProxy()

        await expect(proxy.sendHTTPRequest(request("https://example.com/a"))).rejects.toThrow("stopped")
        expect(started.length).toBe(0)
    })
})
