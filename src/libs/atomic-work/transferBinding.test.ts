import { describe, expect, it } from "bun:test"

import { assertTransfersApplied } from "@/libs/atomic-work/transferBinding"

const SENDER = "0x" + "5e".repeat(32)
const PAYEE = "0x" + "be".repeat(32)
const attempt = { type: "work-attempt", workId: "w1" }
const debit = (amount: unknown = "10", account = SENDER) => ({ type: "balance", operation: "remove", account, amount, isRollback: false })
const credit = (amount: unknown = "10", account = PAYEE) => ({ type: "balance", operation: "add", account, amount, isRollback: false })
const transfers = [{ to: PAYEE, amount: "10" }]

describe("assertTransfersApplied", () => {
    it("accepts a debit of the sender and a credit of the payee right after the attempt", () => {
        expect(() => assertTransfersApplied([attempt, debit(), credit()], transfers, SENDER)).not.toThrow()
        expect(() => assertTransfersApplied([attempt, debit(10n), credit(10n)], transfers, SENDER)).not.toThrow()
    })

    it("refuses a numeric amount, which regeneration would treat as equal", () => {
        expect(() => assertTransfersApplied([attempt, debit(10), credit(10)], transfers, SENDER)).toThrow("debit")
        expect(() => assertTransfersApplied([attempt, debit(), credit(10)], transfers, SENDER)).toThrow("credit")
    })

    it("refuses another recipient, another amount or another debited account", () => {
        expect(() => assertTransfersApplied([attempt, debit(), credit("10", "0x" + "cd".repeat(32))], transfers, SENDER)).toThrow("credit")
        expect(() => assertTransfersApplied([attempt, debit(), credit("10", PAYEE.toUpperCase())], transfers, SENDER)).toThrow("credit")
        expect(() => assertTransfersApplied([attempt, debit("11"), credit()], transfers, SENDER)).toThrow("debit")
        expect(() => assertTransfersApplied([attempt, debit("10", PAYEE), credit()], transfers, SENDER)).toThrow("debit")
    })

    it("refuses transfers that are not applied where the Work places them", () => {
        expect(() => assertTransfersApplied([attempt, credit(), debit()], transfers, SENDER)).toThrow()
        expect(() => assertTransfersApplied([attempt], transfers, SENDER)).toThrow()
        expect(() => assertTransfersApplied([debit(), credit()], transfers, SENDER)).toThrow("attempt")
    })
})
