import {
    BundleContent,
    RPCRequest,
    RPCResponse,
} from "@kynesyslabs/demosdk/types"
import log from "src/utilities/logger"
import { getSharedState } from "src/utilities/sharedState"
import { PeerManager } from "../peer"
import ServerHandlers from "./endpointHandlers"
import { AuthMessage, manageAuth } from "./manageAuth"
import manageConsensusRoutines from "./manageConsensusRoutines"
import manageGCRRoutines from "./manageGCRRoutines"
import { manageExecution } from "./manageExecution"
import { HelloPeerRequest, manageHelloPeer } from "./manageHelloPeer"
import { manageNodeCall, NodeCall } from "./manageNodeCall"
import { handleWeb2ProxyRequest } from "./routines/transactions/handleWeb2ProxyRequest"
import { parseWeb2ProxyRequest } from "../utils/web2RequestUtils"
import {
    WEB2_PROXY_REQUEST_MAX_BYTES,
    exceedsJsonBytes,
} from "src/features/web2/web2RequestLimits"
import manageBridges from "./manageBridge"
import { bridge } from "@kynesyslabs/demosdk"
import { manageNativeBridge } from "./manageNativeBridge"
import { RateLimiter } from "./middleware/rateLimiter"
import { rateLimitSubject } from "./middleware/rateLimitSubject"
import { web2CallerForClient } from "./middleware/web2Caller"
import { SUDO_METHODS } from "./peerHttpAuth"
import GCR, { AccountParams } from "../blockchain/gcr/gcr"
import { ProofVerifier } from "@/features/zk/proof/ProofVerifier"
import Datasource from "@/model/datasource"
import type { IdentityAttestationProof } from "@/features/zk/proof/ProofVerifier"
import { groth16ProofProblem } from "@/features/zk/proof/groth16Shape"
import {
    IDENTITY_PUBLIC_SIGNAL_COUNT,
    nonCanonicalSignalError,
} from "@/features/zk/proof/publicSignals"
import { verifyProofGate } from "@/features/zk/proof/verifyProofGate"
import { attestationKey } from "@/features/zk/proof/attestationAdmission"

const PROTECTED_ENDPOINTS = SUDO_METHODS

export const emptyResponse: RPCResponse = {
    result: 0,
    response: "",
    require_reply: false,
    extra: null,
}

export const postSchema = {
    body: {
        type: "object",
        required: ["method", "params"],
        properties: {
            method: { type: "string" },
            params: { type: "array" },
        },
    },
}

export function isRPCRequest(obj: any): obj is RPCRequest {
    return (
        typeof obj === "object" &&
        obj !== null &&
        "method" in obj &&
        typeof obj.method === "string" &&
        "params" in obj &&
        Array.isArray(obj.params)
    )
}

