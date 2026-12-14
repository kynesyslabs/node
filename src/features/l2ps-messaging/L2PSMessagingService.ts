/**
 * L2PSMessagingService
 *
 * Bridge between real-time WebSocket messaging and the L2PS rollup pipeline.
 * Handles: message → L2PS transaction creation → encrypt → submit to mempool.
 * Also manages offline message storage and delivery.
 */

import type { SelectQueryBuilder } from "typeorm"
import { dataSource } from "@/model/datasource"
import log from "@/utilities/logger"
import Transaction from "@/libs/blockchain/transaction"
import TxValidatorPool from "@/libs/blockchain/validation/txValidatorPool"
import { txSignaturePreimageForPendingBlock } from "@/forks/signatureDomainGate"
import { getSharedState } from "@/utilities/sharedState"
import { uint8ArrayToHex } from "@kynesyslabs/demosdk/encryption"
import ParallelNetworks from "@/libs/l2ps/parallelNetworks"
import L2PSMempool from "@/libs/blockchain/l2ps_mempool"
import L2PSTransactionExecutor from "@/libs/l2ps/L2PSTransactionExecutor"
import { getExecutedBacklogGuard, L2PS_BACKLOG_FULL } from "@/libs/l2ps/executedBacklogGuard"
import { L2PSMessage } from "./entities/L2PSMessage"
import { canonicalizeKey } from "./keys"
import type { ErrorCode, MessageStatus, SerializedEncryptedMessage, StoredMessage } from "./types"

const MAX_OFFLINE_MESSAGES_PER_SENDER = 200
/** Messaging slots are held to a share of the subnet's backlog cap. */
const MESSAGING_CLAIM = { origin: "messaging" } as const
/**
 * Queued rows one recipient key may hold. The per-sender limit bounds each
 * sender, but registration needs no membership, so any number of keys can
 * queue to one victim; without this the victim's queue, and the memory its
 * delivery needs, grows with the attacker's key count.
 */
const MAX_QUEUED_PER_RECIPIENT = 1_000
/** Rows loaded and sent per step of an offline delivery. */
export const QUEUED_DELIVERY_PAGE = 100
export const MAX_MESSAGE_PAGE_BYTES = 1024 * 1024
const DEFAULT_HISTORY_PAGE = 50
const MAX_HISTORY_PAGE = 200

export interface ProcessMessageResult {
    success: boolean
    /** The envelope as stored, when a retry delivers a message that was already submitted. */
    encrypted?: SerializedEncryptedMessage
    /** Row id of the accepted message (a retry reuses the failed row's id). */
    messageId?: string
    l2psTxHash?: string
    error?: string
    /** Set when the refusal has its own protocol code instead of the generic submit failure. */
    code?: ErrorCode
    /** The sender already sent this message to this recipient; nothing was redone. */
    duplicate?: boolean
    /** Status the message is stored with: delivered, queued or, for a duplicate, sent. */
    status?: MessageStatus
    /** Set with L2PS_BACKLOG_FULL: when it is worth sending the message again. */
    retryAfterMs?: number
}

/**
 * The paging fields of a history request, checked. An absent field (undefined
 * or null) keeps its default; a present one that is not usable is an error,
 * because falling back would hand a client that mis-built its cursor the
 * newest page again, forever.
 */
export function parseHistoryPage(
    before: unknown,
    limit: unknown,
): { before?: number; limit?: number } | { error: string } {
    let cursor: number | undefined
    if (before !== undefined && before !== null) {
        const ok =
            (typeof before === "number" || typeof before === "string") &&
            /^\d{1,15}$/.test(String(before))
        if (!ok) return { error: "before must be a whole millisecond timestamp" }
        cursor = Number(before)
    }
    let size: number | undefined
    if (limit !== undefined && limit !== null) {
        if (typeof limit !== "number" || !Number.isFinite(limit)) {
            return { error: "limit must be a number" }
        }
        size = limit
    }
    return { before: cursor, limit: size }
}

type MessageRepo = ReturnType<typeof dataSource.getRepository<L2PSMessage>>

