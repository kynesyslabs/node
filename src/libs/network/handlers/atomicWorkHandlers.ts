import type { RPCResponse } from "@kynesyslabs/demosdk/types"
import { uint8ArrayToHex } from "@kynesyslabs/demosdk/encryption"

import { isForkActive } from "@/forks"
import { atomicWorkCapability, capabilityDigest } from "@/libs/atomic-work/capability"
import { DEFAULT_ATOMIC_WORK_LIMITS } from "@/libs/atomic-work/limits"
import { atomicWorkProfile } from "@/libs/atomic-work/profile"
import { computeReceiptCommitment } from "@/libs/atomic-work/receiptCommitment"
import Chain from "@/libs/blockchain/chain"
import Mempool from "@/libs/blockchain/mempool"
import TxValidatorPool from "@/libs/blockchain/validation/txValidatorPool"
import Hashing from "@/libs/crypto/hashing"
import { jcsCanonicalize } from "@/libs/crypto/jcs"
import { dataSource } from "@/model/datasource"
import { GCRAtomicWork } from "@/model/entities/GCRv2/GCR_AtomicWork"
import { MempoolTx } from "@/model/entities/Mempool"
import { GCRResourceSlot } from "@/model/entities/GCRv2/GCR_ResourceSlot"
import { Transactions } from "@/model/entities/Transactions"
import log from "@/utilities/logger"
import { getSharedState } from "@/utilities/sharedState"
import { atomicWorkReads, callerKey } from "../routines/nodecalls/inFlightCap"
import type { NodeCallHandler } from "./types"

/**
 * Reading Works back: their receipts, their lifecycle state, and what this
 * node can execute. Everything is answered from finalized chain data this
 * node holds, never from an indexer, and state answers are signed so a
 * client can hold a node to what it said.
 */

const CAPABILITY_DOMAIN = "demos-atomic-capability:v1:"
const ATOMIC_WORK_NOT_ACTIVE = "atomicWork is not active on this node"

type WorkState =
    | "included-committed"
    | "included-rolled-back"
    | "included-replay"
    | "included-failed"
    | "pending"
    | "unknown"

function active(): boolean {
    return isForkActive("atomicWork", getSharedState.lastBlockNumber ?? 0)
}

function notActive(response: RPCResponse): RPCResponse {
    response.result = 503
    response.response = ATOMIC_WORK_NOT_ACTIVE
    response.extra = { reason: "not_active" }
    return response
}

function parsedContent(row: Transactions): Record<string, any> {
    const content = row.content as unknown
    return typeof content === "string" ? JSON.parse(content) : (content as Record<string, any>)
}

function workAttemptOf(content: Record<string, any>): Record<string, any> | undefined {
    return (content?.gcr_edits ?? []).find((e: { type: string }) => e.type === "work-attempt")
}

async function sign(statement: Record<string, unknown>) {
    const digest = Hashing.sha256(jcsCanonicalize(statement))
    const signature = await TxValidatorPool.getInstance().sign(
        getSharedState.signingAlgorithm,
        new TextEncoder().encode(digest),
    )
    return {
        statement,
        attestation: {
            signer: getSharedState.publicKeyHex,
            algorithm: getSharedState.signingAlgorithm,
            digest,
            signature: uint8ArrayToHex(signature.signature),
        },
    }
}

async function blockOf(number: number | null | undefined) {
    if (number === null || number === undefined) return null
    const block = await Chain.getBlockByNumber(number)
    return block ? { number, hash: block.hash } : { number, hash: null }
}

/** A pool row's content as jsonb, whether it was stored as an object or as an encoded string. */
const MEMPOOL_CONTENT =
    "CASE json_typeof(m.content) WHEN 'string' THEN (m.content #>> '{}')::jsonb ELSE m.content::jsonb END"
/** A transaction hash as stored: 64 hex digits, with or without 0x. */
const TX_HASH_PATTERN = /^(0x)?[0-9a-fA-F]{64}$/
/** A workId is a sha256 hex digest; anything far longer is refused unread. */
const WORK_ID_MAX_CHARS = 130

