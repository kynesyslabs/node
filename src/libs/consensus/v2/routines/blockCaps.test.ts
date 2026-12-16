/**
 * Under `blockCaps` a block takes a bounded share of the merged pool. The
 * choice must be the same on every member holding the same pool, keep each
 * sender's nonces contiguous, and not starve any sender for good.
 */

import { describe, expect, it } from "bun:test"
import {
    blockCapsRefusal,
    oversizeTxRefusal,
    selectBlockTransactions,
    txContentBytes,
} from "./blockCaps"
import { orderDeterministically } from "./deterministicOrder"
import {
    BLOCK_MAX_CONTENT_BYTES,
    BLOCK_MAX_IDENTITY_CONTENT_BYTES,
    BLOCK_MAX_TXS,
    ZK_PROOF_CHECKS_PER_BLOCK,
} from "@/utilities/constants"

const sender = (i: number) => "0x" + i.toString(16).padStart(64, "0")

function tx(from: number, nonce: number, pad = 0) {
    return {
        hash: `0x${from.toString(16).padStart(4, "0")}${nonce.toString(16).padStart(4, "0")}`,
        content: {
            type: "native",
            from: sender(from),
            from_ed25519_address: sender(from),
            nonce,
            pad: "x".repeat(pad),
        },
    } as any
}

/** `senders` senders with `each` consecutive nonces apiece, in block order. */
function pool(senders: number, each: number, pad = 0) {
    const txs = []
    for (let s = 0; s < senders; s++) {
        for (let n = 1; n <= each; n++) txs.push(tx(s, n, pad))
    }
    return orderDeterministically(txs)
}

function noncesBySender(txs: any[]) {
    const out = new Map<string, number[]>()
    for (const t of txs) {
        const list = out.get(t.content.from) ?? []
        list.push(t.content.nonce)
        out.set(t.content.from, list)
    }
    return out
}

describe("selectBlockTransactions", () => {
    it("takes the whole pool when it fits", () => {
        const txs = pool(10, 5)
        expect(selectBlockTransactions(txs, 50, true)).toEqual(txs)
    })

    it("holds a block to the tx cap and leaves the rest pooled", () => {
        const txs = pool(30, 64)
        const block = selectBlockTransactions(txs, 50, true)
        expect(txs.length).toBeGreaterThan(BLOCK_MAX_TXS)
        expect(block).toHaveLength(BLOCK_MAX_TXS)
        // In pool order, and each sender's share is its lowest nonces.
        expect(block).toEqual(txs.filter(t => block.includes(t)))
        for (const nonces of noncesBySender(block).values()) {
            expect(nonces).toEqual(nonces.map((_, i) => i + 1))
        }
    })

    it("holds a block to the content byte cap", () => {
        const txs = pool(40, 2, 64 * 1024)
        const block = selectBlockTransactions(txs, 50, true)
        const bytes = block.reduce((sum, t) => sum + txContentBytes(t, true), 0)
        expect(bytes).toBeLessThanOrEqual(BLOCK_MAX_CONTENT_BYTES)
        expect(block.length).toBeLessThan(txs.length)
        expect(blockCapsRefusal(block, true)).toBeNull()
        for (const nonces of noncesBySender(block).values()) {
            expect(nonces).toEqual(nonces.map((_, i) => i + 1))
        }
    })

    it("selects the same block whatever order the pool was read in", () => {
        const txs = pool(30, 64)
        const shuffled = orderDeterministically([...txs].reverse())
        expect(selectBlockTransactions(shuffled, 77, true).map(t => t.hash)).toEqual(
            selectBlockTransactions(txs, 77, true).map(t => t.hash),
        )
    })

    it("does not favour low addresses: every sender gets in within a few blocks", () => {
        // Twice as many one-tx senders as a block takes.
        const txs = pool(2 * BLOCK_MAX_TXS, 1)
        const included = new Set<string>()
        for (let height = 1; height <= 20; height++) {
            for (const t of selectBlockTransactions(txs, height, true)) {
                included.add(t.content.from)
            }
        }
        expect(included.size).toBe(2 * BLOCK_MAX_TXS)
        // Not simply the lowest addresses, which pool order would give.
        const first = selectBlockTransactions(txs, 1, true)
        expect(first).not.toEqual(txs.slice(0, BLOCK_MAX_TXS))
    })
})

describe("blockCapsRefusal", () => {
    it("refuses a block over either cap and accepts one within both", () => {
        expect(blockCapsRefusal(pool(1, 10), true)).toBeNull()
        expect(blockCapsRefusal(pool(20, 51), true)).toMatch(/over the block cap/)
        expect(
            blockCapsRefusal(pool(2, 1, 3 * 1024 * 1024), true),
        ).toMatch(/bytes of tx content/)
    })
})

describe("oversizeTxRefusal", () => {
    it("refuses exactly the txs an empty block cannot take", () => {
        const fits = tx(1, 1, BLOCK_MAX_CONTENT_BYTES - 1024)
        const over = tx(1, 1, BLOCK_MAX_CONTENT_BYTES)
        expect(oversizeTxRefusal(fits, true)).toBeNull()
        expect(selectBlockTransactions([fits], 1, true)).toEqual([fits])
        expect(oversizeTxRefusal(over, true)).toMatch(/no block can take it/)
        expect(selectBlockTransactions([over], 1, true)).toEqual([])
    })
})

