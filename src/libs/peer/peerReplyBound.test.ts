/**
 * Every peer reply is read under one bound per call type: bytes over HTTP
 * and Omni alike, and, for replies of a fixed shape, the distinct member
 * names its JSON may use.
 */
import { afterEach, describe, expect, it, spyOn } from "bun:test"

import { mockSharedState } from "src/utilities/testSupport/coreMocks"

mockSharedState({
    isOmniProtocolEnabled: false,
    connectionString: "http://127.0.0.1:1",
    keypair: { publicKey: new Uint8Array(32).fill(7) },
    publicKeyHex: "0x" + "07".repeat(32),
})

const axios = (await import("axios")).default
const { default: Peer } = await import("./Peer")
const { peerCallType, peerReplyBound } = await import("./peerReplyLimit")
const { JsonShapeError, parseBoundedJson } = await import("src/libs/network/boundedJson")
const {
    PEER_REPLY_BULK_MAX_BYTES,
    PEER_REPLY_DEFAULT_MAX_BYTES,
    PEER_REPLY_PEERLIST_MAX_BYTES,
    PEER_REPLY_PING_MAX_BYTES,
    PEER_REPLY_SMALL_MAX_BYTES,
    PEER_REPLY_SMALL_MAX_KEY_NAMES,
} = await import("src/utilities/constants")

const nodeCall = (message: string) => ({ method: "nodeCall", params: [{ message, data: {} }] })
const manyNames = (n: number) => JSON.stringify(Object.fromEntries(Array.from({ length: n }, (_, i) => [`k${i}`, 0])))

describe("member name bound", () => {
    const limits = { maxKeyNames: 4 }
    it("refuses past the distinct names, before parsing", () => {
        const parse = spyOn(JSON, "parse")
        expect(() => parseBoundedJson(manyNames(5), limits)).toThrow(JsonShapeError)
        expect(parse).not.toHaveBeenCalled()
        parse.mockRestore()
    })
    it("counts a name once however often it repeats, and never array indices or values", () => {
        const doc = JSON.stringify({
            list: Array.from({ length: 1000 }, (_, i) => ({ a: i, b: "x:y", c: { a: 1 } })),
            bytes: Object.fromEntries(Array.from({ length: 5000 }, (_, i) => [String(i), i & 255])),
        })
        expect(parseBoundedJson(doc, { maxKeyNames: 5 }).list).toHaveLength(1000)
        expect(parseBoundedJson('{"a" :  "b:", "c":"\\":"}', { maxKeyNames: 2 })).toEqual({ a: "b:", c: '":' })
    })
    it("shares one count across the documents of one message", () => {
        const seenNames = new Set<string>()
        parseBoundedJson('{"a":1,"b":2}', { maxKeyNames: 3, seenNames })
        expect(() => parseBoundedJson('{"c":1,"d":2}', { maxKeyNames: 3, seenNames })).toThrow(JsonShapeError)
    })
    it("leaves documents without the bound as before", () => {
        expect(Object.keys(parseBoundedJson(manyNames(5000)))).toHaveLength(5000)
    })
})

