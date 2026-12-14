import type { BlockContent, L2PSTransaction, RPCResponse } from "@kynesyslabs/demosdk/types"
import Chain from "src/libs/blockchain/chain"
import Transaction from "src/libs/blockchain/transaction"
import { emptyResponse } from "../../server_rpc"

import { L2PS, L2PSEncryptedPayload } from "@kynesyslabs/demosdk/l2ps"
import ParallelNetworks from "@/libs/l2ps/parallelNetworks"
import L2PSMempool from "@/libs/blockchain/l2ps_mempool"
import L2PSTransactionExecutor from "@/libs/l2ps/L2PSTransactionExecutor"
import { checkInnerTxBalance } from "@/libs/l2ps/balanceCheck"
import { decryptInnerTx, innerTxSignatureDomain } from "@/libs/l2ps/innerTxDecrypt"
import log from "@/utilities/logger"
import { isValidL2PSTxHash } from "@/libs/l2ps/txHash"
import { backlogFullMessage, getExecutedBacklogGuard } from "@/libs/l2ps/executedBacklogGuard"
import { l2psSettlementActive } from "@/forks/l2psSettlementGate"
import {
    MAX_NONCE_AHEAD,
    envelopeSizeRefusal,
    openSettlementTransfer,
    queueAdmissionRefusal,
    transferAdmissionRefusal,
    type QueuedTransfer,
} from "@/libs/l2ps/settlement/transfer"
import type { DecryptedTransfer } from "@/libs/l2ps/settlement/types"
import type { TipAccount } from "@/libs/l2ps/settlement/tipState"
import { l2psNonceOf, subnetCapRefusal } from "@/libs/l2ps/settlement/l2psNonce"
import { L2PS_GATE_REFUSAL, l2psOff } from "@/forks/l2psGate"

/**
 * Create an error response with the given status code and message
 */
function createErrorResponse(response: RPCResponse, code: number, message: string): RPCResponse {
    response.result = code
    response.response = false
    response.extra = message
    return response
}

/**
 * Validate L2PS transaction structure
 */
function validateL2PSStructure(l2psTx: L2PSTransaction): string | null {
    if (!l2psTx.content?.data?.[1]?.l2ps_uid) {
        return "Invalid L2PS transaction structure: missing l2ps_uid in data payload"
    }
    return null
}

/**
 * Get or load L2PS instance
 */
async function getL2PSInstance(l2psUid: string): Promise<L2PS | null> {
    const parallelNetworks = ParallelNetworks.getInstance()
    let l2psInstance = await parallelNetworks.getL2PS(l2psUid)
    if (!l2psInstance) {
        l2psInstance = await parallelNetworks.loadL2PS(l2psUid)
    }
    return l2psInstance
}

/**
 * Decrypt and validate L2PS transaction
 */
async function decryptAndValidate(
    l2psInstance: L2PS,
    l2psTx: L2PSTransaction,
): Promise<{ decryptedTx: Transaction | null; error: string | null }> {
    let decryptedTx
    try {
        decryptedTx = await decryptInnerTx(l2psInstance, l2psTx, "admit")
    } catch (error) {
        return {
            decryptedTx: null,
            error: `Decryption failed: ${error instanceof Error ? error.message : "Unknown error"}`,
        }
    }

    if (!decryptedTx?.content?.from) {
        return { decryptedTx: null, error: "Invalid decrypted transaction structure" }
    }

    // The domain the signature was opened under: L1's, or the subnet's own.
    const verificationResult = await Transaction.confirmTx(
        decryptedTx,
        decryptedTx.content.from,
        innerTxSignatureDomain(decryptedTx),
    )
    if (!verificationResult || !verificationResult.success) {
        const errorMsg = verificationResult?.message || "Transaction signature verification failed"
        return { decryptedTx: null, error: errorMsg }
    }

    return { decryptedTx: decryptedTx as unknown as Transaction, error: null }
}