describe("content no serializer can write", () => {
    it("counts as over any cap instead of throwing", () => {
        let deep: unknown[] = []
        for (let i = 0; i < 100_000; i++) deep = [deep]
        const tx = { content: { type: "native", data: deep } } as any
        expect(txContentBytes(tx, true)).toBe(Number.POSITIVE_INFINITY)
        expect(oversizeTxRefusal(tx, true)).toMatch(/no block can take it/)
        // Each serializer runs into the stack limit (about 1 s each here),
        // four times in all: slower than the default 5 s on CI runners.
    }, 30_000)
})

describe("gasless identity txs in a full block", () => {
    const identity = (from: number, nonce: number) => {
        const t = tx(from, nonce)
        t.content.type = "identity"
        return t
    }

    it("leave the room to paying txs first and take only what is left", () => {
        const caps = { maxTxs: 10, maxContentBytes: Number.MAX_SAFE_INTEGER }
        const free = Array.from({ length: 40 }, (_, i) => identity(1000 + i, 1))
        const paying = Array.from({ length: 8 }, (_, i) => tx(i, 1))
        const picked = selectBlockTransactions(orderDeterministically([...free, ...paying]), 7, false, caps)
        expect(picked).toHaveLength(10)
        expect(picked.filter((t: any) => t.content.type === "native")).toHaveLength(8)
    })

    it("keep a sender's nonces contiguous: a paying tx behind its own identity tx waits with it", () => {
        const caps = { maxTxs: 2, maxContentBytes: Number.MAX_SAFE_INTEGER }
        const mixed = [identity(1, 1), tx(1, 2)]
        const picked = selectBlockTransactions(orderDeterministically([...mixed, tx(2, 1), tx(3, 1)]), 7, false, caps)
        expect(picked.map((t: any) => t.content.from)).not.toContain(sender(1))
    })

    it("are taken as before when the block has room for everything", () => {
        const all = orderDeterministically([identity(1, 1), tx(2, 1)])
        expect(selectBlockTransactions(all, 7, false)).toEqual(all)
    })

    it("take no more than their share of a block that has room for them", () => {
        // 25 identity txs of 60 KB each: 1.5 MB, within the block cap but past the identity share
        const big = (from: number) => {
            const t = identity(from, 1)
            t.content.pad = "x".repeat(60_000)
            return t
        }
        const all = orderDeterministically([...Array.from({ length: 25 }, (_, i) => big(2000 + i)), tx(1, 1), tx(2, 1)])
        const picked = selectBlockTransactions(all, 7, false)
        const identityBytes = picked
            .filter((t: any) => t.content.type === "identity")
            .reduce((sum: number, t: any) => sum + txContentBytes(t, false), 0)
        expect(identityBytes).toBeLessThanOrEqual(BLOCK_MAX_IDENTITY_CONTENT_BYTES)
        expect(picked.filter((t: any) => t.content.type === "identity").length).toBeGreaterThan(10)
        expect(picked.filter((t: any) => t.content.type === "native")).toHaveLength(2)
        expect(blockCapsRefusal(picked, false)).toBeNull()
        expect(blockCapsRefusal(all, false)).toContain("identity")
    })
})

describe("an identity tx larger than the identity share", () => {
    it("is taken alone, so it does not wait in the pool for good", () => {
        const big = (from: number) => {
            const t = tx(from, 1)
            t.content.type = "identity"
            t.content.pad = "x".repeat(BLOCK_MAX_IDENTITY_CONTENT_BYTES + 1000)
            return t
        }
        const all = orderDeterministically([big(1), big(2), tx(3, 1)])
        const picked = selectBlockTransactions(all, 5, false)
        expect(picked.filter((t: any) => t.content.type === "identity")).toHaveLength(1)
        expect(blockCapsRefusal(picked, false)).toBeNull()
        expect(blockCapsRefusal(all, false)).toContain("identity")
    })
})

describe("ZK attestations in a block", () => {
    const attestation = (from: number) => {
        const t = tx(from, 1)
        t.content.type = "identity"
        t.content.data = ["identity", { method: "zk_attestationadd", payload: [] }]
        return t
    }

    it("are taken up to the proof checks apply runs, the rest left pooled", () => {
        const all = orderDeterministically([...Array.from({ length: 11 }, (_, i) => attestation(3000 + i)), tx(1, 1)])
        const picked = selectBlockTransactions(all, 9, false)
        expect(picked.filter((t: any) => t.content.data?.[1]?.method === "zk_attestationadd")).toHaveLength(
            ZK_PROOF_CHECKS_PER_BLOCK,
        )
        expect(picked.filter((t: any) => t.content.type === "native")).toHaveLength(1)
        expect(blockCapsRefusal(picked, false)).toBeNull()
        expect(blockCapsRefusal(all, false)).toContain("ZK attestations")
    })
})
