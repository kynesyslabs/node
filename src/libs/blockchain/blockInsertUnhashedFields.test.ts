import { describe, expect, it, mock } from "bun:test"

import { installFakeBlockDatabase, stubBlockInsertCollaborators } from "./blockInsert.fixtures"

/**
 * A block's hash and certificate cover its content and signatures only, so a
 * peer can serve the same block with megabytes in attrs, validation_data or a
 * transaction's unsigned fields. The stored rows keep only what an honest
 * forger writes, or this node would store the padding and serve it on.
 */

const durable = installFakeBlockDatabase(() => {})
mock.module("src/utilities/logger", () => ({
    __esModule: true,
    default: { debug: () => {}, info: () => {}, warn: () => {}, warning: () => {}, error: () => {}, only: () => {}, custom: () => {} },
}))
// A stored block for the rewrite-at-position path; null elsewhere
let storedBlock: any = null
let rewrittenBlock: any = null
await stubBlockInsertCollaborators({
    "src/libs/blockchain/chainDb": {
        getBlocksRepo: () => ({
            target: { name: "Blocks" },
            findOneBy: async () => storedBlock,
            save: async (row: unknown) => (rewrittenBlock = row),
        }),
        chunkedInsert: async (em: any, entity: any, rows: unknown[]) => {
            await em.getRepository(entity).save(rows)
            return { skipped: 0 }
        },
    },
})
const { insertBlock } = await import("./chainBlocks")
const { getSharedState } = await import("src/utilities/sharedState")
const { TX_ATTRS_MAX_BYTES } = await import("./validation/unhashedFields")

getSharedState.forkConfig = {
    ...getSharedState.forkConfig,
    osDenomination: { activationHeight: null },
    gasFeeSeparation: { activationHeight: null },
} as any

const PAD = "A".repeat(1 << 20)
const ACCOUNT = "0x" + "aa".repeat(32)

const tx = (hash: string, signatureType: string, extra: Record<string, unknown> = {}): any => ({
    hash,
    status: "failed",
    signature: { type: signatureType, data: "0x" + "11".repeat(64), pad: PAD },
    ed25519_signature: signatureType === "ed25519" ? PAD : "0x" + "22".repeat(64),
    attrs: { code: "TX_NONCE_INVALID_LOW", message: "nonce", reference_block: 4, pad: PAD },
    content: {
        type: "native",
        from: ACCOUNT,
        to: "0x" + "bb".repeat(32),
        from_ed25519_address: ACCOUNT,
        amount: "1",
        nonce: 1,
        timestamp: 1_700_000_000,
        transaction_fee: { network_fee: "0", rpc_fee: "0", additional_fee: "0" },
        data: ["native", {}],
        gcr_edits: [],
    },
    ...extra,
})

const rowsOf = (name: string): any[] => durable.get(name) ?? []
const sizeOf = (value: unknown) => JSON.stringify(value ?? null).length

