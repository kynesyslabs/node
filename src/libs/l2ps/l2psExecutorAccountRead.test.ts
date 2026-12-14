/**
 * The L2PS executor runs outside block apply, on subnet nodes only, so it
 * reads gcr_main and never writes it: a row it saved could overwrite a
 * block's first credit to that account on this node alone.
 */

import { describe, expect, it } from "bun:test"
import { mockDatasource, mockLogger, mockXmLocalSdk } from "@/utilities/testSupport/coreMocks"

const saved: unknown[] = []
mockDatasource({
    findOne: async () => null,
    find: async () => [],
    save: async (row: unknown) => {
        saved.push(row)
        return row
    },
    insert: async (row: unknown) => {
        saved.push(row)
        return row
    },
})
mockLogger()
mockXmLocalSdk()

const { default: L2PSTransactionExecutor } = await import("./L2PSTransactionExecutor")

const ACCOUNT = "0x" + "5e".repeat(32)

describe("an L2PS read of an account with no L1 row", () => {
    it("answers a fresh account's state and saves nothing", async () => {
        expect(await L2PSTransactionExecutor.getBalance(ACCOUNT)).toBe(0n)
        expect(await L2PSTransactionExecutor.getNonce(ACCOUNT)).toBe(0n)
        const state = await L2PSTransactionExecutor.getAccountState(ACCOUNT)
        expect(state.pubkey).toBe(ACCOUNT)
        expect(saved).toHaveLength(0)
    })
})
