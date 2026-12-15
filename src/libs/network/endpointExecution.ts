import Chain from "src/libs/blockchain/chain"
import { verifyValidityDataSignature } from "@/libs/blockchain/validation/validityData"
import type { L2PSTransaction } from "@kynesyslabs/demosdk/types"
import { getSharedState } from "src/utilities/sharedState"
import _ from "lodash"
import {
    ExecutionResult,
    ValidityData,
    XMScript,
    IWeb2Payload,
    EnumWeb2Actions,
} from "@kynesyslabs/demosdk/types"
import log from "src/utilities/logger"
import { sanitizeForLog } from "src/utilities/logSafe"
import handleDemosWorkRequest from "./routines/transactions/demosWork/handleDemosWorkRequest"
import { demoScriptRefusal } from "./routines/transactions/demosWork/scriptLimits"
import multichainDispatcher from "src/features/multichain/XMDispatcher"
import {
    demoScriptXmOperations,
    takeXmRun,
    XM_OP_BURST,
    xmScriptOperations,
} from "src/features/multichain/xmRunBudget"
import { DemoScript } from "@kynesyslabs/demosdk/types"
import HandleGCR, { withDerivedFeeEdits } from "../blockchain/gcr/handleGCR"
import { tlsnAdmissionCopy } from "../blockchain/gcr/tlsnTransitions"
import { inBroadcastSlot, refusedAfterCheck } from "@/libs/tlsnotary/broadcastChecks"
import { isForkActive } from "@/forks/forkGates"
import { handleWeb2ProxyRequest } from "./routines/transactions/handleWeb2ProxyRequest"
import {
    attestedWeb2Response,
    claimedResultMatches,
} from "./routines/transactions/web2AttestedResponse"
import { parseWeb2ProxyRequest } from "../utils/web2RequestUtils"
import { web2CallerForAddress } from "@/features/web2/web2FetchLimiter"
import {
    credentialFieldsInDemoScript,
    credentialFieldsInWeb2Payload,
    headersForReplay,
} from "@/features/web2/sanitizeWeb2Request"
import {
    FEATURE_DISABLED,
    featureDisabledMessage,
    type OutboundFeature,
} from "./outboundSwitches"
import handleIdentityRequest from "./routines/transactions/handleIdentityRequest"
import { identityReplyExtra } from "./routines/transactions/identityReply"
import {
    ucrypto,
    uint8ArrayToHex,
} from "@kynesyslabs/demosdk/encryption"
import { NativeBridgeOperationCompiled } from "@kynesyslabs/demosdk/bridge"
import handleNativeBridgeTx from "./routines/transactions/handleNativeBridgeTx"
import { gossipSizeRefusal, submitValidatedTx } from "./txSubmission"
import {
    claimOutboundRun,
    outboundAdmissionRefusal,
    releaseOutboundRun,
} from "./outboundAdmission"
import GossipManager from "src/libs/gossip/GossipManager"
import { isSelfStaked } from "src/libs/consensus/stakedSet"
import handleL2PS from "./routines/transactions/handleL2PS"

import {
    isReferenceBlockAllowed,
    isReferenceBlockAllowedAt,
    signedReferenceBlock,
} from "@/libs/blockchain/referenceBlockWindow"
import Mempool from "src/libs/blockchain/mempool"
import { ErrorCode } from "@/errors"

/**
 * How an accepted transaction left this node. "mempool" is the only path
 * now: a staked node admits the tx itself and publishes it on the tx topic.
 */
export type BroadcastDisposition = "mempool"

/**
 * Names the accepted transaction and the path that took it, in `extra`
 * next to `confirmationBlock`, so a client can check the node took the
 * bytes it signed without matching message text. `response` is left
 * alone: per-type handlers put their own result there.
 */
export function withDisposition<T extends { extra?: unknown }>(
    reply: T,
    hash: string,
    disposition: BroadcastDisposition,
): T {
    const extra =
        reply.extra && typeof reply.extra === "object" ? reply.extra : {}
    return { ...reply, extra: { ...extra, hash, disposition } }
}

/** Marks `result` refused when the operator switched `feature` off. */
function refusedAsDisabled(
    result: ExecutionResult,
    feature: OutboundFeature,
): boolean {
    const message = featureDisabledMessage(feature)
    if (!message) return false
    result.success = false
    result.response = { error: FEATURE_DISABLED, message }
    result.extra = { error: FEATURE_DISABLED, message }
    return true
}

