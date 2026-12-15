import { describe, expect, it } from "bun:test"

import Hashing from "src/libs/crypto/hashing"

import { readRpcBody } from "./rpcBody"

const MAX = 1024

const request = (body: string) =>
    new Request("http://node/", { method: "POST", body })

const unsigned = { verified: false, bodyHash: null }
const signedFor = (body: string) => ({
    verified: true,
    bodyHash: Hashing.sha256Bytes(new TextEncoder().encode(body)),
})

describe("readRpcBody", () => {
    it("parses an ordinary request", async () => {
        const body = JSON.stringify({ method: "nodeCall", params: [{ message: "getPeerlist" }] })
        expect(await readRpcBody(request(body), unsigned, MAX)).toEqual({
            ok: true,
            payload: { method: "nodeCall", params: [{ message: "getPeerlist" }] },
            bytes: Buffer.byteLength(body),
        })
    })

    it("refuses nested JSON before parsing it", async () => {
        const body = '{"method":"x","params":' + "[".repeat(500) + "]".repeat(500) + "}"
        const res = await readRpcBody(request(body), unsigned, 4096)
        expect(res).toMatchObject({ ok: false, status: 400 })
    })

    it("refuses a body that is not an object without parsing it", async () => {
        for (const body of ["[[[[]]]]", '"x"', "1", ""]) {
            expect(await readRpcBody(request(body), unsigned, MAX)).toMatchObject({ ok: false, status: 400 })
        }
        expect(await readRpcBody(request(' \n{"method":"x"}'), unsigned, MAX)).toMatchObject({ ok: true })
    })

    it("refuses a body the signed hash does not cover", async () => {
        const body = JSON.stringify({ method: "mempool", params: [] })
        const res = await readRpcBody(request(body), signedFor(body + " "), MAX)
        expect(res).toMatchObject({ ok: false, status: 401 })
    })

    it("lets a merge past the public limit", async () => {
        const body = JSON.stringify({ method: "mempool", params: [{ txs: [], pad: "x".repeat(MAX) }] })
        const res = await readRpcBody(request(body), signedFor(body), MAX)
        expect(res).toMatchObject({ ok: true })
    })

    it("refuses any other method past the public limit before parsing", async () => {
        const body = JSON.stringify({ method: "execute", params: [{ pad: "x".repeat(MAX) }] })
        const res = await readRpcBody(request(body), signedFor(body), MAX)
        expect(res).toMatchObject({ ok: false, status: 413 })
    })

    it("refuses a large body whose later duplicate key names another method", async () => {
        const body = `{"method":"mempool","params":[{"pad":"${"x".repeat(MAX)}"}],"method":"execute"}`
        const res = await readRpcBody(request(body), signedFor(body), MAX)
        expect(res).toMatchObject({ ok: false, status: 413 })
    })
})
