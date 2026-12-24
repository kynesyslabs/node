/* eslint-disable no-unused-vars */
/* LICENSE

© 2023 by KyneSys Labs, licensed under CC BY-NC-ND 4.0

Full license text: https://creativecommons.org/licenses/by-nc-nd/4.0/legalcode
Human readable license: https://creativecommons.org/licenses/by-nc-nd/4.0/

KyneSys Labs: https://www.kynesys.xyz/

*/

import type { Transaction, L2PSTransaction } from "@kynesyslabs/demosdk/types"
import {
    ExecutionResult,
    ValidityData,
    XMScript,
    ConsensusRequest,
    RPCResponse,
} from "@kynesyslabs/demosdk/types"
import _ from "lodash"
import log from "src/utilities/logger"
import { chargeMerge, inPeerMergeQueue, reserveMergeBytes } from "./mergeBudget"
import { getSharedState } from "src/utilities/sharedState"
import PeerManager from "src/libs/peer/PeerManager"
import Mempool from "src/libs/blockchain/mempool"
import handleL2PS from "./routines/transactions/handleL2PS"
import handleDemosWorkRequest from "./routines/transactions/demosWork/handleDemosWorkRequest"
import multichainDispatcher from "src/features/multichain/XMDispatcher"
import { DemoScript } from "@kynesyslabs/demosdk/types"
import { Peer } from "../peer"
import { emptyResponse } from "./rpcDispatch"

import {
    contributePeerlist,
    localPeerlistContribution,
} from "src/libs/consensus/v2/routines/peerlistMerge"
import { handleValidateTransaction } from "./endpointValidation"
import { handleExecuteTransaction } from "./endpointExecution"
import { handleConsensusRequest } from "./endpointConsensus"
import { handleL2PSHashUpdate } from "./endpointL2PSHash"
import { isMergePeerEligible } from "src/libs/consensus/mergePeerEligibility"
import {
    capMergeReply,
    getMempoolLimits,
    txWireBytes,
} from "src/libs/blockchain/mempoolLimits"
import { audienceKey } from "./peerHttpAuth"

// Bounds per-call and per-window peerlist announcements per sender.
const MAX_ANNOUNCED_PEERS = 200
export const PEERLIST_SENDER_COOLDOWN_MS = 15_000
export const PEERLIST_WINDOW_MS = 60_000
export const PEERLIST_MAX_PEERS_PER_WINDOW = 200
const MAX_PEERLIST_SENDER_ENTRIES = 1024

interface PeerlistSenderState {
    lastCallAt: number
    windowStart: number
    announcedInWindow: number
}

const peerlistSenderState = new Map<string, PeerlistSenderState>()

// eslint-disable-next-line @typescript-eslint/naming-convention
export function __resetPeerlistBudget(): void {
    peerlistSenderState.clear()
}

function peerlistBudgetFor(
    sender: string,
    now: number,
): { remaining: number; record: (announcedCount: number) => void } | null {
    const key = audienceKey(sender)
    let state = peerlistSenderState.get(key)
    if (state) {
        if (now - state.lastCallAt < PEERLIST_SENDER_COOLDOWN_MS) {
            return null
        }
        if (now - state.windowStart >= PEERLIST_WINDOW_MS) {
            state.windowStart = now
            state.announcedInWindow = 0
        }
    }
    const remaining = PEERLIST_MAX_PEERS_PER_WINDOW - (state ? state.announcedInWindow : 0)
    if (remaining <= 0) {
        return null
    }
    return {
        remaining,
        record(announcedCount: number) {
            if (!state) {
                if (peerlistSenderState.size >= MAX_PEERLIST_SENDER_ENTRIES) {
                    for (const [k, s] of peerlistSenderState) {
                        if (
                            now - s.lastCallAt >= PEERLIST_SENDER_COOLDOWN_MS &&
                            now - s.windowStart >= PEERLIST_WINDOW_MS
                        ) {
                            peerlistSenderState.delete(k)
                        }
                    }
                }
                state = {
                    lastCallAt: now,
                    windowStart: now,
                    announcedInWindow: announcedCount,
                }
                peerlistSenderState.set(key, state)
            } else {
                state.lastCallAt = now
                state.announcedInWindow += announcedCount
            }
        },
    }
}

/**
 * ServerHandlers facade — delegates to focused sub-modules:
 *   endpointValidation.ts  — tx validation + GCR checks
 *   endpointExecution.ts   — tx execution + mempool/DTR
 *   endpointConsensus.ts   — consensus request handling
 *   endpointL2PSHash.ts    — L2PS hash update handling
 */
