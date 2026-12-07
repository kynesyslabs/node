/**
 * A syncing node checks each served body against the hash its block committed
 * to, so a stored transaction has to come back byte-for-byte as it was signed:
 * the bigint columns surface as strings and column order is not the signer's.
 */

import { createHash } from "node:crypto"
import { describe, expect, it } from "bun:test"
import { serializeTransactionContent } from "@/forks"
import { transactionRowRefusal } from "./validation/postgresStorable"
import { makeSignedTx, newAccount } from "./testSupport/signedTx"

const { default: Transaction } = await import("./transaction")

const HEIGHT = 7

/** What the transactions table hands back for a stored row; an absent amount or nonce reads as its column default. */
function asStoredRow(tx: any) {
    const raw: any = Transaction.toRawTransaction(structuredClone(tx))
    return {
        ...raw,
        amount: BigInt(raw.amount ?? 0),
        networkFee: BigInt(raw.networkFee),
        rpcFee: BigInt(raw.rpcFee),
        additionalFee: BigInt(raw.additionalFee),
        nonce: raw.nonce == null ? null : String(raw.nonce),
        timestamp: String(raw.timestamp),
    }
}

describe("Transaction.fromRawTransaction", () => {
    it("returns a stored transaction that still hashes to its hash", () => {
        const tx = makeSignedTx(newAccount(), newAccount(), { height: HEIGHT, nonce: 3 })

        const restored = Transaction.fromRawTransaction(asStoredRow(tx))

        expect(Transaction.isCoherent(restored, HEIGHT)).toBe(true)
        expect(JSON.stringify(restored.content)).toBe(JSON.stringify(tx.content))
    })

    it("keeps fields the columns do not carry", () => {
        const tx = makeSignedTx(newAccount(), newAccount(), { height: HEIGHT })
        tx.content.custom_charges = { storage: { gas_limit: "10" } }

        const restored = Transaction.fromRawTransaction(asStoredRow(tx))

        expect((restored.content as any).custom_charges).toEqual({
            storage: { gas_limit: "10" },
        })
    })

    for (const key of ["amount", "nonce", "from_ed25519_address"]) {
        it(`serves a body signed without ${key} as it was signed`, () => {
            const tx = makeSignedTx(newAccount(), newAccount(), { height: HEIGHT })
            delete tx.content[key]
            tx.hash = createHash("sha256").update(serializeTransactionContent(tx.content, HEIGHT)).digest("hex")

            const restored = Transaction.fromRawTransaction(asStoredRow(tx))

            expect(key in restored.content).toBe(false)
            expect(Transaction.isCoherent(restored, HEIGHT)).toBe(true)
        })
    }
})

describe("a transaction signed without an amount", () => {
    it("is refused where transactions are admitted and blocks are checked", () => {
        const tx = makeSignedTx(newAccount(), newAccount(), { height: HEIGHT })
        expect(transactionRowRefusal(tx)).toBeNull()

        delete tx.content.amount
        expect(transactionRowRefusal(tx)).toBe("Transaction amount is missing")
        tx.content.amount = null
        expect(transactionRowRefusal(tx)).toBe("Transaction amount is missing")
    })

    it("is taken with an integer amount, as a number or an OS string", () => {
        for (const amount of [0, "0", "1000000000"]) {
            const tx = makeSignedTx(newAccount(), newAccount(), { height: HEIGHT })
            tx.content.amount = amount
            expect(transactionRowRefusal(tx)).toBeNull()
        }
    })
})
