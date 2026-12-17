/**
 * The relay copies the origin's status onto its own response. A status
 * Node's writeHead refuses (below 100) threw from the proxyRes listener,
 * outside any try/catch, as an uncaught exception.
 */

import { afterEach, describe, expect, it, mock } from "bun:test"
import http from "node:http"
import net from "node:net"
import type { AddressInfo } from "node:net"
import { mockLogger } from "src/utilities/testSupport/coreMocks"

// The origin under test listens on loopback, which the relay refuses by design.
const allowLoopback = () => ({
    __esModule: true,
    isPublicAddress: () => true,
    publicOnlyLookup: undefined,
    makePublicOnlyLookup: () => undefined,
    systemLookupAll: undefined,
})
mock.module("src/libs/network/nodeAddresses", () => ({
    refreshNetworkNodeAddresses: async () => {},
    isNetworkNodeAddress: () => false,
}))
// The relay's modules import these by both specifiers.
for (const root of ["@/utilities", "src/utilities"]) {
    mockLogger(`${root}/logger`)
    mock.module(`${root}/outboundAddress`, allowLoopback)
}
mock.module("@/utilities/sharedState", () => ({
    __esModule: true,
    default: { getInstance: () => ({ PROD: false }) },
}))

const { Proxy } = await import("./Proxy")

const servers: http.Server[] = []
const proxies: any[] = []

afterEach(async () => {
    for (const p of proxies.splice(0)) {
        p._server?.closeAllConnections?.()
        await p.stopProxy()
    }
    for (const s of servers.splice(0)) {
        s.closeAllConnections?.()
        s.close()
    }
})

/** An origin that answers every request with the raw status line `status`. */
async function rawOrigin(status: string): Promise<string> {
    const server = net.createServer(socket => {
        socket.once("data", () => {
            socket.end(`HTTP/1.1 ${status} Odd\r\nContent-Length: 2\r\nConnection: close\r\n\r\nhi`)
        })
    })
    servers.push(server as unknown as http.Server)
    await new Promise<void>(r => server.listen(0, "127.0.0.1", () => r()))
    const { port } = server.address() as AddressInfo
    return `http://127.0.0.1:${port}/x`
}

function relay(): any {
    const proxy = new Proxy(
        "test-session",
        "127.0.0.1",
        { requireAuthForAll: false, exceptions: [] },
        { verifyCertificates: true },
        10 * 1024 * 1024,
        5_000,
    ) as any
    proxies.push(proxy)
    return proxy
}

const send = (proxy: any, url: string) =>
    proxy.sendHTTPRequest({
        web2Request: { raw: { url } },
        targetMethod: "GET",
        targetHeaders: {},
        payload: null,
        targetAuthorization: "",
    })

describe("an origin answering an HTTP status Node cannot write", () => {
    const uncaught: unknown[] = []
    const record = (e: unknown) => uncaught.push(e)

    for (const status of ["099", "000"]) {
        it(`fails the relay of status ${status} instead of throwing out of the process`, async () => {
            uncaught.length = 0
            process.on("uncaughtException", record)
            try {
                const proxy = relay()
                const outcome = await send(proxy, await rawOrigin(status)).then(
                    (r: { status: number }) => r.status,
                    (e: Error) => e.message,
                )
                expect(outcome).not.toBe(Number(status))
                await new Promise(r => setTimeout(r, 50))
                expect(uncaught).toEqual([])

                // The relay still serves the next request.
                expect((await send(proxy, await rawOrigin("200"))).status).toBe(200)
            } finally {
                process.removeListener("uncaughtException", record)
            }
        })
    }
})
