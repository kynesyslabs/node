import { RPCResponse } from "@kynesyslabs/demosdk/types"
import getCommonValidatorSeed from "../consensus/v2/routines/getCommonValidatorSeed"
import { emptyResponse } from "./server_rpc"
import _ from "lodash"
import { getSharedState } from "src/utilities/sharedState"
import getRoundCommittee from "../consensus/v2/routines/roundCommittee"
import manageProposeBlockHash from "../consensus/v2/routines/manageProposeBlockHash"
import { ValidationData } from "../consensus/v2/interfaces"
import { checkConsensusTime } from "../consensus/routines/consensusTime"
import { isNetworkAhead } from "../consensus/v2/routines/networkAheadVeto"
import {
    consensusRoutine,
    isConsensusAlreadyRunning,
} from "../consensus/v2/PoRBFT"
import log from "src/utilities/logger"
import SecretaryManager from "../consensus/v2/types/secretaryManager"
import { LAST_PHASE } from "../consensus/v2/types/validationStatusTypes"
import { Waiter } from "src/utilities/waiter"
import { PeerManager } from "../peer"
import { fastSync } from "../blockchain/routines/Sync"
import { handleError } from "src/errors/handleError"
import { committedHeightRefusal } from "../consensus/v2/routines/committedBlock"
import { peerIdentityKey } from "./peerHttpAuth"
import TxValidatorPool from "../blockchain/validation/txValidatorPool"
import { phaseReplySignLane } from "./phaseReplySignBudget"
import { uint8ArrayToHex } from "@kynesyslabs/demosdk/encryption"
import {
    isPhaseReplyNonce,
    PHASE_REPLY_NONCE_PARAM,
    phaseReplyMessage,
    phaseReplyVerdict,
    withPhaseReplyProof,
} from "../consensus/v2/types/phaseReplyAuth"

export interface ConsensusMethod {
    method:
        | "vote"
        | "voteRequest"
        | "proposeBlockHash"
        | "precommitBlockHash"
        | "getLock"
        | "passOver"
        | "broadcastBlock"
        | "getCommonValidatorSeed"
        | "getValidatorTimestamp"
        // REVIEW: Remove deprecated methods
        | "setValidatorPhase"
        | "getValidatorPhase"
        | "greenlight"
        | "getBlockTimestamp"
    params: any[]
}

/**
 * Delivers a greenlight to the SecretaryManager for the referenced block.
 *
 * Returns null (and leaves `response` untouched) when no manager exists for
 * that blockRef, so the caller can decide how to answer a greenlight for a
 * round we are not running.
 */
async function handleGreenlight(
    sender: string,
    params: ConsensusMethod["params"],
    response: RPCResponse,
): Promise<RPCResponse | null> {
    try {
        const [blockRef, timestamp, validatorPhase, peerlist, txSet, candidate] = params as [
            number, // blockRef
            number, // timestamp
            number, // validatorPhase
            unknown?, // merged peerlist, phase 3 only
            unknown?, // released transaction list, phase 4 only
            unknown?, // commitLock candidate, phase 4 only
        ]

        const manager = SecretaryManager.getInstance(blockRef)

        if (!manager) {
            return null
        }

        // INFO: Check if the sender is the secretary, in the peer table's spelling
        if (peerIdentityKey(sender) !== manager.secretary?.identity) {
            log.debug("returning a 401")
            response.result = 401
            response.response = "Greenlight not accepted: secretary identity mismatch"
            response.extra = manager.committeeView("committeeMismatch")
            response.require_reply = false
            return response
        }

        // INFO: Act on the greenlight
        // Audit-sweep batch B (greploop iter 5): added missing
        // `await`. receiveGreenLight is async, so the previous
        // call site assigned a Promise<boolean> to
        // `greenLightReceived` — which is always truthy, so the
        // response.result was always 200 regardless of the
        // actual return value. After the batch B change that
        // converted an unreachable-state process.exit(1) inside
        // receiveGreenLight to `return false`, the unawaited call
        // was silently masking that 400-class failure as a 200.
        const greenLightReceived = await manager.receiveGreenLight(
            timestamp,
            validatorPhase,
            peerlist,
            txSet,
            candidate,
        )
        response.result = greenLightReceived ? 200 : 400
        response.response = greenLightReceived
            ? `Greenlight for phase: ${validatorPhase} received with block timestamp: ${timestamp}`
            : "Error receiving greenlight"
        return response
    } catch (error) {
        log.error(
            "[manageConsensusRoutines] Error receiving the greenlight: " +
                error,
        )
        response.result = 500
        response.response = "Error receiving greenlight"
        return response
    }
}