export class L2PSMessagingService {
    private static instance: L2PSMessagingService
    private offlineMessageCounts = new Map<string, number>()
    /**
     * Which message holds each offline slot, and under which sender key. A slot
     * is freed by deleting its entry, so it is freed at most once whichever
     * path notices first: a lost database reply can make the failure path and
     * `markDelivered` both see a message whose row did commit.
     */
    private heldSlots = new Map<string, string>()
    /** Attempts still waiting for their L2PS outcome, by message identity. */
    private inFlight = new Map<string, Promise<ProcessMessageResult>>()

    static getInstance(): L2PSMessagingService {
        if (!L2PSMessagingService.instance) {
            L2PSMessagingService.instance = new L2PSMessagingService()
        }
        return L2PSMessagingService.instance
    }

    /**
     * Process and persist a message, then submit to L2PS mempool.
     * Returns the L2PS tx hash on success.
     *
     * Implementation split into discrete steps (dedup → quota →
     * persist → submit → update) to keep cognitive complexity bounded.
     *
     * A message is identified by subnet, sender, recipient and messageHash.
     * Clients reuse one hash when they fan a message out to several
     * recipients, and resend it when an acknowledgement is lost: the resend
     * gets the original outcome back, and a failed attempt can be retried.
     */
    async processMessage(
        fromKey: string,
        toKey: string,
        l2psUid: string,
        messageId: string,
        messageHash: string,
        encrypted: SerializedEncryptedMessage,
        recipientOnline: boolean,
    ): Promise<ProcessMessageResult> {
        const identity = { l2psUid, fromKey, toKey, messageHash }
        // Encoded, not joined: the recipient and the hash are the caller's
        // strings, and a delimiter inside one would let two different messages
        // share a key and have the second answered as a resend of the first.
        const key = JSON.stringify([l2psUid, canonicalizeKey(fromKey), canonicalizeKey(toKey), messageHash])

        // A resend that arrives while the first attempt is still being
        // submitted gets that attempt's outcome, whatever it turns out to be,
        // rather than an acknowledgement for something that may yet fail.
        const pending = this.inFlight.get(key)
        if (pending !== undefined) {
            const outcome = await pending
            return outcome.success ? { ...outcome, duplicate: true } : outcome
        }

        const attempt = this.attempt(identity, messageId, encrypted, recipientOnline)
        this.inFlight.set(key, attempt)
        try {
            return await attempt
        } finally {
            this.inFlight.delete(key)
        }
    }

    private async attempt(
        identity: { l2psUid: string; fromKey: string; toKey: string; messageHash: string },
        messageId: string,
        encrypted: SerializedEncryptedMessage,
        recipientOnline: boolean,
    ): Promise<ProcessMessageResult> {
        const { l2psUid, fromKey } = identity
        const repo = dataSource.getRepository(L2PSMessage)

        const existing = await this.findExisting(repo, identity)
        if (existing && existing.status !== "failed") {
            return this.duplicateResult(existing)
        }

        if (!recipientOnline && (await this.recipientQueueFull(repo, identity.toKey, identity.l2psUid))) {
            return { success: false, code: "QUEUE_FULL", error: "Recipient has too many queued messages" }
        }

        const slotId = existing?.id ?? messageId
        const quotaError = this.reserveOfflineQuota(slotId, fromKey, recipientOnline)
        if (quotaError) return { success: false, error: quotaError }

        // A slot is held for as long as the row sits in "queued": it is what
        // `markDelivered` gives back when the row leaves that state. So it is
        // returned here only when no queued row results (nothing was stored,
        // or the row was moved to "failed"), and once. If a later write fails
        // while the row is still queued, the slot stays with it. A write that
        // commits and then throws (the reply is lost) frees the slot here, and
        // `markDelivered` finds none to free for that row, so it is never
        // freed twice.
        const release = () => this.releaseSlot(slotId)
        // A hash on a failed row means the L2PS transaction exists and only
        // delivery failed; submitting again would record the message twice.
        // No new executed row results, so this path never meets the backlog
        // cap: a full subnet must not refuse a retry that adds nothing to it.
        if (existing?.l2psTxHash) return this.retryDelivery(repo, existing, identity, recipientOnline, release)

        // Before anything is written: a refused message leaves no row behind
        // and gives its quota slot back.
        const backlog = getExecutedBacklogGuard()
        const room = await backlog.check(l2psUid, MESSAGING_CLAIM)
        if (!room.admitted) {
            release()
            return this.backlogFullResult(room.retryAfterMs)
        }

        // The backlog slot comes after the quota, so a sender at its own limit
        // never takes room from the subnet, and it is held only while this
        // attempt is running: an executed row is counted by the database from
        // then on.
        if (!backlog.claim(l2psUid, MESSAGING_CLAIM)) {
            release()
            return this.backlogFullResult(room.retryAfterMs)
        }
        let executed = false
        const onExecuted = () => {
            executed = true
            backlog.settle(l2psUid, MESSAGING_CLAIM)
        }
        try {
            return await this.persistAndSubmit(repo, existing, identity, messageId, encrypted, recipientOnline, release, onExecuted)
        } finally {
            if (!executed) backlog.release(l2psUid, MESSAGING_CLAIM)
        }
    }