/**
 * Marks `result` refused when `account` has no XM budget left for
 * `operations` operations; otherwise they are counted against it, before any
 * goes out, so a run refused after its reads still spends its share.
 */
function refusedByXmBudget(
    result: ExecutionResult,
    account: string,
    operations: number,
): boolean {
    const retryAfterMs = takeXmRun(account, operations)
    if (retryAfterMs === 0) return false
    const message = Number.isFinite(retryAfterMs)
        ? `Too many XM operations from this account; retry in ${Math.ceil(retryAfterMs / 1000)}s`
        : `Too many XM operations in one tx: at most ${XM_OP_BURST}`
    result.success = false
    result.response = { error: "XM_RATE_LIMITED", message }
    result.extra = {
        error: "XM_RATE_LIMITED",
        message,
        ...(Number.isFinite(retryAfterMs) ? { retryAfterMs } : {}),
    }
    return true
}

/**
 * Marks `result` refused when a signed tx carries credentials: it is stored on
 * chain verbatim, so the node cannot strip them, only refuse the tx.
 */
function refusedForCredentials(
    result: ExecutionResult,
    txType: string,
    credentials: string[],
    hint: string,
): boolean {
    if (credentials.length === 0) return false
    const message =
        `${txType} tx carries credentials that would be stored on chain: ` +
        credentials.join(", ") +
        `. ${hint}`
    result.success = false
    result.response = { error: "WEB2_CREDENTIALS_IN_TX", message }
    result.extra = { error: "WEB2_CREDENTIALS_IN_TX", message }
    return true
}

/**
 * Marks `result` refused when the reference block is outside the window at
 * our head, or outside the window of the block the mempool would queue the
 * tx for: during a consensus round, the block after the one being forged.
 * Best effort at broadcast: it uses this node's head and round state at the
 * time of the check, so a node that is behind the network, a validator that
 * is not in the current round's committee (it leaves the round at once), a
 * round that starts before the tx is queued, or a block-capped pool that holds
 * the tx past the queued block can still let one through; a round that fails
 * before the tx is queued can refuse one that would have been included.
 */
function refusedForReferenceBlock(
    result: ExecutionResult,
    referenceBlock: number,
    head: number,
): boolean {
    if (!isReferenceBlockAllowed(referenceBlock, head)) {
        log.error(
            "[handleExecuteTransaction] Invalid transaction reference block: " +
                referenceBlock +
                " - " +
                head,
        )
        result.success = false
        result.response = false
        result.extra = "Invalid block reference"
        return true
    }

    const targetBlock = Mempool.nextBlockRef()
    if (isReferenceBlockAllowedAt(referenceBlock, targetBlock, head)) {
        return false
    }
    const error = ErrorCode.TX_REFERENCE_BLOCK_OUT_OF_RANGE_AT_INCLUSION
    const message =
        `Reference block ${referenceBlock} is outside the window of block ` +
        `${targetBlock}, the block this transaction would be included in. ` +
        "The reference block is signed: sign the transaction again, then confirm and broadcast it."
    log.error("[handleExecuteTransaction] " + message)
    result.success = false
    result.response = { error, message }
    result.extra = { error, message }
    return true
}

/**
 * Marks `result` refused when the tx's signed edits would not apply on our
 * state, or when this node does not take client txs (an unstaked node in
 * production).
 */
async function refusedBySimulation(
    result: ExecutionResult,
    queriedTx: ValidityData["data"]["transaction"],
): Promise<boolean> {
    // Under tlsnVerified a TLSNotary tx is simulated with the edit the
    // block will derive for it, so a store the block would refuse or
    // fail is refused here, before it pays. The copy is the block's:
    // the derived fee edits first, the TLSNotary edit last.
    const tlsn = tlsnAdmissionCopy(queriedTx, withDerivedFeeEdits(queriedTx))
    if (tlsn.ok === false) {
        log.error(`[handleExecuteTransaction] TLSNotary tx refused: ${tlsn.reason}`)
        result.success = false
        result.response = false
        result.extra = { error: tlsn.reason, ...(tlsn.retryable === true ? { retryable: true } : {}) }
        return true
    }
    const link = queriedTx.content.type === "identity" && (queriedTx.content.data as any)?.[1]?.method === "tlsn_identity_assign" &&
        isForkActive("tlsnVerified", getSharedState.lastBlockNumber ?? 0) // its RPC check takes a slot (handleIdentityRequest); this verifies it again
    const simulate = async () => HandleGCR.applyTransaction(
        await HandleGCR.prepareEntities([tlsn.tx]),
        tlsn.tx,
        false,
        true,
    )
    const simulateResult = link ? await inBroadcastSlot(simulate) : await simulate()
    if ("busy" in simulateResult) { // retryable, and not kept (refusedAfterCheck)
        result.success = false
        result.response = false
        result.extra = { error: simulateResult.busy, retryable: true }
        return true
    }

    if (!simulateResult.success) {
        refusedAfterCheck(queriedTx.hash, simulateResult.message)
        log.error("[handleExecuteTransaction] Failed to apply GCREdit")
        log.error(simulateResult.message)
        result.success = false
        result.response = false
        result.extra = {
            error: "Failed to apply GCREdit: " + simulateResult.message,
        }
        return true
    }

    // Only staked validators change network state. An unstaked node
    // rejects client txs outright; there is no relay path any more.
    if (getSharedState.PROD && !(await isSelfStaked())) {
        refusedAfterCheck(queriedTx.hash)
        result.success = false
        result.response = {
            message:
                "This node is not a staked validator and does not accept transactions; submit to a validator RPC",
        }
        result.extra = { error: "NOT_A_VALIDATOR" }
        return true
    }
    return false
}

