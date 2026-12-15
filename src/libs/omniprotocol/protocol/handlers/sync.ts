import { OmniHandler, type ReceiveContext } from "../../types/message"
import { decodeJsonRequest } from "../../serialization/jsonEnvelope"
import {
    decodeBlockHashRequest,
    decodeBlockSyncRequest,
    decodeBlocksRequest,
    decodeMempoolMergeRequest,
    decodeMempoolSyncRequest,
    decodeTransactionHashRequest,
    encodeBlockResponse,
    encodeBlockSyncResponse,
    encodeBlocksResponse,
    encodeBlockMetadata,
    encodeMempoolResponse,
    encodeMempoolSyncResponse,
    BlockEntryPayload,
} from "../../serialization/sync"
import {
    decodeTransaction,
    encodeTransaction,
    encodeTransactionEnvelope,
} from "../../serialization/transaction"
import { errorResponse, encodeResponse } from "./utils"
import { CLIENT_JSON_LIMITS, parseBoundedJson } from "@/libs/network/boundedJson"

export const handleGetMempool: OmniHandler<Buffer> = async ({ context }) => {
    const { default: mempoolModule } =
        await import("src/libs/blockchain/mempool")

    // The opcode needs no auth, so only a proven validator identity reads
    // the whole pool; anyone else gets the public page.
    let wholePool = false
    if (context?.isAuthenticated && context.peerIdentity) {
        const { isMergePeerEligible } = await import(
            "src/libs/consensus/mergePeerEligibility"
        )
        wholePool = await isMergePeerEligible(context.peerIdentity)
    }
    let mempool: Awaited<ReturnType<typeof mempoolModule.getMempool>>
    if (wholePool) {
        mempool = await mempoolModule.getMempool()
    } else {
        const { MEMPOOL_PUBLIC_PAGE_MAX } = await import(
            "src/utilities/constants"
        )
        // Under the per-caller page limit and byte cap of the HTTP readers.
        const page = await readPage(context, () =>
            mempoolModule.getMempoolPage(0, MEMPOOL_PUBLIC_PAGE_MAX),
        )
        if (!page) return encodeMempoolResponse({ status: 429, transactions: [] })
        mempool = page.txs
    }

    const serializedTransactions = mempool.map(tx => encodeTransaction(tx))

    return encodeMempoolResponse({
        status: 200,
        transactions: serializedTransactions,
    })
}

export const handleMempoolSync: OmniHandler<Buffer> = async ({
    message,
    context,
}) => {
    if (message.payload && message.payload.length > 0) {
        decodeMempoolSyncRequest(message.payload)
    }

    const { default: mempoolModule } =
        await import("src/libs/blockchain/mempool")
    const { default: hashing } = await import("src/libs/crypto/hashing")

    // Same rule as GET_MEMPOOL: only a proven validator identity reads
    // the whole pool; anyone else gets the public page.
    let wholePool = false
    if (context?.isAuthenticated && context.peerIdentity) {
        const { isMergePeerEligible } = await import(
            "src/libs/consensus/mergePeerEligibility"
        )
        wholePool = await isMergePeerEligible(context.peerIdentity)
    }
    let mempool: Awaited<ReturnType<typeof mempoolModule.getMempool>>
    if (wholePool) {
        mempool = await mempoolModule.getMempool()
    } else {
        const { MEMPOOL_PUBLIC_PAGE_MAX } = await import(
            "src/utilities/constants"
        )
        const page = await readPage(context, () =>
            mempoolModule.getMempoolPage(0, MEMPOOL_PUBLIC_PAGE_MAX),
        )
        if (!page) {
            return encodeMempoolSyncResponse({
                status: 429,
                txCount: 0,
                mempoolHash: Buffer.alloc(32),
                transactionHashes: [],
            })
        }
        mempool = page.txs
    }

    const transactionHashesHex = mempool
        .map(tx => (typeof tx.hash === "string" ? tx.hash : ""))
        .filter(Boolean)
        .map(hash => hash.replace(/^0x/, ""))

    const mempoolHashHex = hashing.sha256(JSON.stringify(transactionHashesHex))

    const transactionBuffers = transactionHashesHex.map(hash =>
        Buffer.from(hash, "hex"),
    )

    return encodeMempoolSyncResponse({
        status: 200,
        txCount: mempool.length,
        mempoolHash: Buffer.from(mempoolHashHex, "hex"),
        transactionHashes: transactionBuffers,
    })
}

interface GetBlockByNumberRequest {
    blockNumber: number
}