    private backlogFullResult(retryAfterMs: number): ProcessMessageResult {
        return {
            success: false,
            error: "L2PS queue is full, retry later",
            code: L2PS_BACKLOG_FULL,
            retryAfterMs,
        }
    }

    private async persistAndSubmit(
        repo: MessageRepo,
        existing: L2PSMessage | null,
        identity: { l2psUid: string; fromKey: string; toKey: string; messageHash: string },
        messageId: string,
        encrypted: SerializedEncryptedMessage,
        recipientOnline: boolean,
        release: () => void,
        onExecuted: () => void,
    ): Promise<ProcessMessageResult> {
        const { l2psUid, fromKey, toKey, messageHash } = identity
        const now = Date.now()
        const status = recipientOnline ? "delivered" : "queued"
        let writeError: string | null
        try {
            writeError = existing
                ? await this.claimFailed(repo, existing.id, { encrypted, now, status })
                : await this.persistMessage(
                    repo,
                    { messageId, fromKey, toKey, l2psUid, messageHash, encrypted, now, recipientOnline },
                )
        } catch (error) {
            // The write did not land, so there is no queued row to hold a slot.
            release()
            throw error
        }
        const id = existing?.id ?? messageId
        if (writeError) {
            release()
            // A concurrent send of the same message got there first.
            const winner = await this.findExisting(repo, identity)
            if (winner && winner.status !== "failed") {
                return this.duplicateResult(winner)
            }
            return { success: false, error: writeError }
        }

        const l2psResult = await this.submitToL2PS(l2psUid, fromKey, toKey, id, messageHash, encrypted, now, onExecuted)

        if (!l2psResult.success) {
            // Released only once the row has left "queued"; if this write
            // throws the row is still queued and keeps its slot.
            await repo.update(id, { status: "failed" as const })
            release()
            return { success: false, error: l2psResult.error }
        }

        if (l2psResult.txHash) {
            await repo.update(id, { l2psTxHash: l2psResult.txHash, status })
        }

        return { success: true, l2psTxHash: l2psResult.txHash, messageId: id, status }
    }

    /**
     * Take a failed row whose message is already submitted back for delivery
     * only. Conditional on it still being failed, like `claimFailed`, and the
     * stored envelope, timestamp and transaction hash stay as submitted.
     */
    private async retryDelivery(
        repo: MessageRepo,
        existing: L2PSMessage,
        identity: { l2psUid: string; fromKey: string; toKey: string; messageHash: string },
        recipientOnline: boolean,
        release: () => void,
    ): Promise<ProcessMessageResult> {
        const status = recipientOnline ? "delivered" : "queued"
        let claimed: { affected?: number }
        try {
            claimed = await repo.update({ id: existing.id, status: "failed" }, { status })
        } catch (error) {
            release()
            throw error
        }
        if (!claimed.affected) {
            release()
            // A concurrent resend took the row first.
            const winner = await this.findExisting(repo, identity)
            return winner && winner.status !== "failed"
                ? this.duplicateResult(winner)
                : { success: false, error: "Duplicate message" }
        }
        // History holds the envelope that was submitted; a retry delivers that
        // one, not whatever the resend frame carries under the same hash.
        return {
            success: true,
            messageId: existing.id,
            l2psTxHash: existing.l2psTxHash ?? undefined,
            status,
            encrypted: existing.encrypted,
        }
    }

