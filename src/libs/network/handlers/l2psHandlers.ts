import { getSharedState } from "src/utilities/sharedState"
import L2PSMempool, { L2PS_STATUS } from "../../blockchain/l2ps_mempool"
import log from "src/utilities/logger"
import { sanitizeForLog } from "src/utilities/logSafe"
import { canonicalizeKey } from "@/features/l2ps-messaging/keys"
import type { NodeCallHandler } from "./types"
import type { L2PSTransaction } from "@/model/entities/L2PSTransactions"
import { resolveHistoryEntry, subnetDecryptor } from "@/libs/l2ps/historyPayload"
import {
    historyAuthMessageV2,
    MAX_HISTORY_AUTH_MESSAGE_BYTES,
    readPageValue,
    type HistoryPageParams,
} from "@/libs/l2ps/historyAuth"
import { isRefusal, parseHistoryRequest } from "@/libs/l2ps/historyRequest"
import { L2PS_GATE_REFUSAL, l2psOff } from "@/forks/l2psGate"
import { L2PS_UID_MAX_LENGTH } from "@/libs/l2ps/settlement/encoding"
import { READ_PAGE_MAX_BYTES, TX_REPLY_ROW_OVERHEAD_BYTES } from "src/utilities/constants"
import { pageReplyBytes } from "src/libs/blockchain/readPage"
import { l2psHistoryReads } from "../routines/nodecalls/inFlightCap"
import { verifyEd25519Native } from "src/libs/crypto/ed25519Native"

const HISTORY_READ_BATCH = 32

/** Count the serialized rows with room for the response envelope and row separators. */
class HistoryReplyBudget {
    private used: number

    constructor(header: unknown) {
        this.used = Buffer.byteLength(JSON.stringify(header)) + 4096
    }

    private readonly max = pageReplyBytes(READ_PAGE_MAX_BYTES)

    get fits(): boolean {
        return this.used <= this.max
    }

    take(row: unknown): boolean {
        const cost = Buffer.byteLength(JSON.stringify(row)) + TX_REPLY_ROW_OVERHEAD_BYTES
        if (this.used + cost > this.max) return false
        this.used += cost
        return true
    }
}

const historyAuthHint = (data: any) => ({
    messageV2:
        "Set signatureVersion to 2 and sign 'getL2PSHistory/2:{l2psUid}:{address}:{timestamp}:{host}:{limit}:{offset}:{since}'. host is the node's ed25519 address (the identity /info reports), which is always accepted, or its advertised hostname. limit, offset and since are the applied page values (defaults 100, 0, 0)",
    message: "Sign the message 'getL2PSHistory:{l2psUid}:{address}:{timestamp}' with your wallet (legacy)",
    example: `getL2PSHistory:${data.l2psUid}:${data.address}:${Date.now()}`,
})

/** `l2ps_transactions.id` is a 32-bit serial: a cursor above this is not a row id the table can compare. */
export const MAX_ROW_CURSOR = 2_147_483_647
/** The latest instant a JS Date, and so a millisecond timestamp the node issues, can name. */
export const MAX_EPOCH_MS = 8.64e15

/**
 * A number or numeric string as a whole number in [0, max]. Something that is
 * not a number at all reads as 0, like an omitted field; a number outside the
 * bound is null, because clamping it would hide that the peer's cursor is not
 * one this node issued.
 */
function boundedWhole(raw: unknown, max: number): number | null {
    const value = readPageValue(raw)
    if (value === undefined) return 0
    const whole = Math.floor(value)
    return whole < 0 || whole > max ? null : whole
}

/**
 * What an authenticated account history read answers with on success.
 *
 * A page may hold fewer than `limit` rows. When `hasMore` is true, clients
 * must use `nextOffset`, which also advances past oversized rows.
 *
 * `decryption` says whether this node holds a key for the subnet. When it is
 * "unavailable" every row's `content` and `execution_message` is null because
 * the node cannot read them, not because the rows failed to decrypt; the
 * ciphertext in `encrypted_payload` is still returned for the member to read.
 */
