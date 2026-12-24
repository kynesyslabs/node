/**
 * The relay fetches from this node's address, so a target that is another
 * node of the network would take the caller's request to it as this node's.
 * Such a target is refused, and a node's signed-request headers are never
 * relayed.
 */
import { afterEach, describe, expect, it, jest, mock } from "bun:test"
import http from "node:http"

const quietLog = { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), warning: jest.fn(), error: jest.fn(), only: jest.fn() }
mock.module("@/utilities/logger", () => ({ __esModule: true, default: quietLog }))
mock.module("src/utilities/logger", () => ({ __esModule: true, default: quietLog }))
mock.module("@/utilities/sharedState", () => ({
    __esModule: true,
    default: { getInstance: () => ({ PROD: false }) },
}))
const NODE_IP = "45.13.233.189"
const refreshed = jest.fn(async () => {})
mock.module("src/libs/network/nodeAddresses", () => ({
    refreshNetworkNodeAddresses: refreshed,
    isNetworkNodeAddress: (address: string) => address === NODE_IP,
}))

const { Proxy } = await import("./Proxy")

const proxies: any[] = []
afterEach(async () => {
    for (const p of proxies.splice(0)) await p.closeRelay?.()
})

const newProxy = () => {
    const proxy = new Proxy(
        "test-session",
        "127.0.0.1",
        { requireAuthForAll: false, exceptions: [] },
        { verifyCertificates: true },
        1024 * 1024,
        5_000,
    ) as any
    proxies.push(proxy)
    return proxy
}

function get(port: number): Promise<{ status: number; error: string | undefined }> {
    return new Promise((resolve, reject) => {
        const req = http.get(
            { host: "127.0.0.1", port, path: "/", headers: { "x-dahr-session-id": "test-session" } },
            res => {
                res.resume()
                res.on("end", () =>
                    resolve({ status: res.statusCode ?? 0, error: res.headers["x-dahr-proxy-error"] as string | undefined }),
                )
            },
        )
        req.on("error", reject)
    })
}

describe("the DAHR relay and this network's nodes", () => {
    it("refuses a target that is a node of this network, after refreshing the node set", async () => {
        const proxy = newProxy()
        await proxy.createNewServer(`http://${NODE_IP}:53550/`)
        const reply = await get(proxy._proxyPort)
        expect(reply.status).toBe(400)
        expect(refreshed).toHaveBeenCalled()
    })

    it("never relays a node's signed-request headers", () => {
        const headers = newProxy().createHeaders(
            "GET",
            {
                identity: "0xaa",
                Signature: "bb",
                timestamp: "1",
                "Body-Hash": "cc",
                audience: "0xdd",
                "rpc-method": "hello_peer",
                accept: "application/json",
            },
            "",
        )
        expect(Object.keys(headers).map(k => k.toLowerCase()).sort()).toEqual(
            ["accept", "accept-encoding", "x-dahr-session-id", "x-demos-dahr-relay"],
        )
    })

    it("leaves another API's own Signature and Timestamp headers alone", () => {
        const headers = newProxy().createHeaders("GET", { Signature: "s", Timestamp: "1" }, "")
        expect(headers.Signature).toBe("s")
        expect(headers.Timestamp).toBe("1")
    })
})