/**
 * Admission of a settlement transfer at the tip: signature, fee and L2PS
 * nonce in its subnet (transferAdmissionRefusal), and a balance that covers amount + fee now.
 * Reads only: the planner judges running balances and nonce order when it
 * builds a batch, and block apply is the authority.
 */
export async function settlementAdmissionRefusal(
    transfer: DecryptedTransfer,
    l2psUid: string,
    l2psInstance: L2PS,
): Promise<string | null> {
    let minimumFee: bigint
    let chainId: number | null
    let sender: TipAccount
    let subnetCapped: boolean
    try {
        // Loaded here: these pull in the block-apply, prover and database
        // modules, which the RPC path needs only once a settlement transfer
        // arrives.
        const { nativeTransferFeeOs, settlementChainId } = await import("@/libs/l2ps/settlement/validation")
        const { readTipAccounts } = await import("@/libs/l2ps/settlement/tipState")
        minimumFee = await nativeTransferFeeOs()
        chainId = settlementChainId()
        sender = (await readTipAccounts([transfer.from], l2psUid)).get(transfer.from)
        const { l2psSubnetCapActive } = await import("@/forks/l2psSubnetCapGate")
        subnetCapped = l2psSubnetCapActive()
    } catch (error) {
        return `Settlement admission could not read the tip: ${error instanceof Error ? error.message : "Unknown error"}`
    }
    const refusal = transferAdmissionRefusal(transfer, {
        chainId,
        l2psUid,
        minimumFee,
        accountNonce: sender.nonce,
    })
    if (refusal) return refusal
    if (subnetCapped) {
        const capped = subnetCapRefusal(sender, l2psUid)
        if (capped) return capped
    }
    const nonceIn = (uid: string) => BigInt(l2psNonceOf(sender, uid))
    let queued: QueuedTransfer[]
    try {
        queued = await queuedTransfersOf(l2psInstance, l2psUid, transfer, nonceIn)
    } catch (error) {
        return `Settlement admission could not read the sender's queued transfers: ${error instanceof Error ? error.message : "Unknown error"}`
    }
    return queueAdmissionRefusal(transfer, l2psUid, { balance: sender.balance, nonceIn }, queued)
}

/**
 * The sender's transfers this node queued and has not settled, opened from
 * their stored envelopes: the history keeps amounts and nonces, the fee only
 * inside the ciphertext. The transfer itself is left out, so a resubmission
 * still gets the duplicate answer.
 */
async function queuedTransfersOf(
    l2psInstance: L2PS,
    l2psUid: string,
    transfer: DecryptedTransfer,
    nonceIn: (l2psUid: string) => bigint,
): Promise<QueuedTransfer[]> {
    // Every subnet's: each has its own L2PS nonce, but all draw on the
    // sender's one L1 balance. Nonces past a subnet's L2PS nonce are unique
    // per sender there, so at most MAX_NONCE_AHEAD of its rows can be
    // unsettled; one more shows a breach. Only a transfer whose queue row
    // can still settle holds a nonce: a history row left pending by a
    // refusal whose cleanup failed would otherwise hold one for good. Paged
    // until that many live rows are read, so such rows never push live ones
    // out of the window.
    const window = Number(MAX_NONCE_AHEAD) + 1
    const rows: Awaited<ReturnType<typeof L2PSTransactionExecutor.getUnsettledBySender>> = []
    for (const uid of await L2PSTransactionExecutor.getUnsettledSubnetsOf(transfer.from)) {
        const live: typeof rows = []
        for (let offset = 0; live.length < window; offset += window) {
            const page = await L2PSTransactionExecutor.getUnsettledBySender(
                transfer.from,
                uid,
                nonceIn(uid),
                window,
                offset,
            )
            const settleable = await L2PSMempool.getSettleableHashes(
                page.map(row => row.encrypted_hash).filter((hash): hash is string => !!hash),
            )
            live.push(...page.filter(row => !!row.encrypted_hash && settleable.has(row.encrypted_hash)))
            if (page.length < window) break
        }
        rows.push(...live)
    }
    const instances = new Map<string, L2PS | null>([[l2psUid, l2psInstance]])
    const queued: QueuedTransfer[] = []
    for (const row of rows) {
        if (row.encrypted_hash === transfer.txHash || !row.encrypted_payload) continue
        // A row that can still settle but cannot be opened here would go
        // uncounted; the sender is refused until it settles or is dropped.
        if (!instances.has(row.l2ps_uid)) instances.set(row.l2ps_uid, await getL2PSInstance(row.l2ps_uid))
        const instance = instances.get(row.l2ps_uid)
        if (!instance) throw new Error(`subnet ${row.l2ps_uid} of a queued transfer is not loaded`)
        // Rows this node already took. One admitted with a legacy signature
        // before signatureDomain activated still opens, so it keeps counting
        // against the sender's balance instead of refusing the sender.
        const inner = await decryptInnerTx(instance, row.encrypted_payload as unknown as L2PSTransaction, "stored")
        const opened = openSettlementTransfer(inner as never, row.encrypted_hash ?? "")
        // A message the node sent as this account draws on no balance.
        if (opened.ok === false && opened.valueFree) continue
        if (opened.ok === false) throw new Error(`a queued transfer does not open: ${opened.reason}`)
        const { nonce, amount, fee } = opened.transfer
        queued.push({ l2psUid: row.l2ps_uid, nonce, amount, fee })
    }
    return queued
}

