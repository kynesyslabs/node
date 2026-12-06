import { Mutex } from "async-mutex"

import GCR from "@/libs/blockchain/gcr/gcr"
import Mempool from "@/libs/blockchain/mempool"
import { getSharedState } from "@/utilities/sharedState"
import { MEMPOOL_MAX_NONCE_AHEAD } from "@/utilities/constants"

const lock = new Mutex()

/**
 * The nonce for a transaction this node signs that spends none: a points
 * award or a stored message. Admission refuses one at or below the node's
 * account nonce, and the node's own spending transactions (a stake, a vote)
 * need the MEMPOOL_MAX_NONCE_AHEAD numbers past it, so it takes the first
 * number past that window and past every nonce the node has pending.
 */
export async function nextNodeTxNonce(): Promise<number> {
    const self = getSharedState.publicKeyHex
    if (!self) throw new Error("Node public key not available")
    const [account, pending] = await Promise.all([
        GCR.getAccountNonce(self),
        Mempool.highestPendingNonce(self),
    ])
    return Math.max(account + MEMPOOL_MAX_NONCE_AHEAD, pending) + 1
}

/**
 * Runs `build` with the next node nonce. One at a time, so two node-signed
 * transactions pooled back to back do not take the same number: `build`
 * must pool its transaction before it returns.
 */
export function withNodeTxNonce<T>(build: (nonce: number) => Promise<T>): Promise<T> {
    return lock.runExclusive(async () => build(await nextNodeTxNonce()))
}
