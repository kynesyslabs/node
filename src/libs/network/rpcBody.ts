import Hashing from "src/libs/crypto/hashing"

import type { AuthContext } from "./authContext"
import { parseBoundedJson, topLevelMemberIs } from "./boundedJson"
import { LARGE_BODY_METHOD } from "./peerHttpAuth"
import {
    WEB2_PROXY_REQUEST_MAX_BYTES,
    WEB2_PROXY_REQUEST_METHOD,
} from "src/features/web2/web2RequestLimits"

/** What the main RPC route made of a request body: the payload, or the answer refusing it. */
export type RpcBody =
    | { ok: true; payload: unknown; bytes: number }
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
export async function readRpcBody(
    req: Request,
    auth: Pick<AuthContext, "verified" | "bodyHash">,
    maxBytes: number,
): Promise<RpcBody> {
    const raw = new Uint8Array(await req.arrayBuffer())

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

    const large = raw.length > maxBytes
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

    let payload: unknown
    try {
        payload = parseBoundedJson(text)
    } catch {
        return { ok: false, status: 400, error: "Invalid request format" }
    }

    // A later duplicate key is the one JSON.parse keeps.
    if (large && (payload as { method?: unknown }).method !== LARGE_BODY_METHOD) {
        return { ok: false, status: 413, error: "Request body too large" }
    }
    return { ok: true, payload, bytes: raw.length }
}