async function pendingForWork(workId: string): Promise<string | null> {
    // The pool row carrying this Work's attempt, found in SQL rather than by
    // reading the whole pool
    const row = await dataSource
        .getRepository(MempoolTx)
        .createQueryBuilder("m")
        .select(["m.hash"])
        .where(`(${MEMPOOL_CONTENT}) ->> 'type' = :type`, { type: "atomicWork" })
        .andWhere(`((${MEMPOOL_CONTENT}) -> 'gcr_edits') @> :attempt::jsonb`, {
            attempt: JSON.stringify([{ type: "work-attempt", workId }]),
        })
        .orderBy("m.timestamp", "ASC")
        .addOrderBy("m.hash", "ASC")
        .getOne()
    return row?.hash ?? null
}

/** The latest included transaction carrying an attempt at this Work, if any. */
async function includedAttempt(workId: string): Promise<Transactions | null> {
    return dataSource
        .getRepository(Transactions)
        .createQueryBuilder("tx")
        .where("tx.type = :type", { type: "atomicWork" })
        // `content` is a json column that may hold the transaction as an
        // encoded string rather than an object; read it either way.
        .andWhere(
            "((CASE json_typeof(tx.content) WHEN 'string' THEN (tx.content #>> '{}')::jsonb ELSE tx.content::jsonb END) -> 'gcr_edits') @> :attempt::jsonb",
            {
                attempt: JSON.stringify([{ type: "work-attempt", workId }]),
            },
        )
        .orderBy("tx.blockNumber", "DESC")
        .getOne()
}

async function stateOfWork(workId: string): Promise<Record<string, unknown>> {
    const row = await dataSource.getRepository(GCRAtomicWork).findOneBy({ workId })
    if (row) {
        const tx = await dataSource.getRepository(Transactions).findOneBy({ hash: row.txHash })
        // The winner's receipt says whether it committed or rolled its slots
        // back; both are final for this Work.
        const rolledBack = (row.receipt as { outcome?: unknown } | null)?.outcome === "rolled-back"
        return {
            workId,
            state: (rolledBack ? "included-rolled-back" : "included-committed") satisfies WorkState,
            txHash: row.txHash,
            attemptId: row.winnerAttemptId,
            receiptCommitment: row.receiptCommitment,
            block: await blockOf(tx?.blockNumber),
        }
    }
    // Included but not recorded as the winner: it failed or rolled back
    // during block execution, was charged its fee and nonce, and left no
    // ledger record. The chain still holds the transaction, so report that
    // rather than "unknown".
    const included = await includedAttempt(workId)
    if (included) {
        const content = parsedContent(included)
        return {
            workId,
            state: (String(included.status) === "failed"
                ? "included-failed"
                : "included-rolled-back") satisfies WorkState,
            txHash: included.hash,
            attemptId: workAttemptOf(content)?.attemptId ?? null,
            block: await blockOf(included.blockNumber),
        }
    }
    const pending = await pendingForWork(workId)
    // Not found is not "never": a Work this node has not seen may still be
    // included elsewhere, so absence is reported as indeterminate.
    return pending
        ? { workId, state: "pending" satisfies WorkState, txHash: pending }
        : { workId, state: "unknown" satisfies WorkState }
}

async function stateOfTx(hash: string): Promise<Record<string, unknown>> {
    const row = await dataSource.getRepository(Transactions).findOneBy({ hash })
    if (row) {
        const content = parsedContent(row)
        const attempt = workAttemptOf(content)
        const failed = String(row.status) === "failed"
        // Included and executed, but not the recorded winner: it rolled back
        // and was charged its fee and nonce.
        const winner = attempt
            ? await dataSource.getRepository(GCRAtomicWork).findOneBy({ workId: attempt.workId })
            : null
        const state: WorkState = failed
            ? "included-failed"
            : attempt?.attemptClass === "replay"
              ? "included-replay"
              : winner?.txHash === hash &&
                  (winner.receipt as { outcome?: unknown } | null)?.outcome !== "rolled-back"
                ? "included-committed"
                : "included-rolled-back"
        return {
            txHash: hash,
            workId: attempt?.workId ?? null,
            attemptId: attempt?.attemptId ?? null,
            state,
            block: await blockOf(row.blockNumber),
        }
    }
    if (await Mempool.findByHash(hash)) return { txHash: hash, state: "pending" satisfies WorkState }
    return { txHash: hash, state: "unknown" satisfies WorkState }
}