export interface L2PSAccountHistoryResponse {
    l2psUid: string
    address: string
    authenticated: true
    decryption: "available" | "unavailable"
    transactions: Array<{
        hash: string
        encrypted_hash: string | null
        l1_batch_hash: string | null
        type: string
        from: string
        to: string
        amount: string
        status: string
        timestamp: string
        l1_block_number: number | null
        execution_message: string | null
        content: Record<string, any> | null
        encrypted_payload: Record<string, any> | null
    }>
    count: number
    unrecoverable: number
    hasMore: boolean
    nextOffset: number
}

/** Verifies an ed25519 signature over a bounded history message given as hex, with or without a 0x prefix. */
export async function verifyHistorySignature(
    message: string,
    signature: string,
    address: string,
): Promise<boolean> {
    if (Buffer.byteLength(message, "utf8") > MAX_HISTORY_AUTH_MESSAGE_BYTES) {
        return false
    }
    const bytes = (hex: unknown, length: number): Buffer | null => {
        if (typeof hex !== "string") return null
        const bare = hex.startsWith("0x") ? hex.slice(2) : hex
        return bare.length === length * 2 && /^[0-9a-fA-F]+$/.test(bare) ? Buffer.from(bare, "hex") : null
    }
    const sig = bytes(signature, 64)
    const key = bytes(address, 32)
    if (!sig || !key) return false
    // Native verify: any caller can send these, and the pure-JS one holds
    // the main thread for milliseconds a request.
    return verifyEd25519Native(Buffer.from(message, "utf8"), sig, key)
}

/**
 * The string the caller signed. The subnet is part of it: without that one
 * signature would authorize a read of any subnet this node serves, and
 * anything able to relay the request could repoint it and still present a
 * signature that verifies. The legacy form leaves the host and the page
 * parameters unsigned and is kept only so existing clients keep working.
 */
function signedHistoryMessage(
    data: Record<string, any>,
    isV2: boolean,
    page: HistoryPageParams,
    timestamp: string,
): string {
    return isV2
        ? historyAuthMessageV2(data.l2psUid, data.address, timestamp, data.host, page)
        : `getL2PSHistory:${data.l2psUid}:${data.address}:${timestamp}`
}

/**
 * Rows are stored under the sender's own spelling of an address, and instant
 * messages under the canonical one, so a lookup by the spelling the caller
 * happened to sign with misses the rest. The signature was already checked
 * over the raw form.
 */
function accountKeyForms(address: string): string[] {
    const canonical = canonicalizeKey(address)
    return [...new Set([address, canonical, `0x${canonical}`])]
}

function historyRow(
    tx: L2PSTransaction,
    entry: { message: string | null; content: Record<string, any> | null },
): L2PSAccountHistoryResponse["transactions"][number] {
    return {
        hash: tx.hash,
        encrypted_hash: tx.encrypted_hash,
        l1_batch_hash: tx.l1_batch_hash,
        type: tx.type,
        from: tx.from_address,
        to: tx.to_address,
        amount: tx.amount?.toString() || "0",
        status: tx.status,
        timestamp: tx.timestamp?.toString() || "0",
        l1_block_number: tx.l1_block_number,
        execution_message: entry.message,
        content: entry.content,
        // The stored ciphertext, as the unauthenticated subnet listing already
        // serves it. A member holding the subnet key decrypts it locally and
        // verifies the hash, instead of trusting a plaintext this node would
        // hand back.
        encrypted_payload: tx.encrypted_payload ?? null,
    }
}

/** A settlement cannot name a longer uid, so no L2PS nonce is stored under one. */
const MAX_L2PS_UID_LENGTH = L2PS_UID_MAX_LENGTH
const ACCOUNT_HEX = /^(0x)?[0-9a-fA-F]{64}$/