export default class ServerHandlers {
    // ── Delegated to sub-modules ──────────────────────────────
    static async handleValidateTransaction(
        tx: Transaction,
        sender: string,
        options?: { local?: boolean },
    ): Promise<ValidityData> {
        return handleValidateTransaction(tx, sender, options)
    }

    static async handleExecuteTransaction(
        validatedData: ValidityData,
        sender: string,
    ): Promise<ExecutionResult> {
        return handleExecuteTransaction(validatedData, sender)
    }

    static async handleConsensusRequest(
        request: ConsensusRequest,
    ): Promise<RPCResponse> {
        return handleConsensusRequest(request)
    }

    static async handleL2PSHashUpdate(tx: Transaction): Promise<RPCResponse> {
        return handleL2PSHashUpdate(tx)
    }

    // ── Simple proxy methods ──────────────────────────────────
    static async handleXMChainOperation(xmscript: XMScript) {
        log.debug("[XMChain] Handling XM Chain Operation...")
        return await multichainDispatcher.digest(xmscript)
    }

    static async handleXMChainSignedPayload(content: any): Promise<any> {
        // TODO Probably to take out
    }

    static async handleDemosWorkRequest(content: DemoScript) {
        let response: RPCResponse = _.cloneDeep(emptyResponse)
        response = await handleDemosWorkRequest(content)
        return response
    }

    static async handleSubnetTx(content: L2PSTransaction) {
        let response: RPCResponse = _.cloneDeep(emptyResponse)
        response = await handleL2PS(content)
        return response
    }

    static async handleL2PS(content: any): Promise<RPCResponse> {
        return await handleL2PS(content)
    }

    static async handleMessage(content: any): Promise<any> {
        let extra: any
        const requireReply = false
        const response = "Not Yet Implemented"
        return { extra, requireReply, response }
    }

    static async handleStorage(): Promise<any> {
        const extra = { storageState: "mocked" }
        const requireReply = true
        const response = {}
        return { extra, requireReply, response }
    }

