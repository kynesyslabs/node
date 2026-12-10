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
import { chargeMerge } from "./mergeBudget"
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
} from "src/libs/blockchain/mempoolLimits"

// Bounds the hellos one call can start.
const MAX_ANNOUNCED_PEERS = 200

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

    static async handleMempool(content: any, sender = ""): Promise<any> {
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

        const overBudget = chargeMerge(sender, txs.length)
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
            response = await Mempool.receive(txs, true, {
                from: sender,
                round: envelope?.blockRef,
                mergePeer: sender,
            })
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
            const pending = (response.mempool as Array<{ hash: string }>)
                .filter(tx => after === null || tx.hash > after)
                .sort((a, b) => (a.hash < b.hash ? -1 : a.hash > b.hash ? 1 : 0))
            const replyTxs = capMergeReply(pending)
            responsePayload = {
                txs: replyTxs,
                peerlist: await localPeerlistContribution(envelope.blockRef),
                ...(replyTxs.length < pending.length ? { more: true } : {}),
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

        const announced: Peer[] = []
        const seen = new Set<string>()
        for (const entry of content.slice(0, MAX_ANNOUNCED_PEERS)) {
            const identity = entry?.identity
            const url = entry?.connection?.string
            if (
                typeof identity !== "string" ||
                typeof url !== "string" ||
                seen.has(identity)
            ) {
                continue
            }
            seen.add(identity)
            announced.push(new Peer(url, identity))
        }

        await PeerManager.getInstance().setPeers(announced)
        return { extra: { peerlistState: "merged" }, requireReply, response: true }
    }
}