    /**
     * Take a failed row back for a retry. Conditional on it still being
     * failed, so two concurrent retries cannot both resubmit it.
     */
    private async claimFailed(
        repo: MessageRepo,
        id: string,
        retry: { encrypted: SerializedEncryptedMessage; now: number; status: MessageStatus },
    ): Promise<string | null> {
        const result = await repo.update(
            { id, status: "failed" },
            { encrypted: retry.encrypted, timestamp: String(retry.now), status: retry.status, l2psTxHash: null },
        )
        return result.affected ? null : "Duplicate message"
    }

    /**
     * The recipient's socket dropped the frame: keep the message for offline
     * delivery and count it against the sender's offline quota, which
     * `markDelivered` releases.
     */
    async requeue(messageId: string, fromKey: string): Promise<boolean> {
        const repo = dataSource.getRepository(L2PSMessage)
        const row = await repo.findOneBy({ id: messageId })
        if (row && row.status === "delivered" && (await this.recipientQueueFull(repo, row.toKey, row.l2psUid))) {
            // Not queued, so not kept. The row keeps its transaction hash, so the
            // sender's resend retries delivery without submitting the message again.
            await repo.update({ id: messageId, status: "delivered" }, { status: "failed" })
            return false
        }
        await repo.update({ id: messageId, status: "delivered" }, { status: "queued" })
        // Only a message that holds no slot already takes one: a repeated
        // requeue must not count the same row twice.
        if (!this.heldSlots.has(messageId)) {
            this.heldSlots.set(messageId, fromKey)
            this.offlineMessageCounts.set(fromKey, (this.offlineMessageCounts.get(fromKey) ?? 0) + 1)
        }
        return true
    }

    /** Soft limit: concurrent sends can pass the count together and overshoot by their number. */
    private async recipientQueueFull(repo: MessageRepo, toKey: string, l2psUid: string): Promise<boolean> {
        const queued = await repo.count({ where: { toKey: canonicalizeKey(toKey), l2psUid, status: "queued" } })
        return queued >= MAX_QUEUED_PER_RECIPIENT
    }

    private findExisting(
        repo: MessageRepo,
        identity: { l2psUid: string; fromKey: string; toKey: string; messageHash: string },
    ): Promise<L2PSMessage | null> {
        return repo.findOneBy({
            l2psUid: identity.l2psUid,
            fromKey: canonicalizeKey(identity.fromKey),
            toKey: canonicalizeKey(identity.toKey),
            messageHash: identity.messageHash,
        })
    }

    private duplicateResult(existing: L2PSMessage): ProcessMessageResult {
        return {
            success: true,
            duplicate: true,
            messageId: existing.id,
            l2psTxHash: existing.l2psTxHash ?? undefined,
            status: existing.status,
        }
    }

    /** Gives back a message's slot if it still holds one; a second call, from any path, does nothing. */
    private releaseSlot(messageId: string): void {
        const fromKey = this.heldSlots.get(messageId)
        if (fromKey === undefined) return
        this.heldSlots.delete(messageId)
        const count = this.offlineMessageCounts.get(fromKey) ?? 0
        if (count > 1) {
            this.offlineMessageCounts.set(fromKey, count - 1)
        } else {
            this.offlineMessageCounts.delete(fromKey)
        }
    }

    /**
     * Reserve a per-sender offline-quota slot. Returns an error string
     * when the cap has been reached; null otherwise. The slot belongs to the
     * message while its row is "queued": it is returned if the message is
     * never stored or is marked failed, and otherwise by `markDelivered`.
     */
    private reserveOfflineQuota(
        messageId: string,
        fromKey: string,
        recipientOnline: boolean,
    ): string | null {
        if (recipientOnline) return null
        const count = this.offlineMessageCounts.get(fromKey) ?? 0
        if (count >= MAX_OFFLINE_MESSAGES_PER_SENDER) {
            return "Offline message limit reached"
        }
        this.offlineMessageCounts.set(fromKey, count + 1)
        this.heldSlots.set(messageId, fromKey)
        return null
    }

