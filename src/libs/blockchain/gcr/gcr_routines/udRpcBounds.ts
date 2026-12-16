import { FetchRequest, type FetchCancelSignal, type FetchGetUrlFunc } from "ethers"

import { boundedFetch } from "@/libs/abstraction/web2/boundedFetch"

/** A UD registry or Solana record reply is a few KiB; anything near this is not one. */
export const UD_RPC_MAX_REPLY_BYTES = 1024 * 1024
export const UD_RPC_TIMEOUT_MS = 10_000

/** Distinct domains resolved at once, node-wide; a further one is refused, not queued. */
export const UD_MAX_IN_FLIGHT = 4
/** How long a failed resolution is answered from memory instead of the RPCs. */
export const UD_MISS_TTL_MS = 60_000
export const UD_MISS_CACHE_MAX = 4096

/** Every UD RPC reply is read through this: capped, and aborted at the timeout, body included. */
export function udFetch(): typeof fetch {
    return boundedFetch({ timeoutMs: UD_RPC_TIMEOUT_MS, maxBytes: UD_RPC_MAX_REPLY_BYTES, label: "UD RPC" })
}

function udGetUrl(): FetchGetUrlFunc {
    const fetchCapped = udFetch()
    return async (req: FetchRequest, signal?: FetchCancelSignal) => {
        const ac = new AbortController()
        signal?.addListener(() => ac.abort())
        const res = await fetchCapped(req.url, {
            method: req.method,
            headers: { ...req.headers, "accept-encoding": "identity" },
            body: req.body ? Buffer.from(req.body) : undefined,
            redirect: "error",
            signal: ac.signal,
        })
        const headers: Record<string, string> = {}
        res.headers.forEach((v, k) => {
            headers[k.toLowerCase()] = v
        })
        return {
            statusCode: res.status,
            statusMessage: res.statusText,
            headers,
            body: new Uint8Array(await res.arrayBuffer()),
        }
    }
}

/** An ethers request for a UD EVM endpoint: bounded replies, no retries. */
export function udEvmRequest(rpcUrl: string): FetchRequest {
    const req = new FetchRequest(rpcUrl)
    req.timeout = UD_RPC_TIMEOUT_MS
    req.allowGzip = false
    req.retryFunc = () => Promise.resolve(false)
    req.getUrlFunc = udGetUrl()
    return req
}
