/**
 * Node-signed transactions that spend no nonce (points awards, stored
 * messages) used a fixed 1 or a counter reset to 0 at start, which the pool
 * refuses once the node's account nonce is above it (#1299, #1292).
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test"

import { getSharedState } from "@/utilities/sharedState"
import { MEMPOOL_MAX_NONCE_AHEAD } from "@/utilities/constants"

const { default: GCR } = await import("./gcr/gcr")
const { default: Mempool } = await import("./mempool")
const { nextNodeTxNonce, withNodeTxNonce } = await import("./nodeTxNonce")

const NODE = "0x" + "5d".repeat(32)
const ownKey = Object.getOwnPropertyDescriptor(getSharedState, "publicKeyHex")
const original = { account: GCR.getAccountNonce, pending: (Mempool as any).highestPendingNonce }

let accountNonce = 0
let pending: number[] = []

beforeEach(() => {
    Object.defineProperty(getSharedState, "publicKeyHex", { get: () => NODE, configurable: true })
    accountNonce = 0
    pending = []
    ;(GCR as any).getAccountNonce = async () => accountNonce
    ;(Mempool as any).highestPendingNonce = async () => (pending.length ? Math.max(...pending) : 0)
})

afterEach(() => {
    if (ownKey) Object.defineProperty(getSharedState, "publicKeyHex", ownKey)
    else delete (getSharedState as any).publicKeyHex
    ;(GCR as any).getAccountNonce = original.account
    ;(Mempool as any).highestPendingNonce = original.pending
})

describe("nextNodeTxNonce", () => {
    it("is above the account nonce after the node has sent transactions", async () => {
        accountNonce = 3
        expect(await nextNodeTxNonce()).toBeGreaterThan(3)
    })

    it("leaves the node's spending window free, so its own stake or vote is not refused as a duplicate", async () => {
        accountNonce = 3
        expect(await nextNodeTxNonce()).toBe(3 + MEMPOOL_MAX_NONCE_AHEAD + 1)
    })

    it("goes past every nonce the node has pending", async () => {
        accountNonce = 3
        pending = [4, 40]
        expect(await nextNodeTxNonce()).toBe(41)
    })

    it("starts from the account again after a restart, with no counter to reset", async () => {
        accountNonce = 7
        const first = await nextNodeTxNonce()
        accountNonce = 7
        expect(await nextNodeTxNonce()).toBe(first)
    })
})

describe("withNodeTxNonce", () => {
    it("hands out distinct nonces to concurrent callers that pool before returning", async () => {
        accountNonce = 1
        const pool = async (nonce: number) => {
            await new Promise(r => setTimeout(r, 5))
            pending.push(nonce)
            return nonce
        }
        const got = await Promise.all([withNodeTxNonce(pool), withNodeTxNonce(pool), withNodeTxNonce(pool)])
        expect(new Set(got).size).toBe(3)
        expect(got).toEqual([18, 19, 20])
    })
})