    private async persistMessage(
        repo: MessageRepo,
        opts: {
            messageId: string
            fromKey: string
            toKey: string
            l2psUid: string
            messageHash: string
            encrypted: SerializedEncryptedMessage
            now: number
            recipientOnline: boolean
        },
    ): Promise<string | null> {
        const msg = new L2PSMessage()
        msg.id = opts.messageId
        // Canonicalise at the persistence boundary: every row lands under one
        // identity regardless of how the caller formatted the key, so canonical
        // reads (getQueuedMessages / getHistory) always match.
        msg.fromKey = canonicalizeKey(opts.fromKey)
        msg.toKey = canonicalizeKey(opts.toKey)
        msg.l2psUid = opts.l2psUid
        msg.messageHash = opts.messageHash
        msg.encrypted = opts.encrypted
        msg.l2psTxHash = null
        msg.timestamp = String(opts.now)
        msg.status = opts.recipientOnline ? "delivered" : "queued"
        try {
            await repo.save(msg)
            return null
        } catch (saveError: any) {
            // Catch duplicate-key constraint violation (TOCTOU race
            // between the findExisting guard and the insert).
            if (
                saveError?.code === "23505" ||
                saveError?.message?.includes("duplicate key")
            ) {
                return "Duplicate message"
            }
            throw saveError
        }
    }

    /**
     * Create an L2PS transaction for the message and submit to mempool.
     */
    private async submitToL2PS(
        l2psUid: string,
        fromKey: string,
        toKey: string,
        messageId: string,
        messageHash: string,
        encrypted: SerializedEncryptedMessage,
        timestamp: number,
        onExecuted: () => void = () => {},
    ): Promise<{ success: boolean; txHash?: string; error?: string }> {
        try {
            const parallelNetworks = ParallelNetworks.getInstance()
            const l2psInstance = await parallelNetworks.getL2PS(l2psUid)
            if (!l2psInstance) {
                return { success: false, error: "L2PS network not loaded" }
            }

            const nodeIdentity = getSharedState.publicKeyHex
            if (!nodeIdentity) {
                return { success: false, error: "Node identity is not loaded" }
            }

            // Every opener checks that `from` signed the transaction, and only
            // the node can sign here, so the node is the sender of record and
            // the message's sender travels in the payload.
            const tx = new Transaction({
                content: {
                    type: "instantMessaging",
                    from: nodeIdentity,
                    from_ed25519_address: nodeIdentity,
                    to: toKey,
                    amount: 0,
                    data: ["instantMessaging", {
                        senderId: fromKey,
                        messageId,
                        messageHash,
                        encrypted,
                        timestamp,
                    }] as any,
                    gcr_edits: [],
                    nonce: timestamp,
                    timestamp,
                    transaction_fee: {
                        network_fee: 0,
                        rpc_fee: 0,
                        additional_fee: 0,
                        rpc_address: "",
                    },
                },
            })

            Transaction.hash(tx)
            // Openers verify the hash preimage of the block the transaction
            // would land in (domain-bound once signatureDomain is active), not
            // the serialized content.
            const signature = await TxValidatorPool.getInstance().sign(
                getSharedState.signingAlgorithm,
                txSignaturePreimageForPendingBlock(tx.hash!),
            )
            tx.signature = {
                type: getSharedState.signingAlgorithm,
                data: uint8ArrayToHex(signature.signature),
            } as any
            const originalHash = tx.hash!

            // Encrypt as L2PS transaction
            const encryptedTx = await parallelNetworks.encryptTransaction(l2psUid, tx)
            if (!encryptedTx?.hash) {
                // Defensive guard against the !-assertions below — if the
                // encrypted wrapper has no hash (unexpected shape from
                // parallelNetworks), mempool writes would silently land
                // a literal `undefined` and corrupt the per-tx lookup
                // index. Bail with a clear message instead.
                return {
                    success: false,
                    error: "L2PS encryption returned a transaction without a hash",
                }
            }
            const encryptedTxHash = encryptedTx.hash

            // Submit to L2PS mempool
            const mempoolResult = await L2PSMempool.addTransaction(
                l2psUid,
                encryptedTx as any,
                originalHash,
                "processed",
            )

            if (!mempoolResult.success) {
                log.warning(`[L2PS-IM] Mempool submit failed: ${mempoolResult.error}`)
                return { success: false, error: mempoolResult.error }
            }

            // Execute (IM messages have no state changes, so execution is lightweight)
            try {
                const execResult = await L2PSTransactionExecutor.execute(
                    l2psUid, tx, encryptedTxHash, false,
                )
                if (execResult.success) {
                    // A row that is still not executed is not counted by the
                    // database either, so its slot goes back instead of settling.
                    if (await L2PSMempool.updateStatus(encryptedTxHash, "executed")) {
                        onExecuted()
                    } else {
                        log.warning(`[L2PS-IM] Could not mark ${encryptedTxHash} executed`)
                    }
                } else {
                    await L2PSMempool.updateStatus(encryptedTxHash, "failed")
                    log.warning(`[L2PS-IM] Execution failed: ${execResult.message}`)
                }
            } catch (execError) {
                log.warning(`[L2PS-IM] Execution error: ${execError}`)
                // Non-fatal — message is still in mempool
            }

            // Record in L2PS transaction history. The envelope is what history
            // reads and peer sync serve once the queue row is swept; without
            // it, and with plaintext storage off, the row holds nothing.
            try {
                await L2PSTransactionExecutor.recordTransaction(
                    l2psUid, tx, "", encryptedTxHash, 0, "pending",
                    encryptedTx as unknown as Record<string, any>,
                )
            } catch (recordError) {
                log.warning(`[L2PS-IM] Record error: ${recordError}`)
            }

            log.info(`[L2PS-IM] Message ${messageId.slice(0, 8)}... submitted to L2PS`)
            return { success: true, txHash: encryptedTxHash }
        } catch (error) {
            const msg = error instanceof Error ? error.message : "Unknown error"
            log.error(`[L2PS-IM] Submit error: ${msg}`)
            return { success: false, error: msg }
        }
    }

