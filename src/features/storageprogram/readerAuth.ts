import type { AuthContext } from "src/libs/network/authContext"
import Hashing from "src/libs/crypto/hashing"

/** nodeCall reads whose ACL takes the sender as the requester. */
const ACL_READ_NODE_CALLS = new Set([
    "getStorageProgram",
    "getStorageProgramAll",
    "getStorageProgramFields",
    "getStorageProgramFieldType",
    "getStorageProgramItem",
    "getStorageProgramValue",
    "getStorageProgramsByOwner",
    "hasStorageProgramField",
    "searchStoragePrograms",
])

/** gcr_routine reads whose ACL takes the sender as the requester. */
const ACL_READ_GCR_ROUTINES = new Set([
    "getStorageProgram",
    "getStorageProgramsByOwner",
    "searchStoragePrograms",
])

const EMPTY_BODY_HASH = Hashing.sha256Bytes(new Uint8Array())

/** Whether an RPC payload is a storage program read checked against its sender. */
export function isAclStorageRead(payload: unknown): boolean {
    const p = payload as { method?: unknown; params?: unknown[] } | null
    const first = Array.isArray(p?.params) ? (p.params[0] as Record<string, unknown> | undefined) : undefined
    if (p?.method === "nodeCall") {
        return typeof first?.message === "string" && ACL_READ_NODE_CALLS.has(first.message)
    }
    if (p?.method === "gcr_routine") {
        return typeof first?.method === "string" && ACL_READ_GCR_ROUTINES.has(first.method)
    }
    return false
}

/**
 * Whether a verified request may read as its signer. The timestamp form of
 * the auth headers signs no request and may be sent again for minutes, so
 * whoever saw them (an RPC the owner used) could read as the owner. A
 * signature over the exact body, naming this node and refused when sent
 * again, proves the signer asked for this read here.
 */
export function provesReader(auth: Pick<AuthContext, "verified" | "bodyHash" | "audienceBound">): boolean {
    return Boolean(auth.verified && auth.bodyHash && auth.audienceBound)
}

/**
 * For a GET route, which has no body: the signature must also be over the
 * empty body, so headers signed for a call with a body do not read here.
 */
export function provesGetReader(
    auth: Pick<AuthContext, "verified" | "bodyHash" | "audienceBound">,
): boolean {
    return provesReader(auth) && auth.bodyHash === EMPTY_BODY_HASH
}
