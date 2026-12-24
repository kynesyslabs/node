/**
 * Every request from a peer that is not a proven validator is charged to
 * the node-call byte budget, a small one (a ping) at the least a request
 * costs, so tiny frames are not answered at a rate the budget never sees.
 */
import { beforeEach, describe, expect, it } from "bun:test"

import { OMNI_REQUEST_MIN_CHARGE_BYTES, UNSIGNED_NODE_CALL_IP_BYTES } from "../constants"
import { OmniOpcode } from "../protocol/opcodes"
import { MessageFramer } from "./MessageFramer"
import { NodeCallBudget, newNodeCallConnectionBucket } from "./nodeCallBudget"

const frame = (opcode: number, sequence: number) =>
    MessageFramer.encodeMessage({ version: 1, opcode, sequence, payloadLength: 0 }, Buffer.alloc(0))

let budget: NodeCallBudget
const framerFor = (ip: string) => {
    const framer = new MessageFramer()
    const bucket = newNodeCallConnectionBucket()
    framer.capSmallRequests()
    framer.setNodeCallAdmission(bytes => budget.accept(ip, bucket, bytes, 1_000))
    return framer
}
const refusedOf = (framer: MessageFramer, opcode: number, count: number) => {
    let refused = 0
    for (let i = 0; i < count; i++) {
        framer.addData(frame(opcode, i + 1))
        if (framer.extractMessage()?.budgetRejected) refused++
    }
    return refused
}

beforeEach(() => {
    budget = new NodeCallBudget()
})

describe("request charge", () => {
    const allowed = UNSIGNED_NODE_CALL_IP_BYTES / OMNI_REQUEST_MIN_CHARGE_BYTES

    it("charges empty pings at the least a request costs", () => {
        expect(refusedOf(framerFor("198.51.100.1"), OmniOpcode.PROTO_PING, allowed + 10)).toBe(10)
    })

    it("charges small node calls the same, on one budget per address", () => {
        const ip = "198.51.100.2"
        expect(refusedOf(framerFor(ip), OmniOpcode.PROTO_PING, allowed / 2)).toBe(0)
        expect(refusedOf(framerFor(ip), OmniOpcode.NODE_CALL, allowed / 2 + 5)).toBe(5)
    })

    it("charges neither answers nor a proven validator's requests", () => {
        const framer = framerFor("198.51.100.3")
        framer.setUnwantedReply(() => false)
        expect(refusedOf(framer, 0xff, allowed + 10)).toBe(0)
        framer.trustNodeCalls()
        expect(refusedOf(framer, OmniOpcode.PROTO_PING, allowed + 10)).toBe(0)
    })
})