/**
 * The method and size of a consensus payload, for the log. The payload comes
 * from any caller that signs with any key, so it is never logged whole.
 */
function describePayload(payload: ConsensusMethod): string {
    // Quoted, so a newline or control character in it cannot start a line.
    const method =
        typeof payload?.method === "string" ? JSON.stringify(payload.method.slice(0, 64)) : typeof payload?.method
    const params = Array.isArray(payload?.params) ? payload.params.length : 0
    return `method ${method}, ${params} param(s)`
}

export default async function manageConsensusRoutines(
    sender: string,
    payload: ConsensusMethod,
): Promise<RPCResponse> {
    const response = await routeConsensusRoutine(sender, payload)
    if (payload?.method !== "setValidatorPhase") {
        return response
    }
    return await signPhaseReply(sender, payload.params, response)
}

/**
 * Our answer to a phase report, signed over its sender and nonce: every status
 * of it can end the member's attempt, so an unsigned one would let anyone on
 * the path between us end it. A report without a nonce, or past its sender's
 * signing budget, gets the answer as is; the member reads that as a dropped
 * report and sends it again.
 */
async function signPhaseReply(
    sender: string,
    params: unknown,
    response: RPCResponse,
): Promise<RPCResponse> {
    const args = Array.isArray(params) ? params : []
    const nonce = args[PHASE_REPLY_NONCE_PARAM]
    if (!isPhaseReplyNonce(nonce)) {
        return response
    }
    // Any key can send a report: only members of a live round sign on the
    // consensus lane, and every sender has a budget of signatures.
    const senderKey = peerIdentityKey(sender)
    const lane = phaseReplySignLane(senderKey, SecretaryManager.isRoundMember(senderKey))
    if (!lane) {
        return response
    }
    try {
        const verdict = phaseReplyVerdict(
            { nonce, member: sender, phase: args[0], seed: args[1], blockRef: args[2] },
            response,
        )
        const signed = await TxValidatorPool.getInstance().sign(
            getSharedState.signingAlgorithm,
            phaseReplyMessage(verdict),
            lane,
        )
        return withPhaseReplyProof(response, {
            signature: {
                type: getSharedState.signingAlgorithm,
                data: uint8ArrayToHex(signed.signature),
            },
        })
    } catch (error) {
        log.error(
            `[manageConsensusRoutines] Could not sign the phase report answer: ${error}`,
        )
        return response
    }
}