export const atomicWorkHandlers: Record<string, NodeCallHandler> = {
    /**
     * What this node enforces for atomic Works. Advertised only once the
     * `atomicWork` fork is active: before that the node executes no Work,
     * and saying otherwise would invite submitters to sign one.
     */
    getAtomicWorkCapability: async (_data, response) => {
        if (!active()) {
            response.result = 200
            response.response = { advertised: false }
            return response
        }
        const capability = atomicWorkCapability(String(getSharedState.version), DEFAULT_ATOMIC_WORK_LIMITS)
        response.result = 200
        response.response = {
            advertised: true,
            capability,
            digest: capabilityDigest(capability, CAPABILITY_DOMAIN),
        }
        return response
    },

    /**
     * A Work's receipt, as committed on chain, with the block it landed in
     * and the slots it moved. The commitment is recomputed on the way out, so
     * the answer carries its own integrity check.
     */
    getAtomicWorkReceipt: async (data, response, sender, clientIP) => {
        if (!active()) return notActive(response)
        const workId = data?.workId
        if (typeof workId !== "string" || !workId) {
            response.result = 400
            response.response = "workId is required"
            return response
        }
        if (workId.length > WORK_ID_MAX_CHARS) {
            response.result = 400
            response.response = "malformed workId"
            return response
        }
        return atomicWorkReads.run(callerKey(sender, clientIP), async () => {
            try {
                const row = await dataSource.getRepository(GCRAtomicWork).findOneBy({ workId })
                if (!row?.receipt) {
                    response.result = 404
                    response.response = "no committed receipt for this Work on this node"
                    return response
                }
                const profile = atomicWorkProfile(row.receipt.profile as string)
                const recomputed = profile
                    ? computeReceiptCommitment(row.receipt, profile.domains.workReceipt)
                    : null
                const tx = await dataSource.getRepository(Transactions).findOneBy({ hash: row.txHash })
                const slots = await dataSource.getRepository(GCRResourceSlot).findBy({ workId })

                response.result = 200
                response.response = {
                    workId,
                    receipt: row.receipt,
                    receiptCommitment: row.receiptCommitment,
                    operationReceiptRoot: row.operationReceiptRoot,
                    verified: recomputed !== null && recomputed === row.receiptCommitment,
                    txHash: row.txHash,
                    block: await blockOf(tx?.blockNumber),
                    slots: slots.map(s => s.record),
                }
            } catch (error) {
                log.error(`[atomicWork] receipt lookup failed: ${error}`)
                response.result = 500
                response.response = "receipt lookup failed"
            }
            return response
        })
    },

    /**
     * Where a Work, or a Work transaction, stands: committed, replayed,
     * included as failed, pending, or unknown to this node. Signed by the
     * node, with the height it answered at.
     */
    getAtomicWorkStatus: async (data, response, sender, clientIP) => {
        if (!active()) return notActive(response)
        const workId = data?.workId
        const txHash = data?.txHash
        if ((typeof workId !== "string" || !workId) && (typeof txHash !== "string" || !txHash)) {
            response.result = 400
            response.response = "workId or txHash is required"
            return response
        }
        if (
            (typeof txHash === "string" && txHash && !TX_HASH_PATTERN.test(txHash)) ||
            (typeof workId === "string" && workId.length > WORK_ID_MAX_CHARS)
        ) {
            response.result = 400
            response.response = "malformed workId or txHash"
            return response
        }
        return atomicWorkReads.run(callerKey(sender, clientIP), async () => {
            try {
                const status = typeof txHash === "string" && txHash ? await stateOfTx(txHash) : await stateOfWork(workId)
                response.result = 200
                response.response = await sign({
                    ...status,
                    observedAtHeight: getSharedState.lastBlockNumber ?? 0,
                })
            } catch (error) {
                log.error(`[atomicWork] status lookup failed: ${error}`)
                response.result = 500
                response.response = "status lookup failed"
            }
            return response
        })
    },
}