describe("peerReplyBound", () => {
    it("names the call by its method and the routine or message it carries", () => {
        expect(peerCallType(nodeCall("getBlocks"))).toBe("nodeCall:getBlocks")
        expect(peerCallType({ method: "consensus_routine", params: [{ method: "greenlight", params: [] }] })).toBe(
            "consensus_routine:greenlight",
        )
        expect(peerCallType({ method: "mempool", params: [{ data: [] }] })).toBe("mempool")
        expect(peerCallType({ method: "nodeCall", params: [] })).toBe("nodeCall")
    })
    it("gives health and identity calls a small bound with a name cap", () => {
        expect(peerReplyBound({ method: "ping", params: [] })).toEqual({
            maxBytes: PEER_REPLY_PING_MAX_BYTES,
            json: { maxKeyNames: PEER_REPLY_SMALL_MAX_KEY_NAMES },
        })
        for (const request of [nodeCall("getLastBlockNumber"), nodeCall("getNetworkInfo")]) {
            expect(peerReplyBound(request)).toEqual({
                maxBytes: PEER_REPLY_SMALL_MAX_BYTES,
                json: { maxKeyNames: PEER_REPLY_SMALL_MAX_KEY_NAMES },
            })
        }
    })
    it("gives bulk reads room for a page, and every other call one frame", () => {
        expect(peerReplyBound(nodeCall("getBlocks")).maxBytes).toBe(PEER_REPLY_BULK_MAX_BYTES)
        expect(peerReplyBound({ method: "mempool", params: [] }).maxBytes).toBe(PEER_REPLY_BULK_MAX_BYTES)
        expect(peerReplyBound(nodeCall("getTransactionResults"))).toEqual({ maxBytes: PEER_REPLY_DEFAULT_MAX_BYTES, json: undefined })
    })
    it("reads a peer list as one table, with the name cap", () => {
        expect(peerReplyBound(nodeCall("getPeerlist"))).toEqual({
            maxBytes: PEER_REPLY_PEERLIST_MAX_BYTES,
            json: { maxKeyNames: PEER_REPLY_SMALL_MAX_KEY_NAMES },
        })
    })
    it("lets a caller lower the bound, never raise it", () => {
        expect(peerReplyBound(nodeCall("getBlocks"), 1024).maxBytes).toBe(1024)
        expect(peerReplyBound({ method: "ping", params: [] }, PEER_REPLY_BULK_MAX_BYTES).maxBytes).toBe(PEER_REPLY_PING_MAX_BYTES)
    })
})

describe("Peer.httpCall", () => {
    const peer = () => {
        const p = new Peer("http://203.0.113.9:53550", "0x" + "ab".repeat(32))
        return p
    }
    let post: ReturnType<typeof spyOn> | undefined
    afterEach(() => post?.mockRestore())
    const answer = (body: string) =>
        (post = spyOn(axios, "post").mockResolvedValue({
            data: new TextEncoder().encode(body).buffer,
            headers: {},
            status: 200,
        } as never))

    it("reads a health reply only up to the small bound", async () => {
        answer(JSON.stringify({ result: 200, response: 5, require_reply: false, extra: null }))
        expect((await peer().httpCall(nodeCall("getLastBlockNumber"), false)).response).toBe(5)
        expect((post!.mock.calls[0][2] as { maxContentLength: number }).maxContentLength).toBe(PEER_REPLY_SMALL_MAX_BYTES)
    })

    it("refuses a health reply of many member names unparsed", async () => {
        answer(JSON.stringify({ result: 200, response: JSON.parse(manyNames(PEER_REPLY_SMALL_MAX_KEY_NAMES + 1)) }))
        const parse = spyOn(JSON, "parse")
        const reply = await peer().httpCall(nodeCall("getLastBlockNumber"), false)
        parse.mockRestore()
        expect(reply.result).not.toBe(200)
        expect(parse).not.toHaveBeenCalled()
    })

    it("reads a bulk reply of any member names", async () => {
        answer(JSON.stringify({ result: 200, response: JSON.parse(manyNames(PEER_REPLY_SMALL_MAX_KEY_NAMES + 1)) }))
        const reply = await peer().httpCall(nodeCall("getBlocks"), false)
        expect(reply.result).toBe(200)
        expect((post!.mock.calls[0][2] as { maxContentLength: number }).maxContentLength).toBe(PEER_REPLY_BULK_MAX_BYTES)
    })
})

describe("Omni node call answers", () => {
    it("count every document of one answer against one name bound", async () => {
        const { decodeNodeCallResponse, encodeNodeCallResponse } = await import(
            "src/libs/omniprotocol/serialization/control"
        )
        const half = (from: number) =>
            Object.fromEntries(Array.from({ length: 600 }, (_, i) => [`k${from + i}`, 0]))
        const buffer = encodeNodeCallResponse({ status: 200, value: [half(0), half(600)], requireReply: false, extra: null })
        const bounded = decodeNodeCallResponse(buffer, { maxKeyNames: PEER_REPLY_SMALL_MAX_KEY_NAMES }).value as object[]
        expect(Object.keys(bounded[0])).toHaveLength(600)
        expect(bounded[1]).toEqual({})
        const unbounded = decodeNodeCallResponse(buffer).value as object[]
        expect(Object.keys(unbounded[1])).toHaveLength(600)
    })
})
