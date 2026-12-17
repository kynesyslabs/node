/**
 * A client's request is parsed with a bound on its distinct member names, on
 * HTTP and on OmniProtocol node calls; a validator's body (a merge or a block
 * push, which combines many transactions) is not.
 */
import { describe, expect, it, spyOn, setSystemTime } from "bun:test"

import { CLIENT_JSON_MAX_KEY_NAMES } from "./boundedJson"
import { readRpcBody } from "./rpcBody"
import { __resetMergeBudget, reserveMergeBytes } from "./mergeBudget"
import { decodeNodeCallRequest, encodeNodeCallRequest } from "src/libs/omniprotocol/serialization/control"

const names = (n: number, from = 0) =>
    Object.fromEntries(Array.from({ length: n }, (_, i) => [`k${from + i}`, 0]))
const flatBody = (n: number, method = "nodeCall") => JSON.stringify({ method, params: [names(n)] })
const request = (body: string) => new Request("http://node/", { method: "POST", body })
const unsigned = { verified: false, bodyHash: null }
const validator = { verified: true, bodyHash: null, publicKey: "0x" + "cd".repeat(32) }
const MAX = 8 * 1024 * 1024

describe("client JSON name bound", () => {
    it("refuses an HTTP body past the bound before parsing it", async () => {
        const parse = spyOn(JSON, "parse")
        const res = await readRpcBody(request(flatBody(CLIENT_JSON_MAX_KEY_NAMES + 1)), unsigned, MAX)
        parse.mockRestore()
        expect(res).toMatchObject({ ok: false, status: 400 })
        expect(parse).not.toHaveBeenCalled()
    })

    it("reads a body within it, and a trusted sender's body past it", async () => {
        expect(await readRpcBody(request(flatBody(1000)), unsigned, MAX)).toMatchObject({ ok: true })
        const big = flatBody(CLIENT_JSON_MAX_KEY_NAMES + 1, "mempool")
        expect(await readRpcBody(request(big), validator, MAX, undefined, true)).toMatchObject({
            ok: true,
            reservedBytes: big.length,
        })
        // Without a signer to charge, a merge is held like a client's
        expect(await readRpcBody(request(big), unsigned, MAX, undefined, true)).toMatchObject({ ok: false, status: 400 })
        // A validator's call that is one request is held like a client's, consensus messages included
        for (const method of ["nodeCall", "consensus_routine"]) {
            const single = flatBody(CLIENT_JSON_MAX_KEY_NAMES + 1, method)
            expect(await readRpcBody(request(single), validator, MAX, undefined, true)).toMatchObject({ ok: false, status: 400 })
        }
    })

    it("charges a validator's merge to its budget before parsing it", async () => {
        // The budget refills with the clock; a slow runner would earn a fresh request
        setSystemTime(new Date(1_800_000_000_000))
        __resetMergeBudget()
        const big = flatBody(CLIENT_JSON_MAX_KEY_NAMES + 1, "mempool")
        for (let size = big.length; size >= 1; size = Math.floor(size / 2)) {
            while (!reserveMergeBytes(validator.publicKey.slice(2), size)) {
                // spend the budget
            }
        }
        const parse = spyOn(JSON, "parse")
        const res = await readRpcBody(request(big), validator, MAX, undefined, true)
        parse.mockRestore()
        __resetMergeBudget()
        setSystemTime()
        expect(res).toMatchObject({ ok: false, status: 429 })
        expect(parse).not.toHaveBeenCalled()
    })

    it("holds an Omni node call's parameters to one bound together", () => {
        const half = CLIENT_JSON_MAX_KEY_NAMES / 2 + 1
        const buffer = encodeNodeCallRequest({ method: "execute", params: [names(half), names(half, half)] })
        const client = decodeNodeCallRequest(buffer)
        expect(Object.keys(client.params[0] as object)).toHaveLength(half)
        // A refused parameter decodes as an empty object, as malformed JSON does.
        expect(client.params[1]).toEqual({})
        expect(decodeNodeCallRequest(buffer, true).params[1]).toEqual({})
        const merge = encodeNodeCallRequest({ method: "mempool", params: [names(half), names(half, half)] })
        const trusted = decodeNodeCallRequest(merge, true)
        expect(Object.keys(trusted.params[1] as object)).toHaveLength(half)
    })
})
