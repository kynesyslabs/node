import { afterEach, beforeEach, describe, expect, it, setSystemTime, spyOn } from "bun:test"

import Hashing from "src/libs/crypto/hashing"
import { MERGE_BYTES_BURST } from "src/utilities/constants"

import { __resetMergeBudget, reserveMergeBytes } from "./mergeBudget"
import { readRpcBody } from "./rpcBody"

const MAX = 1024
const SIGNER = "0x" + "11".repeat(32)
const FIXED_NOW = Date.now()

const request = (body: string) =>
    new Request("http://node/", { method: "POST", body })

const unsigned = { verified: false, bodyHash: null }
const signedFor = (body: string, publicKey: string | null = SIGNER) => ({
    verified: true,
    publicKey,
    bodyHash: Hashing.sha256Bytes(new TextEncoder().encode(body)),
})

beforeEach(() => {
    setSystemTime(new Date(FIXED_NOW))
    __resetMergeBudget()
})

afterEach(() => {
    setSystemTime()
})

describe("readRpcBody", () => {
    it("refuses an execute body over the tx topic's limit before parsing it, while gossip is on", async () => {
        const { Config } = await import("src/config")
        const real = Config.getInstance()
        const spy = spyOn(Config, "getInstance")
        const parse = spyOn(JSON, "parse")
        try {
            const pad = "x".repeat(300 * 1024)
            const body = JSON.stringify({ method: "execute", params: [{ extra: "confirmTx", data: { pad } }] })
            spy.mockReturnValue(new Proxy(real, { get: (t, k) => (k === "gossip" ? { ...t.gossip, enabled: true } : (t as any)[k]) }) as never)
            parse.mockClear()
            expect(await readRpcBody(request(body), unsigned, 4 * 1024 * 1024)).toMatchObject({ ok: false, status: 413 })
            expect(parse).not.toHaveBeenCalled()
            // Another method of the same size, or gossip off, is parsed as before.
            const other = JSON.stringify({ method: "nodeCall", params: [{ message: "x", pad }] })
            expect(await readRpcBody(request(other), unsigned, 4 * 1024 * 1024)).toMatchObject({ ok: true })
            spy.mockReturnValue(new Proxy(real, { get: (t, k) => (k === "gossip" ? { ...t.gossip, enabled: false } : (t as any)[k]) }) as never)
            expect(await readRpcBody(request(body), unsigned, 4 * 1024 * 1024)).toMatchObject({ ok: true })
        } finally {
            spy.mockRestore()
            parse.mockRestore()
        }
    })

    it("parses an ordinary request", async () => {
        const body = JSON.stringify({ method: "nodeCall", params: [{ message: "getPeerlist" }] })
        expect(await readRpcBody(request(body), unsigned, MAX)).toEqual({
            ok: true,
            payload: { method: "nodeCall", params: [{ message: "getPeerlist" }] },
            rawBytes: Buffer.byteLength(body),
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
        expect(res).toMatchObject({ ok: true, reservedBytes: Buffer.byteLength(body) })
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

    it("charges merge bytes before checking body-hash on a large body", async () => {
        const body = JSON.stringify({ method: "mempool", params: [{ txs: [], pad: "x".repeat(MAX) }] })
        const len = Buffer.byteLength(body)
        expect(reserveMergeBytes(SIGNER, MERGE_BYTES_BURST - len)).toBeNull()

        const wrongHash = await readRpcBody(request(body), signedFor(body + " "), MAX)
        expect(wrongHash).toMatchObject({ ok: false, status: 401 })

        const mismatchedAuth = signedFor(body + " ")
        const hashSpy = spyOn(Hashing, "sha256Bytes")
        try {
            const overBudget = await readRpcBody(request(body), mismatchedAuth, MAX)
            expect(overBudget).toMatchObject({ ok: false, status: 429 })
            expect(hashSpy).not.toHaveBeenCalled()
        } finally {
            hashSpy.mockRestore()
        }
    })

    it("does not double-charge when bytes were already reserved", async () => {
        const body = JSON.stringify({ method: "mempool", params: [{ txs: [], pad: "x".repeat(MAX) }] })
        const len = Buffer.byteLength(body)
        expect(reserveMergeBytes(SIGNER, MERGE_BYTES_BURST - len)).toBeNull()
        expect(reserveMergeBytes(SIGNER, len)).toBeNull()

        const res = await readRpcBody(request(body), signedFor(body), MAX, len)
        expect(res).toMatchObject({ ok: true, rawBytes: len, reservedBytes: len })
    })
})