function toBlockEntry(block: any): BlockEntryPayload {
    const timestamp =
        typeof block?.content?.timestamp === "number"
            ? block.content.timestamp
            : typeof block?.timestamp === "number"
              ? block.timestamp
              : 0

    return {
        blockNumber: BigInt(block?.number ?? 0),
        blockHash: block?.hash ?? "",
        timestamp: BigInt(timestamp),
        metadata: encodeBlockMetadata({
            previousHash: block?.content?.previousHash ?? "",
            proposer: block?.proposer ?? "",
            nextProposer: block?.next_proposer ?? "",
            status: block?.status ?? "",
            transactionHashes: Array.isArray(
                block?.content?.ordered_transactions,
            )
                ? block.content.ordered_transactions.map((tx: unknown) =>
                      String(tx),
                  )
                : [],
        }),
    }
}

export const handleGetBlockByNumber: OmniHandler<Buffer> = async ({
    message,
}) => {
    if (!message.payload || message.payload.length === 0) {
        return encodeResponse(
            errorResponse(400, "Missing payload for getBlockByNumber"),
        )
    }

    const payload = decodeJsonRequest<GetBlockByNumberRequest>(message.payload)

    if (!payload?.blockNumber && payload?.blockNumber !== 0) {
        return encodeResponse(
            errorResponse(400, "blockNumber is required in payload"),
        )
    }

    const { default: getBlockByNumber } =
        await import("src/libs/network/routines/nodecalls/getBlockByNumber")

    const response = await getBlockByNumber({
        blockNumber: payload.blockNumber,
    })

    const blockData = (response.response ?? {}) as {
        number?: number
        hash?: string
        content?: { timestamp?: number }
    }

    return encodeBlockResponse({
        status: response.result,
        block: toBlockEntry(blockData),
    })
}

export const handleBlockSync: OmniHandler<Buffer> = async ({ message, context }) => {
    if (!message.payload || message.payload.length === 0) {
        return encodeBlockSyncResponse({ status: 400, blocks: [] })
    }

    const request = decodeBlockSyncRequest(message.payload)
    const { default: chain } = await import("src/libs/blockchain/chain")

    const start = Number(request.startBlock)
    const end = Number(request.endBlock)
    const max =
        request.maxBlocks === 0 ? Number.MAX_SAFE_INTEGER : request.maxBlocks

    const range = end >= start ? end - start + 1 : 0
    const limit = Math.min(Math.max(range, 0) || max, max)

    if (limit <= 0) {
        return encodeBlockSyncResponse({ status: 400, blocks: [] })
    }

    const blocks = await readPage(context, () => chain.getBlocks(start, limit))
    if (blocks === null) {
        return encodeBlockSyncResponse({ status: 503, blocks: [] })
    }

    return encodeBlockSyncResponse({
        status: blocks.length > 0 ? 200 : 404,
        blocks: blocks.map(toBlockEntry),
    })
}

/**
 * A block page under the same per-caller limit as the HTTP readers; null
 * when the caller already has its pages in flight.
 */
async function readPage<T>(
    context: ReceiveContext,
    read: () => Promise<T>,
): Promise<T | null> {
    const { pageReads } = await import(
        "src/libs/network/routines/nodecalls/inFlightCap"
    )
    const { runPublicRead, trustedCallerKey } = await import("src/libs/network/publicReadCap")
    const sender = context.isAuthenticated ? context.peerIdentity ?? "" : ""
    let value: T | null = null
    // The public read budget first, as for the HTTP and node-call readers.
    const answer = await runPublicRead(sender, context.remoteAddress, async () =>
        pageReads.run(await trustedCallerKey(sender, context.remoteAddress), async () => {
            value = await read()
            return { result: 200, response: null, require_reply: false, extra: null }
        }),
    )
    return answer.result === 200 ? value : null
}

export const handleGetBlocks: OmniHandler<Buffer> = async ({ message, context }) => {
    if (!message.payload || message.payload.length === 0) {
        return encodeBlocksResponse({ status: 400, blocks: [] })
    }

    const request = decodeBlocksRequest(message.payload)
    const { default: chain } = await import("src/libs/blockchain/chain")

    const startParam =
        request.startBlock === BigInt(0) ? "latest" : Number(request.startBlock)
    const limit = request.limit === 0 ? 1 : request.limit

    const blocks = await readPage(context, () =>
        chain.getBlocks(startParam as any, limit),
    )
    if (blocks === null) {
        return encodeBlocksResponse({ status: 503, blocks: [] })
    }

    return encodeBlocksResponse({
        status: blocks.length > 0 ? 200 : 404,
        blocks: blocks.map(toBlockEntry),
    })
}

