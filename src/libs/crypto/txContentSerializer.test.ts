/**
 * Parsing and printing a decimal is quadratic in its length under Bun, and
 * every path that checks a hash runs the post-osDenomination serializer
 * before the signature. An amount longer than any transaction row holds is
 * refused before it is parsed.
 */

import { describe, expect, it } from "bun:test"
import { AMOUNT_TEXT_MAX, amountTextRefusal, serializeTxContent, wireAmount } from "./txContentSerializer"

const longText = "1".repeat(AMOUNT_TEXT_MAX + 1)
const base = () => ({
    type: "native",
    from: "0x" + "aa".repeat(32),
    to: "0x" + "bb".repeat(32),
    amount: "1000000000",
    nonce: 1,
    timestamp: 1,
    data: ["native", { nativeOperation: "send", args: [] }],
    gcr_edits: [{ type: "balance", operation: "remove", account: "0xaa", amount: "1000000000" }],
    transaction_fee: { network_fee: "1000000000", rpc_fee: "0", additional_fee: "0" },
})

describe("amountTextRefusal", () => {
    it("names each amount that is too long", () => {
        const cases: Array<[(c: any) => void, string]> = [
            [c => (c.amount = longText), "amount is longer than the serializer reads"],
            [c => (c.amount = BigInt(longText)), "amount is longer than the serializer reads"],
            [c => (c.transaction_fee.network_fee = longText), "transaction_fee.network_fee is longer than the serializer reads"],
            [c => (c.transaction_fee.rpc_fee = longText), "transaction_fee.rpc_fee is longer than the serializer reads"],
            [c => (c.transaction_fee.additional_fee = longText), "transaction_fee.additional_fee is longer than the serializer reads"],
            [c => (c.gcr_edits[0].amount = longText), "gcr_edits[0].amount is longer than the serializer reads"],
            [
                c => c.gcr_edits.push({ type: "escrow", operation: "deposit", account: "0xaa", data: { amount: longText } }),
                "gcr_edits[1].data.amount is longer than the serializer reads",
            ],
        ]
        for (const [change, reason] of cases) {
            const content = base()
            change(content)
            expect(amountTextRefusal(content)).toBe(reason)
            expect(() => serializeTxContent(content as never, true)).toThrow(reason)
        }
    })

    it("takes the longest amount a row holds", () => {
        const content = base()
        content.amount = "9".repeat(38)
        content.gcr_edits[0].amount = "9".repeat(AMOUNT_TEXT_MAX)
        expect(amountTextRefusal(content)).toBeNull()
        expect(() => serializeTxContent(content as never, true)).not.toThrow()
    })

    it("leaves the pre-fork serialization as it was", () => {
        const content = base()
        content.amount = longText
        expect(serializeTxContent(content as never, false)).toBe(JSON.stringify(content))
    })

    it("refuses a long amount in wireAmount before it is parsed", () => {
        expect(() => wireAmount(longText, true)).toThrow("amount is longer than the serializer reads")
        expect(wireAmount("1000", true)).toBe("1000")
    })

    it("refuses a long amount in time", () => {
        const content = base()
        content.amount = "1".repeat(2_000_000)
        const start = performance.now()
        expect(() => serializeTxContent(content as never, true)).toThrow()
        expect(performance.now() - start).toBeLessThan(200)
    })
})