/** Error code of a broadcast whose outbound operations already ran here. */
export const OUTBOUND_ALREADY_RUN = "OUTBOUND_ALREADY_RUN"

/**
 * Marks `result` refused when the tx would be refused after its outbound
 * calls for a reason already known now: the dry-run admission, the GCR
 * simulation, the staked check. Those calls reach other chains or origins
 * and cannot be taken back, so every refusal that does not depend on their
 * result runs first. With `claim`, it also refuses a tx whose outbound
 * operations this node already ran, so a re-broadcast never repeats them.
 */
async function refusedBeforeOutbound(
    result: ExecutionResult,
    validatedData: ValidityData,
    queriedTx: ValidityData["data"]["transaction"],
    run: { claim: boolean; referenceBlock: number; head: number },
): Promise<boolean> {
    const refusal = await outboundAdmissionRefusal(validatedData, queriedTx)
    if (refusal) {
        log.error(
            `[handleExecuteTransaction] refusing ${queriedTx.hash} before its outbound calls: ${refusal}`,
        )
        result.success = false
        result.response = { message: "Failed to add transaction to mempool" }
        result.extra = {
            confirmationBlock: null,
            lastBlockNumber: getSharedState.lastBlockNumber,
            error: refusal,
        }
        return true
    }
    if (await refusedBySimulation(result, queriedTx)) return true
    if (
        run.claim &&
        !claimOutboundRun(queriedTx.hash, run.referenceBlock, run.head)
    ) {
        const message =
            "This node already ran the outbound operations of this transaction; " +
            "they are not sent twice. Sign a new transaction to try again."
        result.success = false
        result.response = { error: OUTBOUND_ALREADY_RUN, message }
        result.extra = { error: OUTBOUND_ALREADY_RUN, message }
        return true
    }
    return false
}