/**
 * Per-sender in-process serialisation gate for the balance pre-check.
 *
 * Without this, two concurrent broadcasts from the same sender both
 * race past `checkSenderBalance` while the on-chain state still shows
 * the pre-debit balance — the executor then debits twice from a wallet
 * that only had funds for one. The serial-by-sender lock funnels every
 * (check + insert + execute) sequence for a single sender so the second
 * tx sees the balance the first one will land on. In-process is
 * sufficient because every L2PS tx for a given sender arrives through
 * one node entry point; cross-node ordering is already handled
 * downstream by the mempool + consensus pipeline.
 */
const senderLocks = new Map<string, Promise<void>>()
async function withSenderLock<T>(
    sender: string,
    fn: () => Promise<T>,
): Promise<T> {
    const previous = senderLocks.get(sender) ?? Promise.resolve()
    let release: () => void = () => undefined
    const next = new Promise<void>(res => {
        release = res
    })
    // Stash the chained promise in a single const so the cleanup-time
    // identity check below compares the SAME object we wrote into the
    // map. Two separate `previous.then(() => next)` calls would each
    // allocate a fresh promise and the strict-equality check would
    // always be false — the unbounded-leak the comment claims to
    // prevent.
    const chained = previous.then(() => next)
    senderLocks.set(sender, chained)
    try {
        await previous
        return await fn()
    } finally {
        release()
        if (senderLocks.get(sender) === chained) {
            senderLocks.delete(sender)
        }
    }
}