describe("a block served with padding outside its hash", () => {
    it("stores only the attrs and validation data an honest forger writes", async () => {
        const signatures = { [ACCOUNT]: "0x" + "33".repeat(64) }
        await insertBlock(
            {
                number: 5,
                hash: "0xblock5",
                proposer: "ab".repeat(32),
                next_proposer: "cd".repeat(32),
                status: "confirmed",
                validation_data: { signatures, round: 2, pad: PAD } as any,
                content: { ordered_transactions: ["0x1", "0x2"], timestamp: 1_700_000_000 } as any,
                attrs: {
                    gcrAppliedTxCount: 1,
                    gcrAppliedTxsHash: "ab".repeat(32),
                    gcrAppliedTxs: ["0x1"],
                    nonceTrace: { [ACCOUNT]: { startFilter: 0, projectedEnd: 1, startApply: 0, endApply: 1, pad: PAD } },
                    pad: PAD,
                },
            } as any,
            [tx("0x1", "ed25519"), tx("0x2", "falcon")],
        )

        const block = rowsOf("Blocks").find(row => row.hash === "0xblock5")
        expect(block.validation_data).toEqual({ signatures, round: 2 })
        expect(block.attrs).toEqual({
            gcrAppliedTxCount: 1,
            gcrAppliedTxsHash: "ab".repeat(32),
            gcrAppliedTxs: ["0x1"],
            nonceTrace: { [ACCOUNT]: { startFilter: 0, projectedEnd: 1, startApply: 0, endApply: 1 } },
        })

        const stored = rowsOf("Transactions")
        const ed = stored.find(row => row.hash === "0x1")
        const pq = stored.find(row => row.hash === "0x2")
        expect(JSON.parse(ed.signature)).toEqual({ type: "ed25519", data: "0x" + "11".repeat(64) })
        expect(ed.ed25519_signature).toBeNull()
        // A post-quantum transaction's ed25519 co-signature is verified, so kept
        expect(pq.ed25519_signature).toBe("0x" + "22".repeat(64))
        for (const row of [ed, pq]) {
            expect(sizeOf(row.attrs)).toBeLessThanOrEqual(TX_ATTRS_MAX_BYTES)
            expect(row.attrs).toEqual({ code: "TX_NONCE_INVALID_LOW", message: "nonce", reference_block: 4 })
        }
    })

    it("bounds a transaction's attrs sent as an array", async () => {
        await insertBlock(
            {
                number: 9,
                hash: "0xblock9",
                proposer: "ab".repeat(32),
                next_proposer: "cd".repeat(32),
                status: "confirmed",
                validation_data: { signatures: {} } as any,
                content: { ordered_transactions: ["0x9"], timestamp: 1_700_000_000 } as any,
                attrs: {},
            } as any,
            [{ ...tx("0x9", "ed25519"), attrs: [PAD, PAD] }],
        )
        const row = rowsOf("Transactions").find(stored => stored.hash === "0x9")
        expect(sizeOf(row.attrs)).toBeLessThanOrEqual(TX_ATTRS_MAX_BYTES)
    })

    it("drops applied-transaction lists longer than the block", async () => {
        await insertBlock(
            {
                number: 6,
                hash: "0xblock6",
                proposer: "ab".repeat(32),
                next_proposer: "cd".repeat(32),
                status: "confirmed",
                validation_data: { signatures: {}, round: "x" } as any,
                content: { ordered_transactions: [], timestamp: 1_700_000_000 } as any,
                attrs: { gcrAppliedTxCount: 0, gcrAppliedTxs: Array(1000).fill("ab".repeat(32)) },
            } as any,
            [],
        )
        const block = rowsOf("Blocks").find(row => row.hash === "0xblock6")
        expect(block.attrs).toEqual({ gcrAppliedTxCount: 0 })
        expect(block.validation_data).toEqual({ signatures: {} })
    })

    it("bounds the validation data when a stored block is rewritten at its position", async () => {
        const signatures = { [ACCOUNT]: "0x" + "33".repeat(64) }
        storedBlock = { hash: "0xblock8", number: 8, validation_data: { signatures, round: 1 } }
        try {
            await insertBlock(
                {
                    number: 8,
                    hash: "0xblock8",
                    proposer: "ab".repeat(32),
                    next_proposer: "cd".repeat(32),
                    status: "confirmed",
                    validation_data: { signatures, round: 1, pad: PAD } as any,
                    content: { ordered_transactions: [], timestamp: 1_700_000_000 } as any,
                    attrs: {},
                } as any,
                [],
                8,
            )
            expect(rewrittenBlock.validation_data).toEqual({ signatures, round: 1 })
        } finally {
            storedBlock = null
        }
    })

    it("refuses a block whose proposer columns are padded, on the new-row and the rewrite paths", async () => {
        const signatures = { [ACCOUNT]: "0x" + "33".repeat(64) }
        const padded = (number: number, column: "proposer" | "next_proposer"): any => ({
            number,
            hash: `0xblock${number}`,
            proposer: "ab".repeat(32),
            next_proposer: "cd".repeat(32),
            [column]: PAD,
            status: "confirmed",
            validation_data: { signatures, round: 1 },
            content: { ordered_transactions: [], timestamp: 1_700_000_000 },
            attrs: {},
        })
        await expect(insertBlock(padded(20, "proposer"), [])).rejects.toThrow("proposer")
        await expect(insertBlock(padded(21, "next_proposer"), [])).rejects.toThrow("next_proposer")
        expect(rowsOf("Blocks").some(row => row.number === 20 || row.number === 21)).toBe(false)

        storedBlock = { hash: "0xblock22", number: 22, validation_data: { signatures, round: 1 } }
        rewrittenBlock = null
        try {
            await expect(insertBlock(padded(22, "next_proposer"), [], 22)).rejects.toThrow("next_proposer")
            expect(rewrittenBlock).toBeNull()
        } finally {
            storedBlock = null
        }
    })

    it("keeps a small transaction's attrs as served", async () => {
        const small = tx("0x7", "ed25519")
        small.attrs = { reference_block: 4, total_fee: "2", extra: "kept" }
        await insertBlock(
            {
                number: 7,
                hash: "0xblock7",
                proposer: "ab".repeat(32),
                next_proposer: "cd".repeat(32),
                status: "confirmed",
                validation_data: { signatures: {} },
                content: { ordered_transactions: ["0x7"], timestamp: 1_700_000_000 } as any,
                attrs: {},
            } as any,
            [small],
        )
        const row = rowsOf("Transactions").find(stored => stored.hash === "0x7")
        expect(row.attrs).toEqual({ reference_block: 4, total_fee: "2", extra: "kept" })
    })
})
