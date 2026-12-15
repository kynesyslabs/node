import { RPCResponse } from "@kynesyslabs/demosdk/types"
import { foldAddress } from "@/libs/blockchain/gcr/normalizePubkey"
import type { HumanPassportClaim } from "@/libs/identity/humanPassportClaim"
import _ from "lodash"
import IdentityManager from "../blockchain/gcr/gcr_routines/identityManager"
import { emptyResponse } from "./server_rpc"
import { IncentiveManager } from "../blockchain/gcr/gcr_routines/IncentiveManager"
import readGCRForUser from "../blockchain/gcr/gcr_routines/readGCRForUser"
import { Referrals } from "@/features/incentive/referrals"
import GCR from "../blockchain/gcr/gcr"
import { NomisIdentityProvider } from "@/libs/identity/providers/nomisIdentityProvider"
import { humanPassportClaimGate } from "@/libs/identity/humanPassportClaimGate"
import type { ProviderFetchGate } from "@/libs/identity/providerFetchGate"
import { ProviderRateLimitedError } from "@/libs/identity/providerFetchGate.errors"
import { ethosScoreGate, nomisScoreGate, nomisScoreKey } from "@/libs/identity/scoreFetchGates"
import { NomisApiClient } from "@/libs/identity/tools/nomis"
import { EthosApiClient } from "@/libs/identity/tools/ethos"
import { EthosIdentityProvider } from "@/libs/identity/providers/ethosIdentityProvider"
import { BroadcastManager } from "../communications/broadcastManager"
import { GCRStorageProgramRoutines } from "../blockchain/gcr/gcr_routines/GCRStorageProgramRoutines"
import Datasource from "@/model/datasource"
import { GCRStorageProgram } from "@/model/entities/GCRv2/GCR_StorageProgram"
import { toStorageProgramListItem } from "./routines/nodecalls/storageProgramShared"
import { getSharedState } from "@/utilities/sharedState"
import { syncLock } from "../blockchain/routines/Sync"
import { rateLimitSubject } from "./middleware/rateLimitSubject"
import { runPublicRead } from "./publicReadCap"

/** An account's identities for a read: nothing is created for an unknown address. */
async function readIdentities(
    address: string,
    key?: "web2" | "xm" | "ud",
): Promise<any> {
    const { identities } = await readGCRForUser(address)
    return key ? identities[key] : identities
}

/**
 * The account an identity list is read for: the address the caller names, as
 * every other identity getter reads it, or the signer when none is named.
 * Identities are public chain state, so naming another account is allowed.
 */
function identityTarget(params: unknown[], sender: string): string {
    const named = params?.[0]
    if (typeof named === "string" && named.length > 0) return named
    if (sender) return sender
    throw new Error("No address given and the request is not signed")
}

interface GCRRoutinePayload {
    method: string
    params: any[] // ? Define the params type or nah
}

// Calls are limited per client, counted like the HTTP limiter does (an IPv6
// /64 is one client): one shared bucket would let a single client starve
// every wallet on this node, and one bucket per IPv6 address would hand a
// /64 holder a fresh quota per address. A signed call is charged to its key
// and to its client too, so signing each call with a fresh key gains nothing.
function claimCaller(sender: string, clientIP?: string): string[] {
    const callers: string[] = []
    if (sender) callers.push(foldAddress(sender))
    if (clientIP) callers.push(`ip:${rateLimitSubject(clientIP)}`)
    return callers.length > 0 ? callers : [""]
}

/**
 * A provider fetch through `gate`: the cached answer for `key`, or a fetch
 * charged to `caller`. Throws ProviderRateLimitedError past its fetches.
 */
async function gatedFetch<T>(
    gate: ProviderFetchGate<T>,
    caller: string[],
    key: string,
    fetch: () => Promise<T>,
): Promise<T> {
    const result = await gate.get(caller, key, fetch)
    if ("retryAfterMs" in result) throw new ProviderRateLimitedError(result.retryAfterMs)
    return result.value
}

/** Turns a refused provider fetch into a 429 with a retry time; false for any other error. */
function answeredRateLimited(response: RPCResponse, error: unknown): boolean {
    if (!(error instanceof ProviderRateLimitedError)) return false
    response.result = 429
    response.response = null
    response.extra = {
        error: "Rate limit exceeded",
        retryAfter: Math.ceil(error.retryAfterMs / 1000),
    }
    return true
}

