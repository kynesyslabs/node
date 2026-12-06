import { afterAll, beforeAll, describe, expect, it } from "bun:test"
import axios from "axios"

import { isReplyTooLarge, peerReplyLimits } from "./peerReplyLimit"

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