export async function processPayload(
    payload: RPCRequest,
    sender: string,
    clientIP?: string,
    local = false,
    wire?: { rawBytes?: number; reservedBytes?: number },
): Promise<RPCResponse> {
    const splits = sender.split(":")
    if (splits.length > 1) {
        sender = splits[1]
    }

    PeerManager.getInstance().updatePeerLastSeen(sender)

    if (PROTECTED_ENDPOINTS.has(payload.method)) {
        if (sender !== getSharedState.genesisSudoPubkey) {
            return {
                result: 401,
                response: "Unauthorized sender",
                require_reply: false,
                extra: null,
            }
        }
    }

    switch (payload.method) {
        case "ping":
            return {
                result: 200,
                response: "pong",
                require_reply: false,
                extra: null,
            }
        case "execute":
            return await manageExecution(
                payload.params[0] as BundleContent,
                sender,
                { local },
            )
        case "nativeBridge":
            return await manageNativeBridge(
                payload.params[0] as bridge.NativeBridgeOperation,
            )
        case "hello_peer": {
            const helloPeerRequest = payload.params[0] as HelloPeerRequest
            return await manageHelloPeer(
                helloPeerRequest as HelloPeerRequest,
                sender,
            )
        }
        case "mempool": {
            log.info(
                `[RPC Call] Received mempool merge request from: ${sender}`,
            )
            const res = await ServerHandlers.handleMempool(
                payload.params,
                sender,
                wire,
            )
            // Hashes only: the full response carries every mempool tx, and an
            // L2PS entry node must not write tx payloads to INFO logs.
            const merged = (res?.response as { txs?: { hash?: string }[] } | undefined)?.txs
            log.info(
                `[RPC Call] Merged mempool from: ${sender} (result ${res?.result}, ${Array.isArray(merged) ? merged.length : 0} txs)`,
            )
            if (Array.isArray(merged) && merged.length > 0) {
                log.debug(`[RPC Call] Mempool merge tx hashes: ${merged.map(tx => tx?.hash).join(",")}`)
            }
            return res
        }
        case "peerlist":
            return await ServerHandlers.handlePeerlist(payload.params[0], sender)
        case "auth":
            return await manageAuth(payload.params[0] as AuthMessage)
        case "nodeCall": {
            try {
                return await manageNodeCall(
                    payload.params[0] as NodeCall,
                    sender,
                    clientIP,
                )
            } catch (error) {
                log.error(`[RPC Call] Error in nodeCall: ${error}`)
                return {
                    result: 500,
                    response: "Error in nodeCall: ",
                    require_reply: false,
                    extra: {
                        error: error instanceof Error ? error.message : String(error),
                    },
                }
            }
        }
        case "consensus_routine": {
            return await manageConsensusRoutines(sender, payload.params[0])
        }

        case "gcr_routine":
            return await manageGCRRoutines(sender, payload.params[0], clientIP)

        case "bridge":
            return await manageBridges(sender, payload.params[0])

        case "web2ProxyRequest": {
            const rawPayload = payload.params[0]
            if (exceedsJsonBytes(rawPayload, WEB2_PROXY_REQUEST_MAX_BYTES)) {
                return {
                    result: 413,
                    response: null,
                    require_reply: false,
                    extra: `Web2 proxy request exceeds ${WEB2_PROXY_REQUEST_MAX_BYTES} bytes`,
                }
            }
            let params: ReturnType<typeof parseWeb2ProxyRequest>
            try {
                params = parseWeb2ProxyRequest(rawPayload)
            } catch (error) {
                return {
                    result: 400,
                    response: null,
                    require_reply: false,
                    extra: error instanceof Error ? error.message : String(error),
                }
            }
            return await handleWeb2ProxyRequest(
                params,
                web2CallerForClient(clientIP),
            )
        }

        case "rate-limit/unblock": {
            const ips = payload.params

            if (!Array.isArray(ips)) {
                return {
                    result: 400,
                    response: "Invalid input. Expected an array of strings.",
                    require_reply: false,
                    extra: null,
                }
            }

            const results = RateLimiter.getInstance().unblockIP(ips)

            return {
                result: 200,
                response: {
                    message: "Rate limit unblock processed",
                    results,
                },
                require_reply: false,
                extra: null,
            }
        }

        case "getCampaignData": {
            return {
                result: 200,
                response: await GCR.getCampaignData(),
                require_reply: false,
                extra: null,
            }
        }

        case "awardPoints": {
            const firstParam = payload.params?.[0]
            if (!firstParam?.message) {
                return {
                    result: 400,
                    response: { error: "Invalid params: missing message" },
                    require_reply: false,
                    extra: null,
                }
            }
            const awardPointsData = firstParam.message as AccountParams[]
            const awardedAccounts = await GCR.awardPoints(awardPointsData, firstParam.bucket)

            return {
                result: 200,
                response: {
                    awardedAccounts,
                },
                require_reply: false,
                extra: null,
            }
        }

        case "verifyProof": {
            try {
                const attestation = payload.params?.[0] as IdentityAttestationProof | undefined
                const signals = attestation?.publicSignals
                // Checked before any parse: the proof library reads every
                // digit string into a BigInt, at a cost that grows fast with
                // its length.
                const problem =
                    (!Array.isArray(signals) || signals.length !== IDENTITY_PUBLIC_SIGNAL_COUNT
                        ? `Invalid proof format: expected ${IDENTITY_PUBLIC_SIGNAL_COUNT} public signals`
                        : nonCanonicalSignalError(signals)) ??
                    groth16ProofProblem(attestation?.proof)
                if (problem) {
                    return {
                        result: 400,
                        response: problem,
                        require_reply: false,
                        extra: null,
                    }
                }

                const checked = attestation as IdentityAttestationProof
                const db = await Datasource.getInstance()
                const dataSource = db.getDataSource()
                const verifier = new ProofVerifier(dataSource)

                const isUsed = await verifier.isNullifierUsed(checked.publicSignals[0])
                if (isUsed) {
                    return {
                        result: 200,
                        response: {
                            valid: false,
                            reason: "Nullifier already used",
                            nullifier: checked.publicSignals[0],
                            // [nullifier, context, merkle_root] — see
                            // features/zk/proof/publicSignals.ts.
                            merkleRoot: checked.publicSignals[2],
                        },
                        require_reply: false,
                        extra: null,
                    }
                }

                const admitted = await verifyProofGate().run(
                    `ip:${rateLimitSubject(clientIP || "unknown")}`,
                    () => ProofVerifier.verifyProofJudged(checked.proof, checked.publicSignals),
                    attestationKey(checked.proof, checked.publicSignals),
                )
                if ("status" in admitted) {
                    return {
                        result: admitted.status,
                        response:
                            admitted.status === 429
                                ? "Too many proof verifications; retry later"
                                : "Proof verifier busy; retry later",
                        require_reply: false,
                        extra: admitted.retryAfterMs ? { retryAfterMs: admitted.retryAfterMs } : null,
                    }
                }
                const isValid = admitted.value

                return {
                    result: isValid ? 200 : 400,
                    response: {
                        valid: isValid,
                        reason: isValid ? "Valid proof" : "Invalid cryptographic proof",
                        nullifier: checked.publicSignals[0],
                        merkleRoot: checked.publicSignals[2],
                    },
                    require_reply: false,
                    extra: null,
                }
            } catch (error) {
                log.error("[ZK RPC] Error verifying proof:", error)
                return {
                    result: 500,
                    response: "Internal server error",
                    require_reply: false,
                    extra: null,
                }
            }
        }

        default:
            log.warning(
                "[RPC Call] [Received] Method not found: " + payload.method,
            )
            return {
                result: 501,
                response: "Method not implemented: " + payload.method,
                require_reply: false,
                extra: null,
            }
    }
}