    /**
     * Get the oldest queued messages for a peer (offline delivery), one page
     * at a time; the caller marks them delivered and asks again.
     */
    async getQueuedMessages(
        toKey: string,
        l2psUid: string,
        limit = QUEUED_DELIVERY_PAGE,
    ): Promise<StoredMessage[]> {
        const page = await this.readPage(
            qb => qb.where("m.to_key = :toKey AND m.l2ps_uid = :l2psUid AND m.status = 'queued'",
                { toKey: canonicalizeKey(toKey), l2psUid })
                .orderBy("m.timestamp", "ASC")
                .addOrderBy("m.id", "ASC"),
            Math.min(limit, QUEUED_DELIVERY_PAGE),
        )
        return page.messages
    }

    private async readPage(
        query: (qb: SelectQueryBuilder<L2PSMessage>) => SelectQueryBuilder<L2PSMessage>,
        limit: number,
        historyHeaderBytes?: number,
        keepLeadingGroup = false,
    ): Promise<{ messages: StoredMessage[]; hasMore: boolean }> {
        const history = historyHeaderBytes !== undefined
        const failed: string[] = []
        const page = await dataSource.transaction("REPEATABLE READ", async manager => {
            const repo = manager.getRepository(L2PSMessage)
            const budget = MAX_MESSAGE_PAGE_BYTES - (historyHeaderBytes ?? 0)
            let remaining = budget
            type Candidate = { id: string; timestamp: string }
            const selected: Candidate[] = []
            let cursor: Candidate | undefined
            let hasMore = false

            batches: for (;;) {
                const qb = query(repo.createQueryBuilder("m"))
                if (cursor) {
                    qb.andWhere(`(m.timestamp, m.id) ${history ? "<" : ">"} (:cursorTime, :cursorId)`,
                        { cursorTime: cursor.timestamp, cursorId: cursor.id })
                }
                // Limit before serialization, even when PostgreSQL sorts the entire conversation.
                const take = cursor && history ? MAX_HISTORY_PAGE + 1 : limit + 1
                const candidates: Candidate[] = await qb.select("m.id", "id")
                    .addSelect("m.timestamp", "timestamp")
                    .take(take)
                    .getRawMany()
                if (!candidates.length) break
                const sizes = await repo.createQueryBuilder("m")
                    .select("m.id", "id")
                    .addSelect("octet_length(row_to_json(m)::text)", "bytes")
                    .where("m.id = ANY(:ids)", { ids: candidates.map(row => row.id) })
                    .getRawMany<{ id: string; bytes: number }>()
                const bytesById = new Map(sizes.map(row => [row.id, row.bytes]))

                for (const row of candidates) {
                    const bytes = bytesById.get(row.id)
                    if (!bytes || !Number.isSafeInteger(bytes) || bytes < 0) throw new Error("Invalid message size")
                    if (bytes + 1 > budget) {
                        if (!history) failed.push(row.id)
                        continue
                    }
                    const extend = keepLeadingGroup && selected[0]?.timestamp === row.timestamp
                    if (bytes + 1 > remaining || (selected.length >= limit && !extend)) {
                        // Move a trailing partial group to the next page. A leading
                        // group can only be split in descending id order.
                        if (history && selected[0]?.timestamp !== row.timestamp) {
                            while (selected.at(-1)?.timestamp === row.timestamp) selected.pop()
                        }
                        hasMore = true
                        break batches
                    }
                    remaining -= bytes + 1
                    selected.push(row)
                }
                if (candidates.length < take) break
                if (!history && selected.length) break
                cursor = candidates.at(-1)
            }
            if (failed.length) await repo.update(failed, { status: "failed" })
            if (!selected.length) return { messages: [], hasMore: false }
            const ids = selected.map(({ id }) => ({ id }))
            const rows = await repo.find({ where: ids })
            const byId = new Map(rows.map(row => [row.id, row]))
            const messages = ids.map(({ id }) => {
                const row = byId.get(id)
                if (!row) throw new Error("Missing message in page")
                return this.storedMessage(row)
            })
            return { messages, hasMore }
        })
        for (const id of failed) this.releaseSlot(id)
        return page
    }

