/**
 * The decode cost walk takes every reply ethers decodes for honest data, and
 * refuses before ethers is asked to decode a reply that would cost it more
 * than the budget or does not fit the outputs.
 */

import { describe, expect, it } from "bun:test"
import { AbiCoder, ParamType } from "ethers"
import { MAX_READ_DECODE_COST, readReplyRefusal, replyDecodeCost } from "./abiDecodeCost"

const coder = AbiCoder.defaultAbiCoder()
const types = (...list: string[]) => list.map(t => ParamType.from(t))
const bytesOf = (hex: string) => Buffer.from(hex.slice(2), "hex")
const word = (n: number) => n.toString(16).padStart(64, "0")

describe("replyDecodeCost", () => {
    it.each([
        [["uint256"], [7n]],
        [["string"], ["Demos"]],
        [["bytes", "bool"], ["0x" + "ab".repeat(100), true]],
        [["uint256[]", "address"], [[1n, 2n, 3n], "0x0000000000000000000000000000000000000001"]],
        [["string[]"], [["a", "bb", "c".repeat(70)]]],
        [["(uint256,string)[]"], [[[1n, "x"], [2n, "yy"]]]],
        [["uint256[2][]"], [[[1n, 2n], [3n, 4n]]]],
        [["(string,uint256[])"], [["z", [5n]]]],
        [["uint256[]"], [Array.from({ length: 1024 }, (_, i) => BigInt(i))]],
    ])("takes an honest %p reply", (list, values) => {
        const reply = coder.encode(list, values)

        expect(coder.decode(list, reply)).toBeDefined()
        expect(replyDecodeCost(types(...list), bytesOf(reply))).not.toBeNull()
    })

    it("grows with the square of a plain array reply", () => {
        const cost = (n: number) =>
            replyDecodeCost(
                types("uint256[]"),
                bytesOf(coder.encode(["uint256[]"], [Array.from({ length: n }, () => 1n)])),
                Infinity,
            )!

        expect(cost(2048) / cost(1024)).toBeGreaterThan(3.5)
    })

    it("refuses a plain array reply within the byte cap but past the budget", () => {
        const reply = coder.encode(["uint256[]"], [Array.from({ length: 1600 }, () => 1n)])

        expect(replyDecodeCost(types("uint256[]"), bytesOf(reply))).toBeNull()
        expect(readReplyRefusal(types("uint256[]"), reply)).toContain("too costly")
    })

    it("refuses offsets that alias one inner array, at a fraction of the budget's bytes", () => {
        const n = 250
        const reply = "0x" + word(32) + word(n) + word(n * 32).repeat(n) + word(n) + word(7).repeat(n)

        expect(coder.decode(["uint256[][]"], reply)[0].length).toBe(n)
        expect(replyDecodeCost(types("uint256[][]"), bytesOf(reply))).toBeNull()
    })

    it.each([
        ["a length past the reply", "0x" + word(32) + word(5)],
        ["an offset past the reply", "0x" + word(4096)],
        ["a length over 2^48", "0x" + word(32) + "ff".repeat(32)],
        ["a reply cut short", "0x" + word(32)],
    ])("refuses %s", (_label, reply) => {
        expect(replyDecodeCost(types("uint256[]"), bytesOf(reply))).toBeNull()
    })

    it("refuses string offsets that alias one long string", () => {
        // 150 entries of a string[] all pointing at one 58 KB string: within the
        // byte cap and, by copies alone, within the budget; ethers would decode
        // about 8.7 MB of strings from it.
        const n = 150
        const text = "a".repeat(58_000)
        const data = Buffer.from(text).toString("hex").padEnd(Math.ceil(text.length / 32) * 64, "0")
        const reply =
            word(32) + word(n) + word(n * 32).repeat(n) + word(text.length) + data
        expect(reply.length / 2).toBeLessThan(64 * 1024)
        expect(coder.decode(["string[]"], "0x" + reply)[0]).toHaveLength(n)
        expect(replyDecodeCost(types("string[]"), Buffer.from(reply, "hex"))).toBeNull()
        // the same strings honestly encoded are each carried in the reply
        const honest = coder.encode(["string[]"], [Array.from({ length: 4 }, () => "b".repeat(10_000))])
        expect(replyDecodeCost(types("string[]"), bytesOf(honest))).not.toBeNull()
    })

    it("stops the walk once it passes the budget", () => {
        const reply = bytesOf(coder.encode(["uint256[]"], [Array.from({ length: 2000 }, () => 1n)]))
        const started = performance.now()

        expect(replyDecodeCost(types("uint256[]"), reply, MAX_READ_DECODE_COST / 64)).toBeNull()
        expect(performance.now() - started).toBeLessThan(50)
    })
})

describe("readReplyRefusal", () => {
    it.each([
        ["not a string", 7],
        ["not hex", "0xzz"],
        ["an odd number of digits", "0x123"],
    ])("refuses a reply that is %s", (_label, raw) => {
        expect(readReplyRefusal(types("uint256"), raw)).toContain("not hex data")
    })
})

it("charges each repeated array element and adds address checksum work", () => {
    const n = 45
    const reply = bytesOf("0x" + word(32) + word(n) + word(n * 32).repeat(n) + word(n) + word(7).repeat(n))
    expect(replyDecodeCost(types("uint256[][]"), reply)).toBeNull()

    const scalar = bytesOf("0x" + word(1))
    expect(replyDecodeCost(types("address"), scalar)!).toBeGreaterThan(replyDecodeCost(types("uint256"), scalar)!)
    const addresses = bytesOf("0x" + word(32) + word(512) + word(1).repeat(512))
    expect(replyDecodeCost(types("address[]"), addresses)).toBeNull()
})

it("deducts decoding from the remaining transaction budget", () => {
    const reply = "0x" + word(1)
    const outputs = types("uint256")
    const budget = { decodeCost: replyDecodeCost(outputs, bytesOf(reply))! }
    expect(readReplyRefusal(outputs, reply, budget)).toBeNull()
    expect(budget.decodeCost).toBe(0)
    expect(readReplyRefusal(outputs, reply, budget)).toContain("too costly")
})
