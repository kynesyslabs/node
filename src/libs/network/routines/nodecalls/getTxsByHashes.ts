import Mempool from "@/libs/blockchain/mempool"
import { pageReplyBytes } from "@/libs/blockchain/readPage"
import { getSharedState } from "@/utilities/sharedState"
import { RPCResponse } from "@kynesyslabs/demosdk/types"
import { handleError } from "src/errors"
import Chain from "src/libs/blockchain/chain"
import { heldRoundTxs } from "src/libs/consensus/v2/routines/roundTxs"
import log from "src/utilities/logger"
import {
    TX_REPLY_MAX_BYTES,
    TX_REPLY_ROW_OVERHEAD_BYTES,
} from "src/utilities/constants"

/**
 * Running byte count of one reply. The first row is always taken so a reply
 * makes progress; after that a row that would pass the limit fills it.
 */
class ReplyBudget {
    private used = 0
    private taken = 0
    full = false

    constructor(private readonly limit: number) {}

    take(bytes: number): boolean {
        if (this.full) return false
        const cost = bytes + TX_REPLY_ROW_OVERHEAD_BYTES
        if (this.taken > 0 && this.used + cost > this.limit) {
            this.full = true
            return false
        }
        this.used += cost
        this.taken++
        return true
    }
}

/** Serialised size of an in-memory row (pool or held round tx). */
function rowBytes(tx: unknown): number {
    try {
        return Buffer.byteLength(
            JSON.stringify(tx, (_key, value) =>
                typeof value === "bigint" ? value.toString() : value,
            ) ?? "",
        )
    } catch {
        return TX_REPLY_MAX_BYTES
    }
}

interface InterfaceGetTxsByHashesData {
    hashes: string[]
}

export default async function getTxsByHashes(
    data: InterfaceGetTxsByHashesData,
): Promise<RPCResponse> {
    // Validate input
    if (!data.hashes || !Array.isArray(data.hashes)) {
        return {
            result: 400,
            response: [],
            extra: "Error: Invalid hashes parameter - must be an array",
            require_reply: false,
        }
    }

    if (data.hashes.length === 0) {
        return {
            result: 200,
            response: [],
            extra: "",
            require_reply: false,
        }
    }

    log.info(
        `[NETWORK] Received getTxsByHashes request for ${data.hashes.length} transactions`,
    )

    try {
        const hashes = [
            ...new Set(
                data.hashes
                    .slice(0, getSharedState.batchSyncTxLimit)
                    .filter((hash): hash is string => typeof hash === "string"),
            ),
        ]
        const budget = new ReplyBudget(pageReplyBytes(TX_REPLY_MAX_BYTES))

        // Sizes come from the database first, so rows past the budget are
        // never loaded into this process.
        const sizes = await Chain.getTransactionSizes(hashes)
        const fitting: string[] = []
        for (const hash of hashes) {
            const bytes = sizes.get(hash)
            if (bytes === undefined) continue
            if (!budget.take(bytes)) break
            fitting.push(hash)
        }
        const transactions: Array<Record<string, any>> =
            fitting.length > 0
                ? await Chain.getTransactionsFromHashes(fitting)
                : []

        const toGet = new Set(hashes.filter(hash => !sizes.has(hash)))
        if (toGet.size > 0 && !budget.full) {
            // NOTE: If peer tries to fetch transactions for a block not
            // finalized by this peer yet,
            // (because block is broadcasted right after voting,
            // and it's possible that this peer might be slow)
            // the block txs will not be in the transactions table yet,
            // fetch them from the mempool.
            // In practice two readers can use these: the commitLock rebuild
            // (candidate.ts) and, under releasedTxSet, a member fetching the
            // rows of the list the secretary released. Block sync (Sync.ts)
            // cannot: it rejects a tx whose blockNumber differs from the
            // block's number, and this stamp is this node's own last height,
            // not that block's.
            // blockNumber is this node's last applied height. It is not an
            // inclusion claim: `pending: true` tells readers these are
            // unconfirmed. Peers do read it: Sync compares it with the block's
            // number, and Mempool.receive requires an integer and stores its
            // own round instead. Do not change it without a protocol review.
            // Stored txs carry no such key.
            // The rows a running round holds for its lists are served from
            // memory, so a member forging the released list gets them from
            // us whatever our pool has given up since the list was made.
            const held = heldRoundTxs(Array.from(toGet))
            for (const tx of held) {
                toGet.delete(tx.hash)
            }
            const pooled =
                toGet.size > 0
                    ? await Mempool.getTransactionsByHashes(Array.from(toGet))
                    : []
            const missing = [...(held as unknown as typeof pooled), ...pooled]
            for (const tx of missing) {
                if (!budget.take(rowBytes(tx))) break
                transactions.push({
                    ...tx,
                    blockNumber: getSharedState.lastBlockNumber,
                    pending: true,
                })
            }
        }
        const extra = budget.full ? { truncated: true } : ""

        if (transactions.length > 0) {
            return {
                result: 200,
                response: transactions,
                require_reply: false,
                extra,
            }
        }

        return {
            result: 404,
            response: [],
            extra: "No transactions found for provided hashes",
            require_reply: false,
        }
    } catch (error) {
        handleError(error, "NETWORK", { source: "getTxsByHashes" })
        return {
            result: 500,
            response: [],
            extra: `Error: ${
                error instanceof Error ? error.message : "Unknown error"
            }`,
            require_reply: false,
        }
    }
}