/**
 * Answers a Human Passport read from the claim gate: 400 without an address
 * or on a provider error, 429 with a retry time past the caller's fetches.
 */
async function answerHumanPassport(
    response: RPCResponse,
    options: unknown,
    caller: string[],
    pick: (claim: HumanPassportClaim) => unknown,
): Promise<void> {
    // Positional (string) and object ({ address }) params are both accepted.
    const address =
        typeof options === "string"
            ? options
            : (options as { address?: unknown } | undefined)?.address
    if (typeof address !== "string" || !address) {
        response.result = 400
        response.response = null
        response.extra = { error: "address is required" }
        return
    }
    try {
        const gated = await humanPassportClaimGate(a =>
            IdentityManager.getHumanPassportClaim(a),
        ).get(caller, address)
        if ("retryAfterMs" in gated) {
            response.result = 429
            response.response = null
            response.extra = {
                error: "Rate limit exceeded",
                retryAfter: Math.ceil(gated.retryAfterMs / 1000),
            }
            return
        }
        response.response = pick(gated.claim)
    } catch (error) {
        response.result = 400
        response.response = null
        response.extra = {
            error: error instanceof Error ? error.message : String(error),
        }
    }
}

export default async function manageGCRRoutines(
    sender: string,
    payload: GCRRoutinePayload,
    clientIP?: string,
): Promise<RPCResponse> {
    return await runPublicRead(sender, clientIP, () => routeGCRRoutine(sender, payload, clientIP))
}