export default async function handleL2PS(
    l2psTx: L2PSTransaction,
): Promise<RPCResponse> {
    const response = structuredClone(emptyResponse)

    // Ahead of any decryption, balance read or queue write.
    if (l2psOff()) {
        return createErrorResponse(response, 403, L2PS_GATE_REFUSAL)
    }

    // Validate transaction structure
    const structureError = validateL2PSStructure(l2psTx)
    if (structureError) {
        return createErrorResponse(response, 400, structureError)
    }

    // The outer hash becomes the queue's key and is not recomputed anywhere.
    if (!isValidL2PSTxHash(l2psTx.hash)) {
        return createErrorResponse(response, 400, "Invalid L2PS transaction hash: expected 64 lower-case hex characters")
    }

    // An envelope no batch can carry is refused before it costs a lookup,
    // a backlog read or a decrypt.
    if (l2psSettlementActive()) {
        const oversize = envelopeSizeRefusal(l2psTx)
        if (oversize) {
            return createErrorResponse(response, 400, `Refused L2PS transfer: ${oversize}`)
        }
    }

    const payloadData = l2psTx.content.data[1]
    const l2psUid = payloadData.l2ps_uid

    // Get L2PS instance
    const l2psInstance = await getL2PSInstance(l2psUid)
    if (!l2psInstance) {
        return createErrorResponse(response, 400, "L2PS network not found and not joined (missing config)")
    }

    // Cheap refusal before any decrypt while the subnet's queue is at its cap.
    // The slot itself is only taken once the transaction is known to be new.
    const backlog = getExecutedBacklogGuard()
    const room = await backlog.check(l2psUid)
    if (!room.admitted) {
        return createErrorResponse(response, 429, backlogFullMessage(room.retryAfterMs))
    }

    // Decrypt and validate transaction
    const { decryptedTx, error: decryptError } = await decryptAndValidate(l2psInstance, l2psTx)
    if (decryptError || !decryptedTx) {
        return createErrorResponse(response, 400, decryptError || "Decryption failed")
    }

    // Validate payload structure
    if (!payloadData || typeof payloadData !== "object" || !("original_hash" in payloadData)) {
        return createErrorResponse(response, 400, "Invalid L2PS payload: missing original_hash field")
    }

    const encryptedPayload = payloadData as L2PSEncryptedPayload
    const originalHash = encryptedPayload.original_hash

    // Verify decrypted hash matches original hash declared in payload
    if (decryptedTx.hash !== originalHash) {
        return createErrorResponse(response, 400, `Decrypted transaction hash mismatch: expected ${originalHash}, got ${decryptedTx.hash}`)
    }

    const sender = decryptedTx.content.from as string
    if (!sender) {
        return createErrorResponse(
            response,
            400,
            "Missing sender address in decrypted transaction",
        )
    }

    if (l2psSettlementActive()) {
        const opened = openSettlementTransfer(decryptedTx, l2psTx.hash)
        if (opened.ok === false) {
            return createErrorResponse(response, 400, `Refused L2PS transfer: ${opened.reason}`)
        }
        return await withSenderLock(sender, async () => {
            const refusal = await settlementAdmissionRefusal(opened.transfer, l2psUid, l2psInstance)
            if (refusal) {
                // A reason can carry the amount, which only subnet members may see.
                log.info(`[handleL2PS] Settlement admission refused ${l2psTx.hash}`)
                log.debug(`[handleL2PS] Settlement admission refused ${l2psTx.hash}: ${refusal}`)
                return createErrorResponse(response, 400, `Refused L2PS transfer: ${refusal}`)
            }
            return await processValidL2PSTransaction(
                response,
                l2psUid,
                l2psTx,
                decryptedTx,
                originalHash,
                true,
            )
        })
    }

    // Serialise (check + insert + execute) per sender — see
    // `withSenderLock` for why this closes the TOCTOU window between
    // the balance read and the executor debit. Two concurrent
    // broadcasts from the same wallet without this gate would both
    // see the pre-debit balance and both pass.
    return await withSenderLock(sender, async () => {
        // checkInnerTxBalance keeps both call sites (handleL2PS and
        // confirmTransaction.checkL2PSBalance) on one implementation
        // that canonicalises amount + fee to OS units before comparing
        // with the OS-magnitude balance. Charging DEM-unit values
        // against OS-unit balance was a silent no-op post-fork.
        const balanceError = await checkInnerTxBalance(decryptedTx)
        if (balanceError) {
            // The reason carries the amount, which only subnet members may see.
            log.info(`[handleL2PS] Balance pre-check refused ${l2psTx.hash}`)
            log.debug(`[handleL2PS] Balance pre-check refused ${l2psTx.hash}: ${balanceError}`)
            return createErrorResponse(response, 400, balanceError)
        }
        return await processValidL2PSTransaction(
            response,
            l2psUid,
            l2psTx,
            decryptedTx,
            originalHash,
        )
    })
}

/**
 * Process a validated L2PS transaction (check mempool, store, execute)
 */
