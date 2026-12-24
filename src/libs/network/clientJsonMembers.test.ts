/**
 * A client's request is parsed with bounds on its object members, all of
 * them and per object, repeated names included, on HTTP, OmniProtocol node
 * calls and the other inbound parsers; other network JSON has a per-byte
 * member bound by default.
 */
import { describe, expect, it, spyOn } from "bun:test"

import {
    CLIENT_JSON_LIMITS,
    CLIENT_JSON_MAX_MEMBERS,
    CLIENT_JSON_MAX_MEMBERS_PER_OBJECT,
    JSON_BYTES_PER_MEMBER,
    MIN_JSON_MEMBERS,
    jsonShapeProblem,
    parseBoundedJson,
} from "./boundedJson"
import { readRpcBody } from "./rpcBody"
import { decodeNodeCallRequest, encodeNodeCallRequest } from "src/libs/omniprotocol/serialization/control"

/** One object of `n` members over eight repeated names: no name bound applies. */
const repeated = (n: number) =>
    "{" + Array.from({ length: n }, (_, i) => `"k${i % 8}":0`).join(",") + "}"
/** `objects` objects of `each` members over eight repeated names. */
const spread = (objects: number, each: number) =>
    "[" + Array.from({ length: objects }, () => repeated(each)).join(",") + "]"
const rpc = (data: string, method = "nodeCall") => `{"method":"${method}","params":[{"message":"getPeerlist","data":${data}}]}`
const request = (body: string) => new Request("http://node/", { method: "POST", body })
const unsigned = { verified: false, bodyHash: null }
const validator = { verified: true, bodyHash: null, publicKey: "0x" + "cd".repeat(32) }
const MAX = 8 * 1024 * 1024

describe("client JSON member bounds", () => {
    it("refuses one object past the per-object bound before parsing it", async () => {
        const parse = spyOn(JSON, "parse")
        const res = await readRpcBody(
            request(rpc(repeated(CLIENT_JSON_MAX_MEMBERS_PER_OBJECT + 1))),
            unsigned,
            MAX,
        )
        parse.mockRestore()
        expect(res).toMatchObject({ ok: false, status: 400 })
        expect(parse).not.toHaveBeenCalled()
    })

    it("refuses members past the total bound however they are spread", async () => {
        const objects = CLIENT_JSON_MAX_MEMBERS / 1024 + 1
        const res = await readRpcBody(request(rpc(spread(objects, 1024))), unsigned, MAX)
        expect(res).toMatchObject({ ok: false, status: 400 })
    })

    it("reads a body at both bounds, and a trusted sender's body past them", async () => {
        const atObject = rpc(repeated(CLIENT_JSON_MAX_MEMBERS_PER_OBJECT - 3))
        expect(await readRpcBody(request(atObject), unsigned, MAX)).toMatchObject({ ok: true })
        const atTotal = rpc(spread(CLIENT_JSON_MAX_MEMBERS / 1024 - 1, 1024))
        expect(await readRpcBody(request(atTotal), unsigned, MAX)).toMatchObject({ ok: true })
        const past = rpc(repeated(CLIENT_JSON_MAX_MEMBERS_PER_OBJECT + 1), "mempool")
        expect(await readRpcBody(request(past), validator, MAX, undefined, true)).toMatchObject({ ok: true })
        const single = rpc(repeated(CLIENT_JSON_MAX_MEMBERS_PER_OBJECT + 1))
        expect(await readRpcBody(request(single), unsigned, MAX, undefined, true)).toMatchObject({ ok: false, status: 400 })
    })

    it("holds an Omni node call's parameters to one total together", () => {
        // Encoding re-serializes, so each object uses 1024 distinct names.
        const object = Object.fromEntries(Array.from({ length: 1024 }, (_, i) => [`k${i}`, 0]))
        const half = JSON.stringify(Array.from({ length: CLIENT_JSON_MAX_MEMBERS / 2048 + 1 }, () => object))
        const params = [{ d: JSON.parse(half) }, { d: JSON.parse(half) }]
        const buffer = encodeNodeCallRequest({ method: "execute", params })
        const client = decodeNodeCallRequest(buffer)
        expect((client.params[0] as { d: unknown[] }).d).toHaveLength(CLIENT_JSON_MAX_MEMBERS / 2048 + 1)
        // A refused parameter decodes as an empty object, as malformed JSON does.
        expect(client.params[1]).toEqual({})
        expect(decodeNodeCallRequest(buffer, true).params[1]).toEqual({})
        const merge = decodeNodeCallRequest(encodeNodeCallRequest({ method: "mempool", params }), true)
        expect((merge.params[1] as { d: unknown[] }).d).toHaveLength(CLIENT_JSON_MAX_MEMBERS / 2048 + 1)
        // A validator's consensus message is one request, held like a client's
        const consensus = decodeNodeCallRequest(encodeNodeCallRequest({ method: "consensus_routine", params }), true)
        expect(consensus.params[1]).toEqual({})
    })

    it("counts members, not array elements or string contents", () => {
        const elements = "[" + Array.from({ length: CLIENT_JSON_MAX_MEMBERS + 1 }, () => "0").join(",") + "]"
        expect(jsonShapeProblem(elements, CLIENT_JSON_LIMITS)).toBeNull()
        const quoted = JSON.stringify({ s: '"a":0,'.repeat(CLIENT_JSON_MAX_MEMBERS) })
        expect(jsonShapeProblem(quoted, CLIENT_JSON_LIMITS)).toBeNull()
    })

    it("bounds members per byte where no bound is given", () => {
        // Only a repeated name packs a member below six bytes.
        const doc = "{" + Array.from({ length: MIN_JSON_MEMBERS * 4 }, () => '"":0').join(",") + "}"
        const allowed = Math.max(MIN_JSON_MEMBERS, Math.floor(doc.length / JSON_BYTES_PER_MEMBER))
        expect(allowed).toBeLessThan(MIN_JSON_MEMBERS * 4)
        expect(jsonShapeProblem(doc)).toBe(`more than ${allowed} object members`)
        // Honest documents spend more bytes per member and pass.
        const honest = JSON.stringify(
            Array.from({ length: MIN_JSON_MEMBERS * 4 }, (_, i) => ({ hash: `h${i}`, nonce: i })),
        )
        expect(() => parseBoundedJson(honest)).not.toThrow()
    })

    it("holds a client's containers to one per 16 bytes, so dense tiny arrays are refused before parsing", async () => {
        const dense = `{"method":"nodeCall","params":[${"[0,0],".repeat(700_000)}0]}`
        const parse = spyOn(JSON, "parse")
        const res = await readRpcBody(request(dense), unsigned, MAX)
        parse.mockRestore()
        expect(res).toMatchObject({ ok: false, status: 400 })
        expect(parse).not.toHaveBeenCalled()
        expect(jsonShapeProblem(dense, CLIENT_JSON_LIMITS)).toContain("arrays and objects")
        // Combined documents keep the per-byte bound of six
        expect(jsonShapeProblem(dense)).toBeNull()
        const sparse = `{"method":"nodeCall","params":[${"[0,0,0,0,0,0,0],".repeat(250_000)}0]}`
        expect(jsonShapeProblem(sparse, CLIENT_JSON_LIMITS)).toBeNull()
    })
})