async function routeGCRRoutine(
    sender: string,
    payload: GCRRoutinePayload,
    clientIP?: string,
): Promise<RPCResponse> {
    let response = _.cloneDeep(emptyResponse)
    response.result = 200
    // Handle the payload
    const { method, params } = payload

    switch (method) {
        // SECTION XM Identity Management

        case "getIdentities":
            response.response = await readIdentities(params[0])
            break

        case "getWeb2Identities":
            response.response = await readIdentities(params[0], "web2")
            break

        case "getXmIdentities":
            response.response = await readIdentities(params[0], "xm")
            break

        case "getUDIdentities":
            response.response = await readIdentities(params[0], "ud")
            break

        case "getPoints":
            response.response = await IncentiveManager.getPoints(foldAddress(params[0]))
            break

        case "getTopAccountsByPoints":
            response = await GCR.getTopAccountsByPoints()
            break

        case "getReferralInfo": {
            // The code is derived from the address, so an unknown address
            // gets the one its account will have without a row being stored.
            const account = await readGCRForUser(params[0])
            response.response = account.referralInfo
            break
        }

        case "validateReferralCode": {
            const account = await Referrals.findAccountByReferralCode(params[0])
            response.response = {
                isValid: account !== null,
                referrerPubkey: account?.pubkey || null,
                message: account
                    ? "Referral code is valid"
                    : "Referral code is invalid",
            }
            break
        }

        case "getAccountByIdentity": {
            const identity = params[0]

            if (!identity) {
                response.result = 400
                response.response = null
                response.extra = { error: "No identity specified" }
                break
            }

            response.response = await GCR.getAccountByIdentity(identity)
            break
        }

        case "getNomisScore": {
            const options = params[0]

            if (!options?.walletAddress) {
                response.result = 400
                response.response = null
                response.extra = { error: "walletAddress is required" }
                break
            }

            try {
                const caller = claimCaller(sender, clientIP)
                response.response = await NomisIdentityProvider.getWalletScore(
                    sender,
                    options.walletAddress,
                    {
                        chain: options.chain,
                        subchain: options.subchain,
                        scoreType: options.scoreType,
                        nonce: options.nonce,
                        deadline: options.deadline,
                    },
                    // Everything the request to Nomis carries names the cached answer
                    (wallet, opts) =>
                        gatedFetch(
                            nomisScoreGate(),
                            caller,
                            nomisScoreKey(opts.chain, wallet, opts),
                            () => NomisApiClient.getInstance().getWalletScore(wallet, opts),
                        ),
                )
            } catch (error) {
                if (answeredRateLimited(response, error)) break
                response.result = 400
                response.response = null
                response.extra = {
                    error:
                        error instanceof Error ? error.message : String(error),
                }
            }
            break
        }

        case "getNomisIdentities": {
            try {
                response.response =
                    await NomisIdentityProvider.listIdentities(identityTarget(params, sender))
            } catch (error) {
                response.result = 400
                response.response = null
                response.extra = {
                    error:
                        error instanceof Error ? error.message : String(error),
                }
            }
            break
        }

        case "getHumanPassportScore":
            // Same provider quota as the claim, so the same cache and limit.
            await answerHumanPassport(response, params[0], claimCaller(sender, clientIP), c => c.score)
            break

        case "getHumanPassportClaim":
            await answerHumanPassport(response, params[0], claimCaller(sender, clientIP), c => c)
            break

        case "getHumanPassportIdentities": {
            try {
                response.response =
                    await IdentityManager.getHumanPassportIdentities(identityTarget(params, sender))
            } catch (error) {
                response.result = 400
                response.response = null
                response.extra = {
                    error:
                        error instanceof Error ? error.message : String(error),
                }
            }
            break
        }

        case "getEthosScore": {
            const options = params[0]

            if (!options?.walletAddress) {
                response.result = 400
                response.response = null
                response.extra = { error: "walletAddress is required" }
                break
            }

            try {
                const caller = claimCaller(sender, clientIP)
                response.response = await EthosIdentityProvider.getWalletScore(
                    sender,
                    options.walletAddress,
                    {
                        chain: options.chain,
                        subchain: options.subchain,
                    },
                    wallet =>
                        gatedFetch(ethosScoreGate(), caller, wallet, () =>
                            EthosApiClient.getInstance().getScore(wallet),
                        ),
                )
            } catch (error) {
                if (answeredRateLimited(response, error)) break
                response.result = 400
                response.response = null
                const errorMsg = error instanceof Error ? error.message : ""
                // Whitelist of safe user-facing Ethos error messages
                const safeEthosErrors = [
                    "Wallet is not linked to this account",
                    "Wallet address is required",
                    "This wallet does not have an Ethos profile",
                    "Failed to fetch Ethos score",
                    "Ethos API returned no score data",
                ]
                const isSafeError = safeEthosErrors.some(safe =>
                    errorMsg.includes(safe),
                )
                response.extra = {
                    error: isSafeError
                        ? errorMsg
                        : "Failed to fetch Ethos score",
                }
            }
            break
        }

        case "getEthosIdentities": {
            try {
                response.response =
                    await EthosIdentityProvider.listIdentities(identityTarget(params, sender))
            } catch (error) {
                response.result = 400
                response.response = null
                response.extra = {
                    error: "Failed to fetch Ethos identities",
                }
            }
            break
        }

        case "syncNewBlock": {
            const block = params[0]

            if (block.number <= getSharedState.lastBlockNumber) {
                void BroadcastManager.checkBlockAtKnownHeight(sender, block)
                response.result = 200
                response.response = "Block is already processed"
                break
            }

            await syncLock.runExclusive(async () => {
                response.response = await BroadcastManager.handleNewBlock(
                    sender,
                    params[0],
                )
            })
            break
        }

        case "updateSyncData": {
            response.response = await BroadcastManager.handleUpdatePeerSyncData(
                sender,
                params[0],
            )
            break
        }

        // case "getAccountByTelegramUsername": {
        //     const username = params[0]

        //     if (!username) {
        //         response.result = 400
        //         response.response = "No username specified"
        //         break
        //     }

        //     response.response = await GCR.getAccountByTelegramUsername(username)
        //     break
        // }

        // SECTION Web2 Identity Management

        // SECTION StorageProgram Query Methods

        // REVIEW: Get storage program by address
        case "getStorageProgram": {
            const storageAddress = params[0]
            // Only the verified sender counts; an address in params is a claim.
            const requesterAddress = sender || undefined

            if (!storageAddress) {
                response.result = 400
                response.response = null
                response.extra = { error: "Storage address is required" }
                break
            }

            try {
                const db = await Datasource.getInstance()
                const repository = db
                    .getDataSource()
                    .getRepository(GCRStorageProgram)

                const program =
                    await GCRStorageProgramRoutines.getStorageProgram(
                        storageAddress,
                        repository,
                    )

                if (!program) {
                    response.result = 404
                    response.response = null
                    response.extra = {
                        error: `Storage program not found: ${storageAddress}`,
                    }
                    break
                }

                // Check read permission
                const hasReadAccess =
                    GCRStorageProgramRoutines.checkReadPermission(
                        program,
                        requesterAddress,
                    )

                if (!hasReadAccess) {
                    response.result = 403
                    response.response = null
                    response.extra = {
                        error: "Permission denied: You do not have read access to this storage program",
                    }
                    break
                }

                response.response = {
                    storageAddress: program.storageAddress,
                    owner: program.owner,
                    programName: program.programName,
                    encoding: program.encoding,
                    data: program.data,
                    metadata: program.metadata,
                    storageLocation: program.storageLocation,
                    sizeBytes: program.sizeBytes,
                    createdAt: program.createdAt.toISOString(),
                    updatedAt: program.updatedAt.toISOString(),
                }
            } catch (error) {
                response.result = 500
                response.response = null
                response.extra = {
                    error:
                        error instanceof Error ? error.message : String(error),
                }
            }
            break
        }

        // REVIEW: Get storage programs by owner
        case "getStorageProgramsByOwner": {
            const owner = params[0]
            const requesterAddress = sender || undefined
            const options = params[2] || {} // Optional { limit, offset }

            if (!owner) {
                response.result = 400
                response.response = null
                response.extra = { error: "Owner address is required" }
                break
            }

            try {
                const db = await Datasource.getInstance()
                const repository = db
                    .getDataSource()
                    .getRepository(GCRStorageProgram)

                // ACL filtering and pagination both happen in SQL.
                const accessiblePrograms =
                    await GCRStorageProgramRoutines.getStorageProgramsByOwner(
                        owner,
                        repository,
                        typeof requesterAddress === "string" &&
                            requesterAddress.length > 0
                            ? requesterAddress
                            : undefined,
                        {
                            limit:
                                typeof options.limit === "number"
                                    ? options.limit
                                    : undefined,
                            offset:
                                typeof options.offset === "number"
                                    ? options.offset
                                    : undefined,
                        },
                    )

                response.response = accessiblePrograms.map(
                    toStorageProgramListItem,
                )
            } catch (error) {
                response.result = 500
                response.response = null
                response.extra = {
                    error:
                        error instanceof Error ? error.message : String(error),
                }
            }
            break
        }

        // REVIEW: Search storage programs by name
        case "searchStoragePrograms": {
            const query = params[0]
            const options = params[1] || {} // { limit, offset, exactMatch }
            const requesterAddress = sender || undefined

            if (!query || (typeof query === "string" && query.trim() === "")) {
                response.result = 400
                response.response = null
                response.extra = { error: "Search query is required" }
                break
            }

            try {
                const db = await Datasource.getInstance()
                const repository = db
                    .getDataSource()
                    .getRepository(GCRStorageProgram)

                // ACL filtering happens in SQL so LIMIT/OFFSET produce full
                // pages (no post-fetch JS filter that would silently shorten
                // them).
                const accessiblePrograms =
                    await GCRStorageProgramRoutines.searchStorageProgramsByName(
                        typeof query === "string"
                            ? query.trim()
                            : String(query),
                        repository,
                        {
                            limit: options.limit,
                            offset: options.offset,
                            exactMatch: options.exactMatch === true,
                            requesterAddress:
                                typeof requesterAddress === "string" &&
                                requesterAddress.length > 0
                                    ? requesterAddress
                                    : undefined,
                        },
                    )

                response.response = accessiblePrograms.map(
                    toStorageProgramListItem,
                )
            } catch (error) {
                response.result = 500
                response.response = null
                response.extra = {
                    error:
                        error instanceof Error ? error.message : String(error),
                }
            }
            break
        }

        default:
            response.result = 400
            response.response = false
            response.extra = `Unknown message: ${String(method).slice(0, 64)}`
            return response
    }

    // Check if the response is valid
    if (response.response === false) {
        response.result = 400
        response.extra = "Payload failed to execute"
    }

    return response
}
