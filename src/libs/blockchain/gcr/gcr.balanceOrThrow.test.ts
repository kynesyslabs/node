/**
 * `GCR.getAccountBalanceOrThrow` reads an account balance without swallowing
 * database errors, while returning `0n` for missing accounts and folding the
 * address before lookup.
 */

import { afterAll, beforeEach, describe, expect, it, mock, spyOn } from "bun:test"
import Datasource from "@/model/datasource"

let findOneImpl: (opts: { where: { pubkey: string } }) => Promise<{ balance: string } | null> =
    async () => null

mock.module("src/utilities/logger", () => ({
    __esModule: true,
    default: {
        debug: () => {},
        info: () => {},
        warning: () => {},
        warn: () => {},
        error: () => {},
        only: () => {},
        custom: () => {},
    },
}))

const { default: GCR } = await import("./gcr")
const getInstanceSpy = spyOn(Datasource, "getInstance").mockImplementation(async () => ({
    getDataSource: () => ({
        getRepository: () => ({
            findOne: (opts: { where: { pubkey: string } }) => findOneImpl(opts),
        }),
    }),
}) as any)

beforeEach(() => {
    findOneImpl = async () => null
})

afterAll(() => {
    getInstanceSpy.mockRestore()
    mock.restore()
})

describe("GCR.getAccountBalanceOrThrow", () => {
    it("returns the stored balance and folds the address", async () => {
        let queried = ""
        findOneImpl = async ({ where }) => {
            queried = where.pubkey
            return { balance: "5000000000" }
        }

        const balance = await GCR.getAccountBalanceOrThrow("0x" + "AB".repeat(32))
        expect(balance).toBe(5_000_000_000n)
        expect(queried).toBe("0x" + "ab".repeat(32))
    })

    it("returns 0n when the account row is missing", async () => {
        findOneImpl = async () => null
        expect(await GCR.getAccountBalanceOrThrow("0x" + "cd".repeat(32))).toBe(0n)
    })

    it("propagates database errors while getAccountBalance keeps returning 0n", async () => {
        const dbError = new Error("connection reset")
        findOneImpl = async () => {
            throw dbError
        }

        await expect(GCR.getAccountBalanceOrThrow("0x" + "ef".repeat(32))).rejects.toThrow(
            "connection reset",
        )
        expect(await GCR.getAccountBalance("0x" + "ef".repeat(32))).toBe(0n)
    })
})