async function routeConsensusRoutine(
    sender: string,
    payload: ConsensusMethod,
): Promise<RPCResponse> {
    log.debug("👍👍👍👍👍👍👍👍👍 RECEIVED CONSENSUS CALL 👍👍👍👍👍👍👍👍")

    // getPeer returns undefined for an unknown sender. `sender` is
    // attacker-controllable on the consensus ingress, so dereferencing
    // peer.connection.string directly let any caller crash this handler
    // (and the crash escalates to process.exit via consensusRoutine's
    // catch — see H3). The lookup is only used for this debug line.
    const peer = PeerManager.getInstance().getPeer(sender)
    log.debug("Sender: " + (peer?.connection?.string ?? sender))
    log.debug("Payload: " + describePayload(payload))
    log.debug("-----------------------------")
    const response = _.cloneDeep(emptyResponse)

    // Answered before every gate below: right after our commit the consensus
    // window for the next height is closed, and a proposer still on the
    // height we committed must learn of the block rather than get a plain
    // refusal and retry it.
    if (payload.method === "proposeBlockHash") {
        const refusal = await committedHeightRefusal(payload.params?.[3])
        if (refusal) return refusal
    }

    // The commit lock exchange is answered outside the consensus window
    // and never starts a round: a member's late precommit request or a
    // retry's lock query must not make us forge, and each handler checks
    // the sender against the bound committee itself. They are loaded on use,
    // so the dispatcher's own module graph stays what it was without them.
    if (payload.method === "precommitBlockHash") {
        const refusal = await committedHeightRefusal(payload.params?.[2])
        if (refusal) return refusal
        const { managePrecommitBlockHash } = await import(
            "../consensus/v2/commitLock/precommit"
        )
        return await managePrecommitBlockHash(sender, payload.params)
    }
    if (payload.method === "getLock") {
        const { manageGetLock } = await import(
            "../consensus/v2/commitLock/getLock"
        )
        return await manageGetLock(sender, payload.params)
    }
    // Pass-over statements come as an attempt ends, often outside the
    // window, and never start a round.
    if (payload.method === "passOver") {
        const { managePassOver } = await import(
            "../consensus/v2/routines/passOver"
        )
        return await managePassOver(sender, payload.params)
    }

    /* REVIEW
    We allow incoming requests when we are within the consensus time window.
    If we are not in consensus mode, we start the consensus mode and then execute the request.
    This should not conflict with mainLoop as the semaphore will prevent the execution of two
    consensus routines at the same time.
    Also this should make so that within the time window all the shard members are in consensus mode.
    */
    // If the consensus is already running, we do not need to check the time again
    // ! When we return false, we cannot have the client asking for the same method over and over again or
    // ! continue asking for consensus_routine, we must rate limit the requests
    const isConsensusTime = await checkConsensusTime(true, 2)
    const isConsensusRunning = isConsensusAlreadyRunning()
    const inConsensus = isConsensusTime || isConsensusRunning

    log.debug("inConsensus: " + inConsensus)

    if (!inConsensus) {
        response.result = 400
        response.response =
            "Consensus time not reached (checked by manageConsensusRoutines)"
        response.extra = "not in consensus"
        return response // ? Should we add some info about our delta time?
    } else {
        log.info(
            "[manageConsensusRoutines] We are within the consensus time window",
        )
    }

    // INFO: A greenlight for a round we are already running is delivered before
    // the checks below. It is exempt from both of them (the isBehindNetwork gate
    // and the inShardCheck), so computing them first only adds latency and
    // failure modes between the secretary and a validator blocked on the
    // GREEN_LIGHT waiter. If we have no manager for that blockRef, we fall
    // through to the full path and answer from the switch as before.
    if (payload.method === "greenlight") {
        const greenlightResponse = await handleGreenlight(
            sender,
            payload.params,
            response,
        )

        if (greenlightResponse) {
            return greenlightResponse
        }
    }

    const isBehindNetwork = await isNetworkAhead("manageConsensusRoutines")
    if (isBehindNetwork) {
        fastSync([], "manageConsensusRoutines").catch(e =>
            handleError(e, "SYNC", { source: "manageConsensusRoutines" }),
        )
    }

    if (
        isBehindNetwork &&
        payload.method !== "greenlight" &&
        payload.method !== "setValidatorPhase"
    ) {
        response.result = 400
        response.response =
            "Node is behind the network, syncing before consensus (checked by manageConsensusRoutines)"
        response.extra = "syncing"
        return response
    }

    // Also refuses the routine if we are not in the shard
    const {
        members: shard,
        seed: commonValidatorSeed,
        frozen,
    } = await getRoundCommittee()
    const ourId = getSharedState.publicKeyHex
    let isInShard = false

    for (const peer of shard) {
        if (peer.identity === ourId) {
            isInShard = true
            break
        }
    }

    log.debug(`isInShard: ${isInShard} (${frozen ? "frozen" : "drawn"} committee)`)

    inShardCheck: if (!isInShard) {
        // INFO: If is a greenlight request, return 200
        if (payload.method === "greenlight") {
            // response.result = 200
            // response.response = "Greenlight received too late, ignoring"

            // return response
            break inShardCheck
        }

        if (payload.method === "setValidatorPhase") {
            // response.result = 200
            // response.response =
            //     "Set validator phase received too late, ignoring"
            // response.extra = {
            //     greenlight: true,
            // }
            // return response
            break inShardCheck
        }

        response.result = 400
        response.response =
            "We are not in the shard(" +
            getSharedState.exposedUrl +
            "), cannot proceed with the routine"

        log.error("🚒🚒🚒🚒🚒🚒🚒🚒🚒🚒🚒🚒🚒🚒🚒🚒🚒🚒🚒")
        log.error("Payload: " + describePayload(payload))
        log.error(
            "We are not in the shard(" +
                getSharedState.exposedUrl +
                "), cannot proceed with the routine",
        )
        log.error("current validator seed: " + commonValidatorSeed)
        log.error(
            "calculated shard: " +
                JSON.stringify(
                    shard.map(m => m.connection.string),
                    null,
                    2,
                ),
        )
        const sharedStateLastShard = shard.map(m => m.connection.string)

        log.error(
            "shared state last shard: " + JSON.stringify(sharedStateLastShard),
        )
        log.error("last block number: " + getSharedState.lastBlockNumber)
        log.error("🚒🚒🚒🚒🚒🚒🚒🚒🚒🚒🚒🚒🚒🚒🚒🚒🚒🚒🚒")

        // INFO: Check if seed is from past consensus round
        // const lastBlockMinus1 = await Chain.getBlockByNumber(getSharedState.lastBlockNumber - 1)
        // const { commonValidatorSeed: pastCommonValidatorSeed } = await getCommonValidatorSeed(lastBlockMinus1)
        // if (pastCommonValidatorSeed == commonValidatorSeed) {
        //     log.error("Seed is from past consensus round")
        //     response.result = 400
        //     response.response = "Seed is from past consensus round"
        //     return response
        // }
        return response
    }

    if (
        getSharedState.runMainLoop &&
        isInShard &&
        !isBehindNetwork &&
        !isConsensusAlreadyRunning()
    ) {
        log.debug(
            "[manageConsensusRoutines] STARTING COSENSUS FROM CONSENSUS HANDLER",
        )
        consensusRoutine() // Asynchronous function     to avoid blocking the main thread
    }

    // NOTE Each method has its own logic to be implemented
    switch (payload.method) {
        case "getValidatorTimestamp":
            response.result = 200
            // REVIEW Using the current UTC time as the validator timestamp (affect average time of the blocks)
            response.response = getSharedState.currentUTCTime //.lastTimestamp
            return response

        case "proposeBlockHash": // For shard members to vote on a block hash
            log.debug(
                "[Consensus] Received proposeBlockHash - Hash: " +
                    payload.params[0],
            )
            log.debug(
                "[Consensus] Validation Data: " +
                    JSON.stringify(payload.params[1]),
            )
            // TODO
            // compare the block hash with the one we have and reply
            try {
                // The proposer is the authenticated sender; a peer id carried in
                // the params is caller-supplied and could name another member.
                return await manageProposeBlockHash(
                    payload.params[0],
                    payload.params[1] as ValidationData,
                    sender,
                    payload.params[4],
                )
            } catch (error) {
                log.error(
                    "[manageConsensusRoutines] Error proposing block hash: " +
                        error,
                )
            }

            // const r= manageProposeBlockHash(
            //     payload.params[0],
            //     payload.params[1] as ValidationData,
            //     payload.params[2] as string,
            // )
            break
        case "broadcastBlock": // For non shard members to get the block from the shard
            // TODO: Check if the block contains the validation data of the shard -> if it does, reply true and add the block to the chain
            break
        case "getCommonValidatorSeed":
            response.result = 200
            await getCommonValidatorSeed() // NOTE This is generated each time and stored in the shared state
            response.response = commonValidatorSeed
            break

        // SECTION: New Secretary Manager class handlers
        case "setValidatorPhase": {
            try {
                const [phase, seed, blockRef, untakenTxs] = payload.params
                const manager = SecretaryManager.getInstance(blockRef)

                if (!manager) {
                    response.result = 400
                    response.response = "Secretary manager not found"
                    response.extra = {
                        greenlight: false,
                    }

                    return response
                }

                // INFO: Seed check
                if (
                    manager.shard?.blockRef === blockRef &&
                    seed !== manager.shard?.CVSA
                ) {
                    // TODO: Remove this block after testing!
                    // setTimeout(() => {
                    //     log.debug("our seed: " + manager.shard.CVSA)
                    //     log.debug(
                    //         "payload params: " +
                    //             JSON.stringify(payload.params, null, 2),
                    //     )
                    //     log.error("Invalid seed detected")
                    //     process.exit(0)
                    // }, 500)
                    // INFO: Logs parts used to create the current CVSA
                    await getCommonValidatorSeed(null, (message: string) => {
                        log.error(message)
                    })

                    return {
                        result: 200,
                        response: "Invalid seed detected",
                        extra: manager.committeeView("seedMismatch"),
                        require_reply: false,
                    }
                }

                // Members, their phases and waiters are keyed as the peer table keys them
                const peerKey = peerIdentityKey(sender)

                log.debug("Received setValidatorPhase from: " + sender)
                const peer = PeerManager.getInstance().getPeer(sender)
                if (!peer) {
                    response.result = 401
                    response.response = "Peer not found"
                    response.extra = "Peer not found"
                    return response
                }

                // INFO: If we receive a setValidatorPhase request, and the
                // secretary routine has not started, wait for it to start
                if (
                    !manager.runSecretaryRoutine ||
                    blockRef > manager.shard.blockRef
                ) {
                    try {
                        await Waiter.wait(
                            peerKey + Waiter.keys.WAIT_FOR_SECRETARY_ROUTINE,
                            3000,
                        )
                    } catch (error) {
                        log.error(
                            "[manageConsensusRoutines] Error waiting for the secretary routine to start: " +
                                error,
                        )

                        response.result = 500
                        response.response =
                            "Error waiting for the secretary routine to start"
                        return response
                    }
                }

                // INFO: Check if sender is in the consensus
                if (!manager.shard.members.some(m => m.identity === peerKey)) {
                    response.result = 401
                    response.response = "Sender not in the consensus"
                    response.extra = manager.committeeView("committeeMismatch")
                    return response
                }

                if (blockRef < manager.shard.blockRef) {
                    response.result = 400
                    response.response =
                        "Block reference is lower than the current block reference"
                    return response
                }

                const isUs = peerKey === getSharedState.publicKeyHex
                log.debug(
                    "[Consensus Message Received] setValidatorPhase from: " +
                        peer.connection.string,
                )
                log.debug("Is us: " + isUs)
                // A member's last report may name listed transactions it
                // could not forge; its first, those of an earlier attempt at
                // this height.
                if ((phase === LAST_PHASE || phase === 1) && untakenTxs != null) {
                    manager.receiveUntakenTxs(peerKey, untakenTxs, phase === 1)
                }
                const data = await manager.receiveValidatorPhase(peerKey, phase)
                response.result = 200
                response.response = `Validator phase set to ${phase}`

                // INFO: Returning the greenlight status
                // NOTE: We also attach the block timestamp to the response
                data["timestamp"] = manager.blockTimestamp
                data["blockRef"] = manager.shard.blockRef
                const peerlist = manager.peerlistPayload()
                if (peerlist) {
                    data["peerlist"] = peerlist
                }
                // A member released on its phase 4 report takes the round's
                // transaction list from this answer.
                const txSet = data.greenlight ? manager.txSetForPhase(phase) : null
                const candidate = data.greenlight ? manager.candidateForPhase(phase) : undefined
                if (candidate !== undefined) data["candidate"] = candidate
                if (txSet) {
                    data["txSet"] = txSet
                }
                response.extra = data
            } catch (error) {
                // INFO: Node is secretary, but hasn't started the secretary routine yet!
                // REVIEW: Should we start the secretary routine here?
                log.error(
                    "[manageConsensusRoutines] Error setting the validator phase: " +
                        error,
                )
                response.result = 500
                response.response = "Error setting the validator phase"
            }
            break
        }

        case "greenlight": {
            const greenlightResponse = await handleGreenlight(
                sender,
                payload.params,
                response,
            )

            if (greenlightResponse) {
                return greenlightResponse
            }

            // INFO: If the manager class for that block is not found, assume peer is behind on the consensus
            // return a 200 to unblock peer
            log.debug("returning a fake 200")
            response.result = 400
            response.response = "Secretary manager not found"
            return response
        }

        // SECTION: Getter handlers
        // NOTE: Ideally, we should never need to use these methods
        case "getValidatorPhase": {
            const manager = SecretaryManager.getInstance()

            if (!manager) {
                response.result = 400
                response.response = [null]
                response.extra = { error: "Consensus not in progress" }
                return response
            }

            response.result = 200
            response.response = [manager.ourValidatorPhase.currentPhase]
            break
        }

        case "getBlockTimestamp": {
            const manager = SecretaryManager.getInstance()

            if (!manager) {
                response.result = 400
                response.response = [null]
                response.extra = { error: "Consensus not in progress" }
                return response
            }

            response.result = 200
            response.response = [manager.blockTimestamp]
            break
        }
    }

    return response
}
