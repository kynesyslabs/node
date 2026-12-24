import { describe, expect, it } from "bun:test"

import { JsonShapeError, MAX_JSON_DEPTH } from "@/libs/network/boundedJson"
import { PrimitiveEncoder } from "./primitives"
import { decodeJsonRequest, decodeRpcResponse, encodeJsonRequest } from "./jsonEnvelope"

const framed = (json: string) => {
    const body = Buffer.from(json, "utf8")
    return Buffer.concat([PrimitiveEncoder.encodeUInt32(body.length), body])
}

describe("Omni JSON envelope bounds", () => {
    it("decodes an ordinary request", () => {
        expect(decodeJsonRequest(encodeJsonRequest({ blockNumber: 5 }))).toEqual({ blockNumber: 5 })
    })

    it("refuses a nested request before parsing it", () => {
        const nested = "[".repeat(1 << 20) + "]".repeat(1 << 20)
        const started = performance.now()
        expect(() => decodeJsonRequest(framed(nested))).toThrow(JsonShapeError)
        expect(performance.now() - started).toBeLessThan(20)
    })

    it("refuses a nested answer too", () => {
        const body = Buffer.from('{"response":' + "[".repeat(MAX_JSON_DEPTH) + "]".repeat(MAX_JSON_DEPTH) + "}")
        const buffer = Buffer.concat([
            PrimitiveEncoder.encodeUInt16(200),
            PrimitiveEncoder.encodeUInt32(body.length),
            body,
        ])
        expect(() => decodeRpcResponse(buffer)).toThrow(JsonShapeError)
    })
})
