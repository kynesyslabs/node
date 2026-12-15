/**
 * Under `tlsnRefusalAccounting` a forged block leaves pooled each TLSN tx its
 * presentation grant does not cover (it would only fail and pay) and every
 * later tx of that sender, so a released list never names more stores than a
 * block checks, and a member rebuilding it never meets more unseen stores
 * than its list budget checks.
 */

import { beforeEach, describe, expect, it, jest, mock } from "bun:test"

mock.module("src/utilities/logger", () => ({
    __esModule: true,
    default: { debug() {}, info() {}, warning() {}, warn() {}, error() {}, only() {}, custom() {} },
}))
mock.module("src/utilities/sharedState", () => ({ getSharedState: { lastBlockNumber: 100 } }))

let accountNonces: Record<string, number> = {}
mock.module("src/libs/blockchain/gcr/gcr", () => ({
    __esModule: true,
    default: { getAccountNonces: jest.fn(async () => ({ ...accountNonces })) },
}))

const active = new Set<string>()
mock.module("@/forks/forkGates", () => ({ isForkActive: (name: string) => active.has(name) }))

// One presentation per TLSN tx; the block grants GRANTED of them, in sender order.
const GRANTED = 2
const needs = (tx: any) => (tx.content.type === "tlsnStoreLike" ? 1 : 0)
mock.module("@/libs/blockchain/gcr/tlsnTransitions", () => ({
    presentationsOf: needs,
    grantPresentationChecks: (txs: any[]) =>
        new Map(txs.filter(needs).slice(0, GRANTED).map(tx => [tx.hash, { used: 0, limit: 1 }])),
}))

const { judgeBlockTransactions } = await import("./blockTransactions")
const { orderDeterministically } = await import("./deterministicOrder")

const account = (i: number) => "0x" + i.toString(16).padStart(64, "0")

function tx(from: number, nonce: number, type = "native") {
    return {
        hash: `0x${from.toString(16).padStart(4, "0")}${nonce.toString(16).padStart(4, "0")}`,
        status: "pending",
        reference_block: 100,
        content: {
            type,
            from: account(from),
            from_ed25519_address: account(from),
            nonce,
            gcr_edits: [{ type: "nonce", account: account(from) }],
            reference_block: 100,
        },
    } as any
}

const forge = (pool: any[]) =>
    judgeBlockTransactions(orderDeterministically(pool), 101, {
        capped: true,
        osDenominationActive: true,
    })

describe("TLSN txs a forged block's presentation grant does not cover", () => {
    beforeEach(() => {
        accountNonces = { [account(1)]: 0, [account(2)]: 0, [account(3)]: 0, [account(4)]: 0 }
        active.clear()
        active.add("blockCaps")
    })

    const pool = () => [
        tx(1, 1, "tlsnStoreLike"),
        tx(2, 1, "tlsnStoreLike"),
        tx(3, 1, "tlsnStoreLike"),
        tx(3, 2),
        tx(4, 1),
    ]

    it("are left pooled, with every later tx of their sender, under the fork", async () => {
        active.add("tlsnRefusalAccounting")
        active.add("tlsnProofBudget")
        const block = await forge(pool())
        expect(block.txs.map(t => t.hash).sort()).toEqual(
            [tx(1, 1).hash, tx(2, 1).hash, tx(4, 1).hash].sort(),
        )
        // Left pooled, not failed: they come back in a later block.
        expect(block.failedTxs).toEqual([])
    })

    it("are forged as before while the fork or the presentation budget is dormant", async () => {
        active.add("tlsnProofBudget")
        expect((await forge(pool())).txs).toHaveLength(5)
        active.delete("tlsnProofBudget")
        active.add("tlsnRefusalAccounting")
        expect((await forge(pool())).txs).toHaveLength(5)
    })

    it("leave nothing out when the grant covers every TLSN tx", async () => {
        active.add("tlsnRefusalAccounting")
        active.add("tlsnProofBudget")
        const block = await forge([tx(1, 1, "tlsnStoreLike"), tx(4, 1), tx(4, 2)])
        expect(block.txs).toHaveLength(3)
    })
})