    private storedMessage(m: L2PSMessage): StoredMessage {
        return {
            id: m.id,
            from: m.fromKey,
            to: m.toKey,
            messageHash: m.messageHash,
            encrypted: m.encrypted,
            l2psUid: m.l2psUid,
            l2psTxHash: m.l2psTxHash,
            timestamp: Number(m.timestamp),
            status: m.status,
        }
    }

    /**
     * Mark queued messages as sent after offline delivery.
     *
     * Releases the per-sender offline-quota slot for each transition,
     * mirroring the increment in `processMessage`. Without this
     * decrement, a sender that bursts up to `MAX_OFFLINE_MESSAGES_PER_SENDER`
     * stays at the cap forever even after every recipient comes back
     * online and drains the queue.
     */
    async markDelivered(messageIds: string[]): Promise<void> {
        if (messageIds.length === 0) return
        const repo = dataSource.getRepository(L2PSMessage)

        // Pull `fromKey` + current status BEFORE the update so the
        // decrement only fires for rows that were genuinely queued
        // (status === "queued" → "sent"). A row already past "queued"
        // (e.g. re-delivered) must not decrement again.
        const rows = await repo.find({
            where: messageIds.map(id => ({ id })),
            select: ["id", "fromKey", "status"],
        })

        await repo.update(messageIds, { status: "sent" })

        for (const row of rows) {
            if (row.status === "queued") this.releaseSlot(row.id)
        }
    }

    /**
     * Get conversation history between two peers.
     */
    async getHistory(
        peerA: string,
        peerB: string,
        l2psUid: string,
        before?: number,
        limit?: number,
        headerBytes = 128,
        beforeId?: string,
    ): Promise<{ messages: StoredMessage[]; hasMore: boolean }> {
        const a = canonicalizeKey(peerA)
        const b = canonicalizeKey(peerB)
        const pageSize = Math.min(Math.max(1, Math.floor(limit ?? DEFAULT_HISTORY_PAGE)), MAX_HISTORY_PAGE)
        return this.readPage(qb => {
            qb.where("m.l2ps_uid = :l2psUid", { l2psUid })
                .andWhere(
                    "((m.from_key = :a AND m.to_key = :b) OR (m.from_key = :b AND m.to_key = :a))",
                    { a, b },
                )
                .orderBy("m.timestamp", "DESC")
                .addOrderBy("m.id", "DESC")
            if (before && beforeId) {
                qb.andWhere("(m.timestamp, m.id) < (:before, :beforeId)", { before: String(before), beforeId })
            } else if (before) {
                qb.andWhere("m.timestamp < :before", { before: String(before) })
            }
            return qb
        }, pageSize, headerBytes, beforeId === undefined)
    }
}