const handlers: Record<string, NodeCallHandler> = {
    /**
     * The account's L2PS nonce in a subnet: the last settled private transfer
     * nonce there, so the next transfer signs this + 1. Consensus state, the
     * same on every node, so a client need not ask a member of the subnet.
     */
    getL2PSNonce: async (data, response) => {
        const l2psUid = data?.l2psUid
        const address = data?.address
        if (
            typeof l2psUid !== "string" ||
            l2psUid.length === 0 ||
            l2psUid.length > MAX_L2PS_UID_LENGTH ||
            l2psUid.includes(":")
        ) {
            response.result = 400
            response.response = "No valid L2PS UID specified"
            return response
        }
        if (typeof address !== "string" || !ACCOUNT_HEX.test(address)) {
            response.result = 400
            response.response = "No valid address specified: expected 64 hex characters"
            return response
        }
        const account = `0x${address.replace(/^0x/, "").toLowerCase()}`
        try {
            // Loaded here: the database model is not needed by the other handlers.
            const { readL2PSNonce } = await import("@/libs/l2ps/settlement/tipState")
            response.result = 200
            response.response = await readL2PSNonce(account, l2psUid)
        } catch (error) {
            log.error("[L2PS] Failed to read an L2PS nonce:", error)
            response.result = 500
            response.response = "Failed to read the L2PS nonce"
        }
        return response
    },

    getL2PSParticipationById: async (data, response) => {
        log.debug("[L2PS] Received L2PS participation query")
        if (!data.l2psUid || typeof data.l2psUid !== "string") {
            response.result = 400
            response.response = "No L2PS UID specified"
            return response
        }
        try {
            const joinedUIDs = getSharedState.l2psJoinedUids || []
            const isParticipating = joinedUIDs.includes(data.l2psUid)

            response.result = 200
            response.response = {
                participating: isParticipating,
                l2psUid: data.l2psUid,
                nodeIdentity: getSharedState.publicKeyHex,
            }

            log.debug(`[L2PS] Participation query for ${data.l2psUid}: ${isParticipating}`)
        } catch (error) {
            log.error("[L2PS] Error checking L2PS participation:", error)
            response.result = 500
            response.response = "Internal error checking L2PS participation"
        }
        return response
    },

    getL2PSMempoolInfo: async (data, response) => {
        log.debug("[L2PS] Received L2PS mempool info request")
        if (!data.l2psUid || typeof data.l2psUid !== "string") {
            response.result = 400
            response.response = "No L2PS UID specified"
            return response
        }

        try {
            const summary = await L2PSMempool.getSummaryByUIDAndStatus(data.l2psUid, L2PS_STATUS.EXECUTED)

            response.result = 200
            response.response = {
                l2psUid: data.l2psUid,
                transactionCount: summary.count,
                lastTimestamp: summary.newestTimestamp ?? 0,
                oldestTimestamp: summary.oldestTimestamp ?? 0,
            }
        } catch (error) {
            log.error("[L2PS] Failed to get mempool info:", error)
            response.result = 500
            response.response = "Failed to get L2PS mempool info"
            // The cause is in the log; the caller is not told what the
            // database or the filesystem said.
            response.extra = "Internal error"
        }
        return response
    },

    getL2PSTransactions: async (data, response) => {
        log.debug("[L2PS] Received L2PS transactions sync request")
        if (!data.l2psUid || typeof data.l2psUid !== "string") {
            response.result = 400
            response.response = "No L2PS UID specified"
            return response
        }

        try {
            // The cursor is a row id this node issued and the peer echoes back.
            // `since_timestamp` is still accepted from peers that predate the
            // cursor, but it is their clock, so it can only be honoured as a
            // starting point, never as a running high-water mark.
            // This is open to any caller, so a value the table cannot take
            // must not reach it: an error from the comparison would come back
            // as a 500. Each cursor has the bound of the column it is compared
            // with.
            const afterId = boundedWhole(data.cursor, MAX_ROW_CURSOR)
            const sinceMs = boundedWhole(data.since_timestamp, MAX_EPOCH_MS)
            if (afterId === null || sinceMs === null) {
                response.result = 400
                response.response = "cursor or since_timestamp is out of range"
                return response
            }
            const limit = Math.min(Math.max(1, Math.floor(readPageValue(data.limit) || 500)), 1000)

            // Served from the durable history table, not the aggregation
            // queue: the queue is swept minutes after confirmation, so a peer
            // that had been offline longer than that — or a client reopening
            // its history — got an empty answer for transactions that had in
            // fact executed.
            const { default: L2PSTransactionExecutor } = await import("../../l2ps/L2PSTransactionExecutor")
            const transactions: Array<Record<string, any>> = []
            const budget = new HistoryReplyBudget({ l2psUid: data.l2psUid, nextCursor: afterId })
            if (!budget.fits) {
                response.result = 413
                response.response = "History reply exceeds reply limit"
                return response
            }
            // Only a peer-supplied cursor overrides the legacy time cutoff.
            const keepSince = afterId === 0 && sinceMs > 0
            let nextCursor = afterId
            let hasMore = false
            let visited = 0
            let unrecoverable = 0
            while (visited < limit) {
                const batchLimit = Math.min(HISTORY_READ_BATCH, limit - visited)
                const page = await L2PSTransactionExecutor.getSubnetTransactions(
                    data.l2psUid, batchLimit, { afterId: nextCursor, sinceMs, keepSince },
                )
                // Older rows can still have ciphertext in the aggregation queue.
                const missingPayload = page.rows.filter(tx => !tx.encrypted_payload)
                const queued = await L2PSMempool.getByOriginalHashes(
                    data.l2psUid,
                    missingPayload.map(tx => tx.hash),
                    [L2PS_STATUS.EXECUTED, L2PS_STATUS.DEFERRED, L2PS_STATUS.BATCHED, L2PS_STATUS.CONFIRMED],
                )
                const queuedByOriginalHash = new Map(queued.map(tx => [tx.original_hash, tx]))
                let full = false
                for (const tx of page.rows) {
                    const row = {
                        hash: tx.encrypted_hash || tx.hash,
                        l2ps_uid: tx.l2ps_uid,
                        original_hash: tx.hash,
                        encrypted_tx: tx.encrypted_payload ?? queuedByOriginalHash.get(tx.hash)?.encrypted_tx ?? null,
                        timestamp: Number(tx.timestamp),
                        block_number: tx.l1_block_number,
                    }
                    if (row.encrypted_tx === null) unrecoverable++
                    else if (budget.take(row)) transactions.push(row)
                    else if (transactions.length) {
                        // Retry it with an empty page before declaring it too large.
                        full = true
                        break
                    } else unrecoverable++
                    visited++
                    nextCursor = tx.id
                }
                hasMore = full || page.hasMore
                if (full || !page.hasMore || page.rows.length === 0) break
            }

            response.result = 200
            response.response = {
                l2psUid: data.l2psUid,
                transactions,
                /** Echo this back as `cursor` to continue; it is a row id on this node. */
                nextCursor,
                /** Rows skipped for missing ciphertext or excessive size. */
                unrecoverable,
                count: transactions.length,
                hasMore,
            }
        } catch (error) {
            log.error("[L2PS] Failed to get transactions:", error)
            response.result = 500
            response.response = "Failed to get L2PS transactions"
            // The cause is in the log; the caller is not told what the
            // database or the filesystem said.
            response.extra = "Internal error"
        }
        return response
    },

    getL2PSAccountTransactions: async (data, response) => {
        log.debug("[L2PS] Received account transactions request")
        const parsed = parseHistoryRequest(data, Date.now(), () => historyAuthHint(data))
        if (isRefusal(parsed)) {
            response.result = parsed.result
            response.response = parsed.response
            if (parsed.extra !== undefined) response.extra = parsed.extra
            return response
        }
        const { isV2, page: { limit, offset, since }, timestamp } = parsed

        try {
            const expectedMessage = signedHistoryMessage(data, isV2, { limit, offset, since }, timestamp)
            if (Buffer.byteLength(expectedMessage, "utf8") > MAX_HISTORY_AUTH_MESSAGE_BYTES) {
                response.result = 400
                response.response = "Signed history message exceeds maximum size."
                return response
            }
            const isValid = await verifyHistorySignature(expectedMessage, data.signature, data.address)

            if (!isValid) {
                response.result = 403
                response.response = "Invalid signature. Unable to verify address ownership."
                return response
            }

            log.info(`[L2PS] Authenticated request for ${sanitizeForLog(data.address, 16)}`)

            const { default: L2PSTransactionExecutor } = await import("../../l2ps/L2PSTransactionExecutor")
            const decrypt = await subnetDecryptor(data.l2psUid)
            const transactions: L2PSAccountHistoryResponse["transactions"] = []
            const budget = new HistoryReplyBudget({ l2psUid: data.l2psUid, address: data.address })
            if (!budget.fits) {
                response.result = 413
                response.response = "History reply exceeds reply limit"
                return response
            }
            let hasMore = false
            let after: Pick<L2PSTransaction, "timestamp" | "id"> | undefined
            let visited = 0
            let unrecoverable = 0
            while (visited < limit) {
                const batchLimit = Math.min(HISTORY_READ_BATCH, limit - visited)
                const fetched = await L2PSTransactionExecutor.getAccountTransactions(
                    data.l2psUid, accountKeyForms(data.address), batchLimit + 1,
                    after ? 0 : offset, since, ...(after ? [after] : []),
                )
                let full = false
                for (const tx of fetched.slice(0, batchLimit)) {
                    const row = historyRow(tx, await resolveHistoryEntry(tx, decrypt))
                    if (budget.take(row)) transactions.push(row)
                    else if (transactions.length) {
                        full = true
                        break
                    } else unrecoverable++
                    visited++
                    after = { timestamp: tx.timestamp, id: tx.id }
                }
                hasMore = full || fetched.length > batchLimit
                if (full || fetched.length <= batchLimit) break
            }

            response.result = 200
            const body: L2PSAccountHistoryResponse = {
                l2psUid: data.l2psUid,
                address: data.address,
                authenticated: true,
                decryption: decrypt?.unavailable === true ? "unavailable" : "available",
                transactions,
                count: transactions.length,
                hasMore,
                unrecoverable,
                nextOffset: offset + visited,
            }
            response.response = body
        } catch (error) {
            log.error("[L2PS] Failed to get account transactions:", error)
            response.result = 500
            response.response = "Failed to get L2PS account transactions"
            // The cause is in the log; the caller is not told what the
            // database or the filesystem said.
            response.extra = "Internal error"
        }
        return response
    },
}

/** Refuses before the handler reads anything while `l2psGate` is active. */
function l2psGated(handler: NodeCallHandler): NodeCallHandler {
    return async (data, response, sender, clientIP) => {
        if (l2psOff()) {
            response.result = 403
            response.response = L2PS_GATE_REFUSAL
            return response
        }
        return handler(data, response, sender, clientIP)
    }
}

async function historyCallerKey(sender: string, clientIP?: string): Promise<string> {
    const { trustedCallerKey } = await import("../publicReadCap")
    return await trustedCallerKey(sender, clientIP)
}

export const l2psHandlers: Record<string, NodeCallHandler> = Object.fromEntries(
    Object.entries(handlers).map(([name, handler]) => [name, l2psGated(
        name === "getL2PSTransactions" || name === "getL2PSAccountTransactions"
            ? async (data, response, sender, clientIP) =>
                l2psHistoryReads.run(await historyCallerKey(sender, clientIP), () =>
                    handler(data, response, sender, clientIP),
                )
            : handler,
    )]),
)