export const handleGetBlockByHash: OmniHandler<Buffer> = async ({
    message,
}) => {
    if (!message.payload || message.payload.length === 0) {
        return encodeBlockResponse({
            status: 400,
            block: toBlockEntry({}),
        })
    }

    const request = decodeBlockHashRequest(message.payload)
    const { default: chain } = await import("src/libs/blockchain/chain")

    const block = await chain.getBlockByHash(
        `0x${request.hash.toString("hex")}`,
    )
    if (!block) {
        return encodeBlockResponse({
            status: 404,
            block: toBlockEntry({}),
        })
    }

    return encodeBlockResponse({
        status: 200,
        block: toBlockEntry(block),
    })
}

export const handleGetTxByHash: OmniHandler<Buffer> = async ({ message }) => {
    if (!message.payload || message.payload.length === 0) {
        return encodeTransactionEnvelope({
            status: 400,
            transaction: Buffer.alloc(0),
        })
    }

    const request = decodeTransactionHashRequest(message.payload)
    const { default: chain } = await import("src/libs/blockchain/chain")

    const tx = await chain.getTxByHash(`0x${request.hash.toString("hex")}`)

    if (!tx) {
        return encodeTransactionEnvelope({
            status: 404,
            transaction: Buffer.alloc(0),
        })
    }

    return encodeTransactionEnvelope({
        status: 200,
        transaction: encodeTransaction(tx),
    })
}

export const handleMempoolMerge: OmniHandler<Buffer> = async ({
    message,
    context,
}) => {
    if (!message.payload || message.payload.length === 0) {
        return encodeMempoolResponse({ status: 400, transactions: [] })
    }

    // Merging admits txs without the nonce, balance and fee checks of a
    // submit, so it is for the validators shard selection would admit.
    const { isMergePeerEligible } = await import(
        "src/libs/consensus/mergePeerEligibility"
    )
    if (!(await isMergePeerEligible(context.peerIdentity ?? ""))) {
        return encodeMempoolResponse({ status: 401, transactions: [] })
    }

    // Spent on the frame as received, before anything in it is decoded, and
    // kept when it fails to decode
    const { chargeMerge, reserveMergeBytes } = await import("src/libs/network/mergeBudget")
    const sender = context.peerIdentity ?? ""
    if (reserveMergeBytes(sender, message.payload.length)) {
        return encodeMempoolResponse({ status: 429, transactions: [] })
    }

    const request = decodeMempoolMergeRequest(message.payload)

    // Senders split their pool into requests of at most the pool cap, so a
    // longer list is not from an honest node.
    const { getMempoolLimits } = await import(
        "src/libs/blockchain/mempoolLimits"
    )
    if (request.transactions.length > getMempoolLimits().maxTxs) {
        return encodeMempoolResponse({ status: 400, transactions: [] })
    }

    const transactions = request.transactions.map(buffer => {
        const text = buffer.toString("utf8").trim()
        if (text.startsWith("{")) {
            try {
                return parseBoundedJson(text, CLIENT_JSON_LIMITS)
            } catch {
                return null
            }
        }

        try {
            return decodeTransaction(buffer).raw
        } catch {
            return null
        }
    })

    if (transactions.includes(null)) {
        return encodeMempoolResponse({ status: 400, transactions: [] })
    }

    // The same budget as the HTTP merge: the txs as decoded, past the bytes
    // the frame already spent
    if (chargeMerge(sender, transactions, message.payload.length)) {
        return encodeMempoolResponse({ status: 429, transactions: [] })
    }

    const { default: mempoolModule } =
        await import("src/libs/blockchain/mempool")
    const { inPeerMergeQueue } = await import("src/libs/network/mergeBudget")
    const queued = await inPeerMergeQueue(sender, () =>
        mempoolModule.receive(transactions as any, true, { mergePeer: context.peerIdentity }),
    )
    if (queued === null) return encodeMempoolResponse({ status: 429, transactions: [] })
    const result = queued.value

    // One merge request's worth of our pool, as the HTTP merge answers; the
    // rest reaches the peer through our own requests to it.
    const { capMergeReply } = await import("src/libs/blockchain/mempoolLimits")
    const serializedResponse = capMergeReply(result.mempool ?? []).map(tx =>
        encodeTransaction(tx),
    )

    return encodeMempoolResponse({
        status: result.success ? 200 : 400,
        transactions: serializedResponse,
    })
}
