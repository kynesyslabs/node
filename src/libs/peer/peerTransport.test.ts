import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test"
import axios from "axios"
import net from "node:net"

import { getSharedState } from "src/utilities/sharedState"
import { PeerConnection } from "src/libs/omniprotocol/transport/PeerConnection"
import { PEER_MAX_SOCKETS_PER_HOST, peerTransport } from "./peerTransport"

// "localhost" stands for a name that resolves to a private address at
// connect time although it may have passed an earlier check
let httpServer: ReturnType<typeof Bun.serve>
let httpHits = 0
let tcpServer: net.Server
let tcpAccepted = 0
const prodBefore = getSharedState.prod

beforeAll(async () => {
    httpServer = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch() {
            httpHits++
            return Response.json({ result: 200, response: "ok" })
        },
    })
    tcpServer = net.createServer(socket => {
        tcpAccepted++
        socket.destroy()
    })
    await new Promise<void>(resolve => tcpServer.listen(0, "127.0.0.1", resolve))
})

afterEach(() => {
    getSharedState.prod = prodBefore
})

afterAll(() => {
    httpServer.stop(true)
    tcpServer.close()
})

const tcpPort = () => (tcpServer.address() as net.AddressInfo).port

describe("peer calls under prod", () => {
    it("do not connect to a peer name that resolves to a private address", async () => {
        getSharedState.prod = true
        httpHits = 0
        const error = await axios
            .post(`http://localhost:${httpServer.port}/`, {}, peerTransport())
            .then(() => null, e => e)
        expect(error).not.toBeNull()
        expect(httpHits).toBe(0)
    })

    it("open at most a bounded number of sockets to one host", () => {
        getSharedState.prod = true
        const { httpAgent, httpsAgent } = peerTransport()
        expect(httpAgent?.maxSockets).toBe(PEER_MAX_SOCKETS_PER_HOST)
        expect(httpsAgent?.maxSockets).toBe(PEER_MAX_SOCKETS_PER_HOST)
    })

    it("follow no redirect", () => {
        getSharedState.prod = true
        expect(peerTransport().maxRedirects).toBe(0)
    })

    it("do not open an Omni socket to such a name", async () => {
        getSharedState.prod = true
        tcpAccepted = 0
        const connection = new PeerConnection("peer", `tcp://localhost:${tcpPort()}`)
        // The pool listens for errors on every connection it opens
        connection.on("error", () => undefined)
        const error = await connection.connect({ timeout: 2000 }).then(() => null, e => e)
        expect(error).not.toBeNull()
        expect(tcpAccepted).toBe(0)
    })
})

describe("peer calls off prod", () => {
    it("reach a local peer as before", async () => {
        getSharedState.prod = false
        httpHits = 0
        const res = await axios.post(`http://localhost:${httpServer.port}/`, {}, peerTransport())
        expect(res.data).toEqual({ result: 200, response: "ok" })
        expect(httpHits).toBe(1)
    })

    it("open an Omni socket to a local peer as before", async () => {
        getSharedState.prod = false
        tcpAccepted = 0
        const connection = new PeerConnection("peer", `tcp://localhost:${tcpPort()}`)
        // The pool listens for errors on every connection it opens
        connection.on("error", () => undefined)
        await connection.connect({ timeout: 2000 }).catch(() => undefined)
        await Bun.sleep(50)
        expect(tcpAccepted).toBe(1)
        await connection.close?.().catch?.(() => undefined)
    })
})