export async function handleExecuteTransaction(
    validatedData: ValidityData,
    sender: string,
): Promise<ExecutionResult> {
    const result: ExecutionResult = {
        success: true,
        response: null,
        extra: null,
        require_reply: false,
    }

    const ourKey = (await ucrypto.getIdentity(getSharedState.signingAlgorithm))
        .publicKey

    const hexOurKey = uint8ArrayToHex(ourKey as Uint8Array)
    // Who signed the envelope, and that the signature holds, before any copy
    // or other work on the transaction: the request is unauthenticated.
    if (validatedData.rpc_public_key?.data !== hexOurKey) {
        log.warning(
            "[handleExecuteTransaction] Invalid validityData signature key (not us) 💀",
        )
        result.success = false
        result.response = false
        result.extra = "Invalid signature key"
        return result
    }

    const handleVerifyStart = Date.now()
    let verifierBusy = false
    const signatureValid = await verifyValidityDataSignature(
        validatedData,
        () => {
            verifierBusy = true
        },
        { unlessBusy: true },
    )

    const handleVerifyEnd = Date.now()
    log.only(
        `[SERVER] Transaction verified in ${handleVerifyEnd - handleVerifyStart}ms`,
    )

    if (verifierBusy) {
        result.success = false
        result.response = false
        result.extra = "This node is busy verifying signatures; send the transaction again shortly"
        return result
    }

    if (!signatureValid) {
        log.error(
            "[handleExecuteTransaction] Invalid validityData signature: " +
                sanitizeForLog(validatedData.signature?.data) +
                " - " +
                sanitizeForLog(validatedData.rpc_public_key?.data),
        )
        result.success = false
        result.response = false
        result.extra = "Invalid signature"
        return result
    }

    const queriedTx = _.cloneDeep(validatedData.data.transaction)
    if (!queriedTx.blockNumber) {
        log.warning(
            "[handleExecuteTransaction] Queried tx has no block number: " +
                queriedTx.hash,
        )
        const lastBlockNumber = await Chain.getLastBlockNumber()
        queriedTx.blockNumber = lastBlockNumber + 1
        log.warning(
            "[handleExecuteTransaction] Queried tx block number set to: " +
                queriedTx.blockNumber,
        )
    }

    // The signed value, not the envelope's copy; -1 fails the window check.
    const blockNumber =
        signedReferenceBlock(validatedData.data.transaction) ?? -1
    const handleBlockNumberStart = Date.now()
    const lastBlockNumber = await Chain.getLastBlockNumber()
    const handleBlockNumberEnd = Date.now()
    log.only(
        `[SERVER] Read last block number in ${handleBlockNumberEnd - handleBlockNumberStart}ms`,
    )

    if (refusedForReferenceBlock(result, blockNumber, lastBlockNumber)) {
        return result
    }

    if (!validatedData.data.valid) {
        log.error(
            "[handleExecuteTransaction] Invalid validityData: " +
                validatedData.data.message,
        )
        result.success = false
        result.response = false
        result.extra = validatedData.data.message
        return result
    }

    // l2psEncryptedTx returns before submission and never reaches the tx topic.
    const sizeRefusal =
        GossipManager.isEnabled() &&
        validatedData.data.transaction?.content?.type !== "l2psEncryptedTx"
            ? gossipSizeRefusal(validatedData)
            : null
    if (sizeRefusal) {
        result.success = false
        result.response = {
            message: "Failed to add transaction to mempool",
        }
        result.extra = {
            confirmationBlock: null,
            lastBlockNumber: getSharedState.lastBlockNumber,
            error: sizeRefusal,
        }
        return result
    }

    const cloneTxStart = Date.now()
    const tx = _.cloneDeep(validatedData.data.transaction)
    const cloneTxEnd = Date.now()
    log.only(`[SERVER] Cloned tx in ${cloneTxEnd - cloneTxStart}ms`)
    // An identity or native tx this node holds or applied is refused before it is checked again, with the reply the mempool's refusal gets below (Mempool.addTransaction).
    // So is an identity tx whose nonce is taken: the pool would refuse it after its proofs were verified, which a replay would buy for free.
    const known = tx.content.type !== "identity" && tx.content.type !== "native" ? null
        : (await Chain.checkTxExists(tx.hash)) ? "Transaction already executed"
        : (await Mempool.checkTransactionByHash(tx.hash)) ? "Transaction already in mempool"
        : tx.content.type === "identity" ? await Mempool.pendingNonceRefusal(tx) : null
    if (known) {
        result.success = false
        result.response = { message: "Failed to add transaction to mempool" }
        result.extra = { confirmationBlock: null, lastBlockNumber: getSharedState.lastBlockNumber, error: known }
        return result
    }
    let payload: DemoScript | any

    // Newer than some SDK builds' type union, so matched ahead of the switch.
    // The simulated apply below decides: while the atomicWork fork is
    // dormant it refuses every Work, so nothing reaches the mempool.
    if ((tx.content.type as string) === "atomicWork") {
        result.response = {
            message: "Transaction applied, waiting for confirmation",
        }
        result.success = true
    }

    const outboundRun = {
        claim: true,
        referenceBlock: blockNumber,
        head: lastBlockNumber,
    }

    switch (tx.content.type as string) {
        case "crosschainOperation": {
            if (refusedAsDisabled(result, "xm")) break
            if (refusedByXmBudget(result, String(tx.content.from), xmScriptOperations(tx.content.data?.[1]))) {
                break
            }
            if (await refusedBeforeOutbound(result, validatedData, queriedTx, outboundRun)) {
                return result
            }
            payload = tx.content.data
            const xmResult = await multichainDispatcher.digest(
                payload[1] as XMScript,
            )
            // A partial run is admitted: the tx records what reached other
            // chains. A run where every operation failed is refused; its
            // claim is released only when no operation ran at all, since an
            // executor may report an error after its transaction went out.
            result.success = xmResult.success === true
            if (!result.success && Object.keys(xmResult.results ?? {}).length === 0) {
                releaseOutboundRun(queriedTx.hash)
            }
            result.response = {
                message: xmResult.message,
                results: xmResult.results,
                ...("outcomes" in xmResult ? { outcomes: xmResult.outcomes } : {}),
            }
            break
        }

        case "subnet": {
            payload = tx.content.data
            const subnetResult = await handleL2PS(tx as L2PSTransaction)
            result.response = subnetResult
            break
        }

        case "l2psEncryptedTx": {
            log.debug("[handleExecuteTransaction] Processing L2PS Encrypted Tx")

            if (!tx.signature?.data) {
                log.error(
                    "[handleExecuteTransaction] L2PS tx rejected: missing signature",
                )
                result.success = false
                result.response = {
                    error: "L2PS transaction requires valid signature",
                }
                break
            }

            const l2psPayload = tx.content?.data?.[1]
            if (!l2psPayload || typeof l2psPayload !== "object") {
                log.error(
                    "[handleExecuteTransaction] L2PS tx rejected: invalid payload structure",
                )
                result.success = false
                result.response = { error: "Invalid L2PS payload structure" }
                break
            }

            const senderAddress =
                tx.content?.from || tx.content?.from_ed25519_address
            if (!senderAddress) {
                log.error(
                    "[handleExecuteTransaction] L2PS tx rejected: missing sender address",
                )
                result.success = false
                result.response = {
                    error: "L2PS transaction requires sender address",
                }
                break
            }

            const l2psResult = await handleL2PS(tx as L2PSTransaction)
            result.response = l2psResult
            if (l2psResult.result === 200) {
                result.success = true
                // Accepted into this node's L2PS mempool; named like every
                // other acceptance so clients read one shape.
                return withDisposition(result, tx.hash, "mempool")
            } else {
                result.success = false
            }
            break
        }

        case "web2Request": {
            if (refusedAsDisabled(result, "web2")) break
            const handleWeb2RequestStart = Date.now()
            payload = tx.content.data[1] as IWeb2Payload
            if (
                refusedForCredentials(
                    result,
                    "web2Request",
                    credentialFieldsInWeb2Payload(payload),
                    "Pass the token as the request's authorization option, not in the signed tx.",
                )
            ) {
                break
            }
            if (
                await refusedBeforeOutbound(result, validatedData, queriedTx, {
                    ...outboundRun,
                    claim: false,
                })
            ) {
                return result
            }
            const recorded = payload?.message?.web2Request
            const attested = attestedWeb2Response(
                payload?.message?.sessionId,
                recorded?.raw,
                recorded?.result,
            )
            if (attested) {
                result.response = attested
                result.success = true
                break
            }
            // Past here this node fetches the origin itself. Only a fetch can
            // stand behind the tx: a create fetches nothing, so its 200 would
            // put the tx, and whatever result it carries, on chain unchecked.
            if (recorded?.raw?.action !== EnumWeb2Actions.START_PROXY) {
                result.success = false
                result.response = {
                    result: 400,
                    response: null,
                    require_reply: false,
                    extra: "A web2Request tx is broadcast for a proxied request (startProxy), not for a create",
                }
                break
            }
            const params = parseWeb2ProxyRequest(payload)
            // Without that attested response, this re-runs the request when
            // the tx is broadcast. Only the allow-listed headers and no
            // authorization are forwarded.
            params.web2Request.raw.headers = headersForReplay(
                params.web2Request.raw.headers,
            )
            params.authorization = undefined
            const web2Result = await handleWeb2ProxyRequest(
                params,
                web2CallerForAddress(tx.content.from),
            )
            result.response = web2Result
            // A refused or failed fetch has no response to record on chain,
            // and the result the tx carries must be the one fetched now: it is
            // what the chain records as attested.
            result.success =
                web2Result?.result === 200 &&
                claimedResultMatches(recorded?.result, web2Result.response, recorded?.raw?.url)
            if (web2Result?.result === 200 && !result.success) {
                result.response = {
                    result: 409,
                    response: null,
                    require_reply: false,
                    extra: "The result the tx carries is not the response this node fetched; attest it first (startProxy) and broadcast the same result",
                }
            }
            const handleWeb2RequestEnd = Date.now()
            log.only(
                `[SERVER] Web2 request processed in ${handleWeb2RequestEnd - handleWeb2RequestStart}ms`,
            )
            break
        }

        case "demoswork": {
            if (refusedAsDisabled(result, "demoswork")) break
            const demosWorkPayload = tx.content.data
            const demosWorkScript = demosWorkPayload[1] as DemoScript
            if (
                refusedForCredentials(
                    result,
                    "demoswork",
                    credentialFieldsInDemoScript(demosWorkScript),
                    "Remove them from the script's web2 steps.",
                )
            ) {
                break
            }
            const message = demoScriptRefusal(demosWorkScript)
            if (message) {
                result.success = false
                result.response = { error: "DEMOSWORK_SCRIPT_REFUSED", message }
                result.extra = { error: "DEMOSWORK_SCRIPT_REFUSED", message }
                break
            }
            // Its xm steps go out through the same dispatcher, under the same budget.
            const xmOperations = demoScriptXmOperations(demosWorkScript)
            if (xmOperations > 0 && refusedByXmBudget(result, String(tx.content.from), xmOperations)) {
                break
            }
            if (await refusedBeforeOutbound(result, validatedData, queriedTx, outboundRun)) {
                return result
            }
            try {
                const demosWorkResult = await handleDemosWorkRequest(
                    demosWorkScript,
                    web2CallerForAddress(tx.content.from),
                )
                result.response = demosWorkResult
                // Failed steps are listed in the reply; the tx records the
                // run either way.
                result.success = demosWorkResult?.result === 200
            } catch (e) {
                log.error("[handleExecuteTransaction] Error in demosWork: " + e)
                result.success = false
                result.response = e
                result.extra = "Error in demosWork"
            }
            break
        }

        case "native":
            result.response = {
                message: "Transaction applied, waiting for confirmation",
            }
            result.success = true
            break

        case "identity":
            try {
                const identityResult = await handleIdentityRequest(tx, sender, { broadcast: true })
                result.success = identityResult.success
                result.extra = identityReplyExtra(identityResult)
            } catch (e) {
                log.error("[handleverifyPayload] Error in identity: " + e)
                result.success = false
                result.response = {
                    message: "Failed to verify signature",
                }
                result.extra = {
                    error: e.toString(),
                }
            }
            break

        case "nativeBridge": {
            payload = tx.content.data
            const nativeBridgeResult = await handleNativeBridgeTx(
                payload[1] as NativeBridgeOperationCompiled,
            )
            if (nativeBridgeResult === null) {
                result.success = false
                result.response = false
                result.extra = {
                    error: "Failed to handle native bridge transaction",
                }
            }
            result.response = nativeBridgeResult
            break
        }

        case "l2ps_hash_update": {
            const { handleL2PSHashUpdate } = await import("./endpointL2PSHash")
            const l2psHashResult = await handleL2PSHashUpdate(tx)
            result.response = l2psHashResult
            result.success = l2psHashResult.result === 200
            break
        }

        // Staking + governance type-specific validation + edit attachment
        // moved into confirmTransaction() (pre-sign) so the synthesized
        // gcr_edit becomes part of the signed validityData and survives
        // through DTR relay + consensus + block sync. By the time we get
        // here, the dispatcher has already run; nothing extra to do for
        // these tx types at execute/broadcast time.
        case "validatorStake":
        case "validatorUnstake":
        case "validatorExit":
        case "validatorChallenge":
        case "networkUpgrade":
        case "networkUpgradeVote": {
            // No-op — dispatcher already ran in confirmTransaction.
            break
        }
    }

    // Only if the transaction is valid we add it to the mempool
    if (result.success) {
        // Outbound types ran these before their calls too; state may have
        // moved while the calls ran, so they are judged again.
        if (await refusedBySimulation(result, queriedTx)) return result

        try {
            const submission = await submitValidatedTx(validatedData, queriedTx)

            if (!submission.ok) {
                result.success = false
                result.response = {
                    message: "Failed to add transaction to mempool",
                }
            } else {
                log.debug(
                    "[handleExecuteTransaction] Transaction added to mempool and published",
                )
            }

            result.extra = {
                ...(result.extra ? result.extra : {}),
                confirmationBlock: submission.confirmationBlock ?? null,
                lastBlockNumber: getSharedState.lastBlockNumber,
                ...(submission.ok ? { published: submission.published === true } : {}),
                ...(submission.error ? { error: submission.error } : {}),
            }
            if (submission.ok) {
                return withDisposition(result, queriedTx.hash, "mempool")
            }
        } catch (e) {
            result.success = false
            result.response = false
            result.extra = {
                message: "Failed to add transaction to mempool",
            }

            log.error(
                "[handleExecuteTransaction] Failed to add transaction to mempool: " +
                    e,
            )
        }
    }

    return result
}
