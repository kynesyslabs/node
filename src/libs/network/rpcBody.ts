import Hashing from "src/libs/crypto/hashing"

import type { AuthContext } from "./authContext"
import { BULK_PEER_METHODS, CLIENT_JSON_LIMITS, parseBoundedJson, topLevelMemberIs } from "./boundedJson"
import { reserveMergeBytes } from "./mergeBudget"
import { malformedEnrollmentCall } from "./routines/nodecalls/enrollmentJson"
import { audienceKey, LARGE_BODY_METHOD } from "./peerHttpAuth"
import { broadcastSizeRefusal } from "./rpcRateLimit"
import { TXS_MAX_BYTES } from "src/libs/gossip/topics"
import { BROADCAST_BODY_SLACK_BYTES } from "src/utilities/constants"
import {
    WEB2_PROXY_REQUEST_MAX_BYTES,
    WEB2_PROXY_REQUEST_METHOD,
} from "src/features/web2/web2RequestLimits"

/** What the main RPC route made of a request body: the payload, or the answer refusing it. */
export type RpcBody =
    | { ok: true; payload: unknown; rawBytes: number; reservedBytes?: number }
    | { ok: false; status: number; error: string }

/**
 * How a body past the public limit starts: the merge request as the node's
 * own client writes it. The limit middleware let such a body through for
 * its method header alone; the bytes have to say the same before they are
 * parsed.
 */
const LARGE_BODY_PREFIX = `{"method":${JSON.stringify(LARGE_BODY_METHOD)},`

const OPEN_OBJECT = 123

/** The first byte that is not JSON whitespace, or -1. */
function firstSignificantByte(raw: Uint8Array): number {
    for (const byte of raw) {
        if (byte !== 0x20 && byte !== 0x09 && byte !== 0x0a && byte !== 0x0d) {
            return byte
        }
    }
    return -1
}

function startsWith(raw: Uint8Array, prefix: string): boolean {
    const bytes = new TextEncoder().encode(prefix)
    if (raw.length < bytes.length) return false
    for (let i = 0; i < bytes.length; i++) {
        if (raw[i] !== bytes[i]) return false
    }
    return true
}

/**
 * Reads and parses the main RPC route's body. A body-bound signature must
 * cover these exact bytes; a body past `maxBytes` (the limit middleware let
 * it through as a validator's merge) must be the merge; a `web2ProxyRequest`
 * body past WEB2_PROXY_REQUEST_MAX_BYTES is refused before parsing, wherever
 * its method member sits; anything else must be a JSON object within the
 * bounded parser's shape.
 */
/** The verified signer of a request, as the merge budget keys it. */
function signerKey(auth: Pick<AuthContext, "verified"> & Partial<Pick<AuthContext, "publicKey">>): string | null {
    if (!auth.verified || !auth.publicKey) return null
    return audienceKey(auth.publicKey.includes(":") ? auth.publicKey.split(":")[1] : auth.publicKey)
}

export async function readRpcBody(
    req: Request,
    auth: Pick<AuthContext, "verified" | "bodyHash"> &
        Partial<Pick<AuthContext, "publicKey">>,
    maxBytes: number,
    preReservedBytes?: number,
    /** The request is signed by a validator or this node (verified before the body is read). */
    trustedSender = false,
    /** The body hash a gateway signed for this request, when one forwarded it. */
    gatewayBodyHash?: string,
): Promise<RpcBody> {
    const raw = new Uint8Array(await req.arrayBuffer())
    const large = raw.length > maxBytes
    let reservedBytes = preReservedBytes

    // Charge a large body's bytes against the merge budget before hashing it.
    if (large) {
        const signer = signerKey(auth)
        if (!signer) {
            return { ok: false, status: 413, error: "Request body too large" }
        }
        if (reservedBytes === undefined) {
            if (reserveMergeBytes(signer, raw.length)) {
                return {
                    ok: false,
                    status: 429,
                    error: "Mempool exchange over budget",
                }
            }
            reservedBytes = raw.length
        } else if (raw.length > reservedBytes) {
            if (reserveMergeBytes(signer, raw.length - reservedBytes)) {
                return {
                    ok: false,
                    status: 429,
                    error: "Mempool exchange over budget",
                }
            }
            reservedBytes = raw.length
        }
    }

    // Anything else is captured headers carrying another body.
    if (auth.verified && auth.bodyHash) {
        if (Hashing.sha256Bytes(raw) !== auth.bodyHash) {
            return {
                ok: false,
                status: 401,
                error: "Request body does not match the signed body hash",
            }
        }
    }

    if (gatewayBodyHash !== undefined && Hashing.sha256Bytes(raw) !== gatewayBodyHash) {
        return {
            ok: false,
            status: 401,
            error: "Request body does not match the gateway's signed body hash",
        }
    }

    if (large && !startsWith(raw, LARGE_BODY_PREFIX)) {
        return { ok: false, status: 413, error: "Request body too large" }
    }
    if (firstSignificantByte(raw) !== OPEN_OBJECT) {
        return { ok: false, status: 400, error: "Invalid request format" }
    }

    const text = new TextDecoder().decode(raw)
    if (
        raw.length > WEB2_PROXY_REQUEST_MAX_BYTES &&
        topLevelMemberIs(text, "method", WEB2_PROXY_REQUEST_METHOD)
    ) {
        return { ok: false, status: 413, error: "Request body too large" }
    }

    // A confirmTx or broadcastTx over the tx limit is refused before parsing.
    if (
        raw.length > TXS_MAX_BYTES + BROADCAST_BODY_SLACK_BYTES &&
        topLevelMemberIs(text, "method", "execute")
    ) {
        const oversize = broadcastSizeRefusal(raw.length)
        if (oversize) return { ok: false, status: 413, error: oversize }
    }

    // A validator's pool merge or consensus message combines many
    // transactions, each held to the client bound when it entered a pool.
    // Its other calls are one request each, held like a client's.
    let bulk =
        trustedSender && [...BULK_PEER_METHODS].some(method => topLevelMemberIs(text, "method", method))
    // Its unbounded parse is paid for from the sender's merge budget first,
    // malformed or not.
    if (bulk && reservedBytes === undefined) {
        const signer = signerKey(auth)
        if (!signer) {
            bulk = false
        } else if (reserveMergeBytes(signer, raw.length)) {
            return { ok: false, status: 429, error: "Mempool exchange over budget" }
        } else {
            reservedBytes = raw.length
        }
    }
    const limits = bulk ? undefined : CLIENT_JSON_LIMITS
    let payload: unknown
    try {
        payload = parseBoundedJson(text, limits)
        if (malformedEnrollmentCall(payload, text, raw)) {
            return { ok: false, status: 400, error: "Invalid request format" }
        }
    } catch {
        return { ok: false, status: 400, error: "Invalid request format" }
    }

    // A later duplicate key is the one JSON.parse keeps.
    if (large && (payload as { method?: unknown }).method !== LARGE_BODY_METHOD) {
        return { ok: false, status: 413, error: "Request body too large" }
    }
    return {
        ok: true,
        payload,
        rawBytes: raw.length,
        ...(reservedBytes !== undefined ? { reservedBytes } : {}),
    }
}