    static async handleMempool(
        content: any,
        sender = "",
        wire?: { rawBytes?: number; reservedBytes?: number },
    ): Promise<any> {
        // This is the consensus mempool merge between committee members. It
        // admits txs on signature and coherence alone, with no nonce, balance
        // or fee check (a balance check under `mempoolBalanceCheck`), because the sending validator already admitted them;
        // open to anyone it is a free way to fill the pool. Every transport
        // that reaches it passes the sender it authenticated, so the gate
        // lives here: only a node shard selection would admit may merge.
        if (!(await isMergePeerEligible(sender))) {
            return {
                result: 401,
                response: "Mempool exchange is limited to validators",
                extra: "Mempool not merged",
                requireReply: false,
            }
        }

        // Charge request bytes against the merge budget before validating the
        // payload shape, unless a prior HTTP layer already reserved them.
        let reservedBytes = wire?.reservedBytes
        if (reservedBytes === undefined) {
            const rawBytes = wire?.rawBytes ?? txWireBytes(content)
            const overBytes = reserveMergeBytes(sender, rawBytes)
            if (overBytes) {
                log.debug(
                    `[handleMempool] merge from ${sender} over budget (${overBytes}); not merged`,
                )
                return {
                    result: 429,
                    response: "Mempool exchange over budget",
                    extra: "Mempool not merged",
                    requireReply: false,
                }
            }
            reservedBytes = rawBytes
        }

        const envelope =
            Array.isArray(content) &&
            content.length === 1 &&
            content[0] &&
            Array.isArray(content[0].txs)
                ? content[0]
                : null
        const txs: Transaction[] = envelope ? envelope.txs : content

        // Senders split their pool into requests of at most the pool cap, so
        // a longer list is not from an honest node and is not worth
        // validating.
        if (!Array.isArray(txs) || txs.length > getMempoolLimits().maxTxs) {
            return {
                result: 400,
                response: "Invalid mempool payload",
                extra: "Mempool not merged",
                requireReply: false,
            }
        }

        // The hashes of the sender's pool: what it holds is not sent back,
        // and it is told which of them this node lacks.
        const have: string[] | null =
            envelope && Array.isArray(envelope.have) ? envelope.have : null
        if (
            have &&
            (have.length > getMempoolLimits().maxTxs ||
                have.some(hash => typeof hash !== "string" || hash.length > 128))
        ) {
            return {
                result: 400,
                response: "Invalid mempool payload",
                extra: "Mempool not merged",
                requireReply: false,
            }
        }

        const overBudget = chargeMerge(sender, txs, reservedBytes)
        if (overBudget) {
            log.debug(
                `[handleMempool] merge from ${sender} over budget (${overBudget}); not merged`,
            )
            return {
                result: 429,
                response: "Mempool exchange over budget",
                extra: "Mempool not merged",
                requireReply: false,
            }
        }

        let response: { success: boolean; mempool: unknown[] } = {
            success: false,
            mempool: [],
        }

        try {
            // The request vouches for the identity txs it carries, in the
            // round the sender names (see identityQuorum).
            const queued = await inPeerMergeQueue(sender, () =>
                Mempool.receive(txs, true, {
                    from: sender,
                    round: envelope?.blockRef,
                    mergePeer: sender,
                }),
            )
            if (queued === null) {
                return {
                    result: 429,
                    response: "Mempool exchange busy",
                    extra: "Mempool not merged",
                    requireReply: false,
                }
            }
            response = queued.value
        } catch (error) {
            log.error("[handleMempool] Error receiving mempool: " + error)
        }

        // The contribution feeds the secretary's merge only, so it is
        // recorded independently of what happens to the transactions.
        if (envelope && sender) {
            await contributePeerlist(envelope.blockRef, sender, envelope.peerlist)
        }

        // The reply is one frame. Our own requests carry only the pool we
        // had when our round began, not what other members merged into it
        // since, so the rest is paged: in hash order, from just past the
        // caller's `after`, with `more` set while some is left.
        let responsePayload: unknown
        if (envelope) {
            const after =
                typeof envelope.after === "string" ? envelope.after : null
            const held = have ? new Set(have) : null
            const pending = (response.mempool as Array<{ hash: string }>)
                .filter(tx => (after === null || tx.hash > after) && !held?.has(tx.hash))
                .sort((a, b) => (a.hash < b.hash ? -1 : a.hash > b.hash ? 1 : 0))
            const replyTxs = capMergeReply(pending)
            responsePayload = {
                txs: replyTxs,
                peerlist: await localPeerlistContribution(envelope.blockRef),
                ...(replyTxs.length < pending.length ? { more: true } : {}),
                ...(have && response.success ? { want: await Mempool.unpooledAtRound(have) } : {}),
            }
        } else {
            responsePayload = capMergeReply(response.mempool)
        }

        const ourId = getSharedState.publicKeyHex
        const ourDate = new Date().toISOString()

        return {
            result: response.success ? 200 : 400,
            response: responsePayload,
            extra:
                (response.success ? "Mempool received" : "Mempool not merged") +
                ` by: ${ourId} at ${ourDate}`,
            requireReply: false,
        }
    }

    /**
     * Discovery from a validator: the submitted list contributes addresses of
     * peers we do not know yet, each of which is verified with a hello before
     * it is listed. Nothing else in the list (sync, status, verification) is
     * read. `peerlist` is served to validators, the senders the mempool merge
     * admits; a node that is not a validator announces itself with its own
     * hello.
     */
    static async handlePeerlist(content: unknown, sender = ""): Promise<any> {
        const requireReply = false

        if (!Array.isArray(content) || !(await isMergePeerEligible(sender))) {
            return {
                extra: { peerlistState: "rejected" },
                requireReply,
                response: false,
            }
        }

        const budget = peerlistBudgetFor(sender, Date.now())
        if (!budget) {
            return {
                result: 429,
                extra: { peerlistState: "rejected" },
                requireReply,
                response: false,
            }
        }

        const announced: Peer[] = []
        const seen = new Set<string>()
        const limit = Math.min(MAX_ANNOUNCED_PEERS, budget.remaining)
        for (const entry of content.slice(0, MAX_ANNOUNCED_PEERS)) {
            if (announced.length >= limit) {
                break
            }
            const identity = entry?.identity
            const url = entry?.connection?.string
            if (typeof identity !== "string" || typeof url !== "string") {
                continue
            }
            const normalized = audienceKey(identity)
            if (seen.has(normalized)) {
                continue
            }
            seen.add(normalized)
            announced.push(new Peer(url, identity))
        }

        budget.record(announced.length)
        if (announced.length > 0) {
            await PeerManager.getInstance().setPeers(announced)
        }
        return { extra: { peerlistState: "merged" }, requireReply, response: true }
    }
}
