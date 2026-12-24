import { SMALL_REQUEST_MAX_PAYLOAD_SIZE } from "src/libs/omniprotocol/constants"

/** RPC method name for web2 proxy calls. */
export const WEB2_PROXY_REQUEST_METHOD = "web2ProxyRequest"

/** Maximum byte size for a web2ProxyRequest payload, matching OmniProtocol small requests. */
export const WEB2_PROXY_REQUEST_MAX_BYTES = SMALL_REQUEST_MAX_PAYLOAD_SIZE

/** Maximum number of headers accepted on a web2 proxy request. */
export const WEB2_PROXY_MAX_HEADERS = 128

const MAX_WALK_DEPTH = 64

/**
 * Returns an error message when `headers` is not a plain header map or has
 * more than `maxHeaders` own entries, or null when valid.
 */
export function web2HeaderCountProblem(
    headers: unknown,
    maxHeaders = WEB2_PROXY_MAX_HEADERS,
): string | null {
    if (headers === undefined || headers === null) return null
    if (typeof headers !== "object" || Array.isArray(headers)) {
        return "Web2 proxy request headers must be an object"
    }
    let count = 0
    for (const key in headers) {
        if (Object.prototype.hasOwnProperty.call(headers, key)) {
            if (++count > maxHeaders) {
                return `Web2 proxy request exceeds maximum of ${maxHeaders} headers`
            }
        }
    }
    return null
}

/**
 * Returns true when `value` exceeds `maxBytes` of JSON representation,
 * exceeds `MAX_WALK_DEPTH`, or contains a cyclic reference.
 */
export function exceedsJsonBytes(value: unknown, maxBytes: number): boolean {
    if (maxBytes < 0) return true
    let bytes = 0
    let steps = 0
    const seen = new Set<object>()
    const stack: Array<{ val: unknown; depth: number; exit?: object }> = [
        { val: value, depth: 0 },
    ]

    const add = (n: number): boolean => {
        bytes += n
        return bytes > maxBytes
    }

    while (stack.length > 0) {
        const frame = stack.pop()!
        if (frame.exit) {
            seen.delete(frame.exit)
            continue
        }
        const v = frame.val
        if (v === null || v === undefined) {
            if (add(4)) return true
            continue
        }
        const t = typeof v
        if (t === "string") {
            const s = v as string
            if (bytes + s.length + 2 > maxBytes) return true
            if (add(Buffer.byteLength(s, "utf8") + 2)) return true
            continue
        }
        if (t === "number") {
            if (add(String(v).length)) return true
            continue
        }
        if (t === "boolean") {
            if (add(v ? 4 : 5)) return true
            continue
        }
        if (t === "bigint") {
            if (add(String(v).length)) return true
            continue
        }
        if (t !== "object") {
            if (add(4)) return true
            continue
        }
        if (frame.depth >= MAX_WALK_DEPTH) return true
        const obj = v as object
        if (seen.has(obj)) return true
        seen.add(obj)
        stack.push({ val: undefined, depth: frame.depth, exit: obj })

        if (Array.isArray(obj)) {
            if (add(2)) return true
            const len = obj.length
            if (len > 0 && bytes + len * 2 - 1 > maxBytes) return true
            for (let i = len - 1; i >= 0; i--) {
                if (i > 0 && add(1)) return true
                stack.push({ val: obj[i], depth: frame.depth + 1 })
            }
        } else if (obj instanceof Uint8Array) {
            if (add(obj.byteLength + 2)) return true
        } else {
            if (add(2)) return true
            let first = true
            for (const key in obj) {
                if (++steps > maxBytes) return true
                if (!Object.prototype.hasOwnProperty.call(obj, key)) continue
                const val = (obj as Record<string, unknown>)[key]
                if (val === undefined) continue
                const overhead = (first ? 0 : 1) + 3
                first = false
                if (bytes + key.length + overhead > maxBytes) return true
                if (add(Buffer.byteLength(key, "utf8") + overhead)) return true
                stack.push({ val, depth: frame.depth + 1 })
            }
        }
    }
    return false
}
