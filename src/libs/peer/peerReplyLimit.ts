import axios from "axios"
import type { RPCRequest } from "@kynesyslabs/demosdk/types"

import { Config } from "src/config"
import type { JsonLimits } from "src/libs/network/boundedJson"
import {
    PEER_REPLY_BULK_MAX_BYTES,
    PEER_REPLY_DEFAULT_MAX_BYTES,
    PEER_REPLY_PEERLIST_MAX_BYTES,
    PEER_REPLY_PING_MAX_BYTES,
    PEER_REPLY_SMALL_MAX_BYTES,
    PEER_REPLY_SMALL_MAX_KEY_NAMES,
} from "src/utilities/constants"

/**
 * Axios options that stop reading a peer's reply past the largest one the
 * protocol sends: the mempool merge answers with a whole pool, so a reply
 * gets the same ceiling as a peer request body (`RPC_PEER_MAX_BODY_BYTES`).
 * Without them axios buffers and parses any size before a caller sees it.
 */
export function peerReplyLimits(
    maxBytes: number = Config.getInstance().server.rpcPeerMaxBodyBytes,
): { maxContentLength: number; maxBodyLength: number } {
    return { maxContentLength: maxBytes, maxBodyLength: maxBytes }
}

/** True when axios gave up on a reply for being over `peerReplyLimits`. */
export function isReplyTooLarge(error: unknown): boolean {
    return (
        axios.isAxiosError(error) &&
        error.code === "ERR_BAD_RESPONSE" &&
        /maxContentLength/.test(error.message)
    )
}

/** Call types whose replies carry pages of rows. */
const BULK_CALLS: ReadonlySet<string> = new Set([
    "mempool",
    "nodeCall:getBlocks",
    "nodeCall:getBlockByNumber",
    "nodeCall:getBlockTransactions",
    "nodeCall:getTxsByHashes",
    "nodeCall:getL2PSTransactions",
])

/** Call types answered with a few fields of a fixed shape. */
const SMALL_CALLS: ReadonlySet<string> = new Set([
    "ping",
    "hello_peer",
    "nodeCall:getLastBlockNumber",
    "nodeCall:getPeerlistHash",
    "nodeCall:getPeerConnectionString",
    "nodeCall:getNetworkInfo",
    "nodeCall:getGenesisDataHash",
    "nodeCall:getL2PSParticipationById",
    "consensus_routine:getValidatorTimestamp",
    "consensus_routine:getBlockTimestamp",
    "consensus_routine:getValidatorPhase",
    "consensus_routine:setValidatorPhase",
    "consensus_routine:greenlight",
    "consensus_routine:getCommonValidatorSeed",
])

/** Call type of a peer request: its method, and the routine or message it names. */
export function peerCallType(request: RPCRequest): string {
    const first = (request.params as unknown[] | undefined)?.[0] as
        | { message?: unknown; method?: unknown }
        | undefined
    const inner =
        request.method === "nodeCall"
            ? first?.message
            : request.method === "consensus_routine" || request.method === "gcr_routine"
                ? first?.method
                : undefined
    return typeof inner === "string" ? `${request.method}:${inner}` : request.method
}

/** Calls whose honest reply is far below their class bound. */
const TYPE_MAX_BYTES: ReadonlyMap<string, number> = new Map([
    ["ping", PEER_REPLY_PING_MAX_BYTES],
    ["nodeCall:getPeerlist", PEER_REPLY_PEERLIST_MAX_BYTES],
])

/** Calls outside SMALL_CALLS whose replies repeat one fixed shape. */
const NAME_CAPPED_CALLS: ReadonlySet<string> = new Set(["nodeCall:getPeerlist"])

export interface PeerReplyBound {
    /** Most bytes of reply read: past it the reply is refused unread. */
    maxBytes: number
    /** Bounds the reply's JSON is parsed under. */
    json: JsonLimits | undefined
}

/**
 * How much of a peer's reply to `request` is read and how it is parsed: the
 * one bound every peer call, over HTTP and Omni alike, reads replies under.
 * `requested` (CallOptions.maxResponseBytes) can only lower it.
 */
export function peerReplyBound(request: RPCRequest, requested?: number): PeerReplyBound {
    const type = peerCallType(request)
    const small = SMALL_CALLS.has(type)
    const forType = TYPE_MAX_BYTES.get(type) ?? (small
        ? PEER_REPLY_SMALL_MAX_BYTES
        : BULK_CALLS.has(type)
            ? PEER_REPLY_BULK_MAX_BYTES
            : PEER_REPLY_DEFAULT_MAX_BYTES)
    return {
        maxBytes: Math.min(forType, requested ?? forType, peerReplyLimits().maxContentLength),
        json: small || NAME_CAPPED_CALLS.has(type) ? { maxKeyNames: PEER_REPLY_SMALL_MAX_KEY_NAMES } : undefined,
    }
}