async function processValidL2PSTransaction(
    response: RPCResponse,
    l2psUid: string,
    l2psTx: L2PSTransaction,
    decryptedTx: Transaction,
    originalHash: string,
    settles = false,
): Promise<RPCResponse> {
    // Check for duplicates. The mempool only remembers recent traffic — its
    // rows are cleaned by age — so ask the permanent execution history too,
    // or a payload replayed after the cleanup window pays out twice.
    let alreadyProcessed
    try {
        alreadyProcessed =
            (await L2PSMempool.existsByOriginalHash(originalHash)) ||
            (await L2PSTransactionExecutor.hasExecuted(originalHash))
    } catch (error) {
        return createErrorResponse(response, 500, `Mempool check failed: ${error instanceof Error ? error.message : "Unknown error"}`)
    }

    if (alreadyProcessed) {
        response.result = 409
        response.response = "Transaction already processed"
        response.extra = "Duplicate L2PS transaction detected"
        return response
    }

    // Only a transaction that decrypted, verified and is not a duplicate takes a
    // slot, so malformed or repeated requests cannot use up the subnet's room.
    const backlog = getExecutedBacklogGuard()
    if (!backlog.claim(l2psUid)) {
        return createErrorResponse(response, 429, backlogFullMessage(backlog.retryAfterMs))
    }

    // Store in mempool
    const mempoolResult = await L2PSMempool.addTransaction(l2psUid, l2psTx, originalHash, "processed")
    if (!mempoolResult.success) {
        backlog.release(l2psUid)
        return createErrorResponse(response, 500, `Failed to store in L2PS mempool: ${mempoolResult.error}`)
    }

    // Execute transaction. An executed row keeps its slot counted until the
    // next database refresh sees it; a failed attempt gives the slot back.
    let executed = false
    const onExecuted = () => {
        executed = true
        backlog.settle(l2psUid)
    }
    try {
        return await executeAndRecordL2PSTransaction(response, l2psUid, l2psTx, decryptedTx, originalHash, onExecuted, settles)
    } finally {
        if (!executed) backlog.release(l2psUid)
    }
}

/**
 * Execute L2PS transaction and record history
 */
async function executeAndRecordL2PSTransaction(
    response: RPCResponse,
    l2psUid: string,
    l2psTx: L2PSTransaction,
    decryptedTx: Transaction,
    originalHash: string,
    onExecuted: () => void,
    settles = false,
): Promise<RPCResponse> {
    let executionResult
    try {
        // A settlement transfer moves balances only through its batch's
        // settlement; the executor's edits fed the local proof path, which
        // the fork turns off, and its account reads create gcr_main rows on
        // this node alone.
        executionResult = settles
            ? {
                success: true,
                message: "Admitted for settlement",
                gcr_edits: [],
                affected_accounts_count: 2,
            }
            : await L2PSTransactionExecutor.execute(l2psUid, decryptedTx, l2psTx.hash, false)
    } catch (error) {
        log.error(`[handleL2PS] Execution error: ${error instanceof Error ? error.message : "Unknown error"}`)
        await L2PSMempool.updateStatus(l2psTx.hash, "failed")
        return createErrorResponse(response, 500, `L2PS transaction execution failed: ${error instanceof Error ? error.message : "Unknown error"}`)
    }

    if (!executionResult.success) {
        await L2PSMempool.updateStatus(l2psTx.hash, "failed")
        return createErrorResponse(response, 400, `L2PS transaction execution failed: ${executionResult.message}`)
    }

    // Store GCR edits in mempool for batch aggregation
    if (executionResult.gcr_edits && executionResult.gcr_edits.length > 0) {
        await L2PSMempool.updateGCREdits(
            l2psTx.hash,
            executionResult.gcr_edits,
            executionResult.affected_accounts_count || 0,
        )
    }

    if (settles) {
        const refusal = await queueForSettlement(l2psUid, l2psTx, decryptedTx, onExecuted)
        if (refusal) return createErrorResponse(response, 500, refusal)
        return admitted(response, l2psUid, l2psTx, decryptedTx, originalHash, executionResult)
    }

    // Update status and return success. The slot moves into the executed
    // count right here, before any further database work, so a refresh
    // landing in between cannot count the row twice for longer than it
    // takes the next refresh to replace the cached value.
    // A failed update leaves the row unexecuted, so the database will not
    // count it and the slot goes back instead of settling.
    if (await L2PSMempool.updateStatus(l2psTx.hash, "executed")) {
        onExecuted()
    } else {
        log.warning(`[handleL2PS] Could not mark ${l2psTx.hash} executed`)
    }

    // Record transaction in l2ps_transactions table for persistent history
    try {
        await L2PSTransactionExecutor.recordTransaction(
            l2psUid,
            decryptedTx,
            "", // l1BatchHash - empty initially, will be updated during consensus
            l2psTx.hash, // encrypted_hash
            0, // batch_index
            "pending", // Initial status - executed locally, waiting for aggregation
            l2psTx as unknown as Record<string, any>, // ciphertext, so history outlives the queue
        )
        log.info(`[handleL2PS] Recorded transaction ${decryptedTx.hash.slice(0, 16)}... to history as 'pending'`)
    } catch (recordError) {
        log.error(`[handleL2PS] Failed to record transaction history: ${recordError instanceof Error ? recordError.message : "Unknown error"}`)
        // Don't fail the transaction, just log the error
    }

    return admitted(response, l2psUid, l2psTx, decryptedTx, originalHash, executionResult)
}

