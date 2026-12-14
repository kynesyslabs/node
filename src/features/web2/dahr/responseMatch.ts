import { createHash } from "node:crypto"
import type { IncomingHttpHeaders } from "node:http"
import type { IWeb2Result } from "@kynesyslabs/demosdk/types"

export type SignedWeb2Result = Partial<IWeb2Result> & {
    targetUrl?: unknown
    sessionId?: unknown
    timestamp?: unknown
}

export function bodyMatchesResponseHash(result: Partial<IWeb2Result>): boolean {
    if (result.data === undefined || result.data === null) return true
    return (
        typeof result.data === "string" &&
        typeof result.responseHash === "string" &&
        createHash("sha256").update(Buffer.from(result.data, "utf8")).digest("hex") ===
            result.responseHash
    )
}

/**
 * Why a web2Request transaction is refused at admission, or null: a result
 * it carries must hold the body its signed response hash names. Checked on
 * every admission path (RPC, gossip, mempool merge) alike.
 */
export function web2ResultRefusal(tx: { content?: { type?: unknown; data?: unknown } }): string | null {
    if (tx?.content?.type !== "web2Request") return null
    const data = tx.content.data
    const payload = Array.isArray(data)
        ? (data[1] as { message?: { web2Request?: { result?: unknown } } } | undefined)
        : undefined
    const result = payload?.message?.web2Request?.result
    if (result == null) return null
    if (typeof result !== "object" || !bodyMatchesResponseHash(result as Partial<IWeb2Result>)) {
        return "web2 result body does not match response hash"
    }
    return null
}

/** Hash the same canonical headers used by the proxy's responseHeadersHash. */
export function canonicalizeHeaders(headers: IncomingHttpHeaders): string {
    const volatile = new Set([
        "date", "set-cookie", "connection", "keep-alive", "transfer-encoding",
        "upgrade", "proxy-authenticate", "proxy-authorization", "te", "trailer",
        "via", "warning", "server", "content-length",
    ])
    const entries: Array<{ key: string; value: string }> = []
    for (const [rawKey, rawVal] of Object.entries(headers)) {
        const key = rawKey.toLowerCase()
        if (volatile.has(key) || rawVal == null) continue
        const value = Array.isArray(rawVal) ? rawVal.join(", ") : String(rawVal)
        entries.push({ key, value: value.trim() })
    }
    entries.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
    return entries.map(e => `${e.key}:${e.value}`).join("\n")
}

export function headersMatchResponseHash(headers: unknown, responseHeadersHash: unknown): boolean {
    if (!headers || typeof headers !== "object" || Array.isArray(headers)) return false
    if (typeof responseHeadersHash !== "string") return false
    // The proxy strips this credential from the result before the SDK signs it.
    if (Object.keys(headers).some(key => key.toLowerCase() === "set-cookie")) return false
    const values = Object.values(headers)
    if (!values.every(value =>
        typeof value === "string" ||
        (Array.isArray(value) && value.every(item => typeof item === "string"))
    )) return false
    return createHash("sha256")
        .update(canonicalizeHeaders(headers as IncomingHttpHeaders))
        .digest("hex") === responseHeadersHash
}

// Only statusText is compared here; headers are checked against responseHeadersHash separately.
export function responseMetadataHash(result: Partial<IWeb2Result>): string | null {
    if (typeof result.statusText !== "string") return null
    return createHash("sha256")
        .update(result.statusText)
        .digest("hex")
}
