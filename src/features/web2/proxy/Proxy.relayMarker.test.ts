/**
 * Every request the DAHR relay sends carries its marker exactly once, so a
 * node of this network reached on any address can refuse it. A caller can
 * neither drop the marker nor send another value for it.
 */

import { afterEach, describe, expect, it, mock } from "bun:test"
import http from "node:http"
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

/** An origin that answers with the relay marker values it received. */
async function markersAtOrigin(targetHeaders: Record<string, string>): Promise<string[]> {
    const server = http.createServer((req, res) => {
        const values: string[] = []
        for (let i = 0; i < req.rawHeaders.length; i += 2) {
            if (req.rawHeaders[i].toLowerCase() === "x-demos-dahr-relay") values.push(req.rawHeaders[i + 1])
        }
        req.resume()
        req.on("end", () => {
            res.writeHead(200, { "Content-Type": "application/json" })
            res.end(JSON.stringify(values))
        })
    })
    servers.push(server)
    await new Promise<void>(r => server.listen(0, "127.0.0.1", () => r()))
    const { port } = server.address() as AddressInfo
    const proxy = new Proxy(
        "test-session",
        "127.0.0.1",
        { requireAuthForAll: false, exceptions: [] },
        { verifyCertificates: true },
        10 * 1024 * 1024,
        5_000,
    ) as any
    proxies.push(proxy)
    const result = await proxy.sendHTTPRequest({
        web2Request: { raw: { url: `http://127.0.0.1:${port}/` } },
        targetMethod: "POST",
        targetHeaders,
        payload: "{}",
        targetAuthorization: "",
    })
    expect(result.status).toBe(200)
    return JSON.parse(result.data)
}

describe("the DAHR relay marker", () => {
    it("is on every relayed request", async () => {
        expect(await markersAtOrigin({})).toEqual(["1"])
    })

    it("replaces a value the caller sets, in any letter case", async () => {
        for (const name of ["x-demos-dahr-relay", "X-Demos-Dahr-Relay", "X-DEMOS-DAHR-RELAY"]) {
            expect(await markersAtOrigin({ [name]: "0" })).toEqual(["1"])
        }
    })
})
