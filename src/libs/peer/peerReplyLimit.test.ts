import { afterAll, beforeAll, describe, expect, it } from "bun:test"
import axios from "axios"

import { PEER_REPLY_BULK_MAX_BYTES } from "src/utilities/constants"
import { isReplyTooLarge, peerReplyBound, peerReplyLimits } from "./peerReplyLimit"

const LIMIT = 64 * 1024
const CHUNK = new Uint8Array(16 * 1024).fill(0x61)
const OVERSIZE_CHUNKS = 4096 // 64 MiB on offer

let server: ReturnType<typeof Bun.serve>
let chunksSent = 0

beforeAll(() => {
    server = Bun.serve({
        port: 0,
        fetch(req) {
            if (new URL(req.url).pathname === "/small") {
                return Response.json({ result: 200, response: "ok" })
            }
            const path = new URL(req.url).pathname
            if (path === "/genesis") {
                return Response.json({ result: 200, response: { number: 0, hash: "genesis" } })
            }
            if (path === "/page") {
                const page = JSON.stringify({ result: 200, response: [{ number: 1, hash: "block" }] })
                return new Response(page.padEnd(PEER_REPLY_BULK_MAX_BYTES), {
                    headers: { "content-type": "application/json" },
                })
            }
            chunksSent = 0
            const body = new ReadableStream({
                pull(controller) {
                    if (chunksSent >= OVERSIZE_CHUNKS) return controller.close()
                    chunksSent++
                    controller.enqueue(CHUNK)
                },
            })
            return new Response(body, { headers: { "content-type": "application/json" } })
        },
    })
})

afterAll(() => server.stop(true))

describe("peer reply limit", () => {
    const genesis = { message: "getBlockByNumber", data: { blockNumber: "0" } }
    const page = { message: "getBlocks", data: { start: 1, limit: 1 } }
    const read = (path: string, call: typeof genesis | typeof page) => {
        const request = { method: "nodeCall", params: [call] }
        const { maxBytes } = peerReplyBound(request)
        return axios.post(`http://127.0.0.1:${server.port}/${path}`, request, peerReplyLimits(maxBytes))
    }

    it("reads height zero and a block page at the bulk byte limit", async () => {
        expect((await read("genesis", genesis)).data.response.number).toBe(0)
        expect((await read("page", page)).data.response).toEqual([{ number: 1, hash: "block" }])
    })

    for (const call of [genesis, page]) {
        it(`refuses a ${call.message} reply above its byte limit`, async () => {
            const error = await read("big", call).then(() => null, e => e)
            expect(isReplyTooLarge(error)).toBe(true)
        })
    }

    it("reads a reply under the limit", async () => {
        const res = await axios.post(`http://127.0.0.1:${server.port}/small`, {}, peerReplyLimits(LIMIT))
        expect(res.data).toEqual({ result: 200, response: "ok" })
    })

    it("stops reading a reply over the limit and names it", async () => {
        const error = await axios
            .post(`http://127.0.0.1:${server.port}/big`, {}, peerReplyLimits(LIMIT))
            .then(() => null, e => e)
        expect(isReplyTooLarge(error)).toBe(true)
        // Far less than the 64 MiB on offer was pulled from the stream.
        expect(chunksSent).toBeLessThan(OVERSIZE_CHUNKS / 4)
    })

    it("does not take other failures for an oversize reply", async () => {
        const error = await axios
            .post("http://127.0.0.1:1/", {}, peerReplyLimits(LIMIT))
            .then(() => null, e => e)
        expect(isReplyTooLarge(error)).toBe(false)
    })
})