/**
 * Writes the history row first, then queues the mempool row. Admission
 * counts a sender's queued transfers from the history, so a transfer
 * queued without one would go uncounted; either write failing refuses it.
 * Returns the refusal, or null once both writes are in.
 */
async function queueForSettlement(
    l2psUid: string,
    l2psTx: L2PSTransaction,
    decryptedTx: Transaction,
    onExecuted: () => void,
): Promise<string | null> {
    try {
        await L2PSTransactionExecutor.recordTransaction(
            l2psUid,
            decryptedTx,
            "",
            l2psTx.hash,
            0,
            "pending",
            l2psTx as unknown as Record<string, any>,
        )
    } catch (error) {
        const reason = error instanceof Error ? error.message : "Unknown error"
        log.error(`[handleL2PS] Could not record ${l2psTx.hash} in the history; refusing it: ${reason}`)
        await L2PSMempool.updateStatus(l2psTx.hash, "failed")
        return `Failed to record the L2PS transaction: ${reason}`
    }
    if (await L2PSMempool.updateStatus(l2psTx.hash, "executed")) {
        onExecuted()
        return null
    }
    log.warning(`[handleL2PS] Could not queue ${l2psTx.hash} for settlement; refusing it`)
    // The history row would otherwise count as queued for good.
    await L2PSTransactionExecutor.updateTransactionStatus(
        l2psTx.hash,
        "failed",
        undefined,
        "Could not be queued for settlement; sign the transfer again",
    ).catch(error =>
        log.error(
            `[handleL2PS] Could not mark the history of ${l2psTx.hash} failed: ${error instanceof Error ? error.message : "Unknown error"}`,
        ),
    )
    await L2PSMempool.updateStatus(l2psTx.hash, "failed")
    return "Failed to queue the L2PS transaction for settlement"
}

function admitted(
    response: RPCResponse,
    l2psUid: string,
    l2psTx: L2PSTransaction,
    decryptedTx: Transaction,
    originalHash: string,
    executionResult: { success: boolean; message: string; affected_accounts_count?: number; gcr_edits?: unknown[] },
): RPCResponse {
    response.result = 200
    response.response = {
        message: "L2PS transaction executed - awaiting batch aggregation",
        encrypted_hash: l2psTx.hash,
        original_hash: originalHash,
        l2ps_uid: l2psUid,
        decrypted_tx_hash: decryptedTx.hash,
        execution: {
            success: executionResult.success,
            message: executionResult.message,
            affected_accounts_count: executionResult.affected_accounts_count,
            gcr_edits_count: executionResult.gcr_edits?.length || 0,
        },
    }
    return response
}
