/**
 * What an XM log may say about an error: its class and, when it is a short
 * [A-Z0-9_] token, its code (for example `Error CALL_EXCEPTION`). Messages,
 * short messages and revert reasons can quote the signed transaction or the
 * call arguments, so the full error goes to the caller only.
 */
export default function errorKind(error: unknown): string {
    if (error === null || typeof error !== "object") return typeof error
    // NOTE The class comes from the prototype, which a remote party cannot set
    const name = Object.getPrototypeOf(error)?.constructor?.name
    const kind = typeof name === "string" && /^\w{1,64}$/.test(name) ? name : "object"
    const { code } = error as { code?: unknown }
    return typeof code === "string" && /^[A-Z0-9_]{1,32}$/.test(code)
        ? `${kind} ${code}`
        : kind
}

/**
 * A caller-supplied field as one log value: a string is JSON-escaped, with
 * DEL, C1 controls and U+2028/U+2029 also escaped as a 4-digit hex escape,
 * and cut to 64 characters inside its quotes. Anything else is logged as its
 * type.
 */
export function logField(value: unknown): string {
    if (typeof value !== "string") return typeof value
    let escaped = ""
    for (const char of value) {
        const code = char.charCodeAt(0)
        // NOTE JSON.stringify leaves DEL, C1 and U+2028/U+2029 as they are
        const next =
            (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029
                ? `\\u${code.toString(16).padStart(4, "0")}`
                : JSON.stringify(char).slice(1, -1)
        if (escaped.length + next.length > 64) break
        escaped += next
    }
    return `"${escaped}"`
}

export const MAX_XM_ERROR_CHARS = 512

/** Returns an error message of at most `maxChars` characters with raw hex blobs omitted. */
export function boundErrorMessage(error: unknown, maxChars = MAX_XM_ERROR_CHARS): string {
    const e = error !== null && typeof error === "object" ? (error as { shortMessage?: unknown; message?: unknown }) : null
    let raw: string
    if (typeof e?.shortMessage === "string" && e.shortMessage.length > 0) raw = e.shortMessage
    else if (typeof e?.message === "string" && e.message.length > 0) raw = e.message
    else if (typeof error === "string") raw = error
    else { try { raw = String(error) } catch { raw = "Unknown error" } }
    const win = Math.max(maxChars * 4, 256)
    const cut = raw.length > win
    const cleaned = (cut ? raw.slice(0, win) : raw)
        .replace(/\bdata="0x[0-9a-fA-F]*"?/g, 'data="[omitted]"')
        .replace(/0x[0-9a-fA-F]{129,}/g, "[hex omitted]")
    if (cleaned.length > maxChars) return cleaned.slice(0, Math.max(0, maxChars - 3)) + "..."
    return cut && cleaned.length + 3 <= maxChars ? cleaned + "..." : cleaned
}

/** Replaces an XM op result's `error` with bounded text when that text, or its JSON form, is over MAX_XM_ERROR_CHARS. */
export function boundResultError(result: unknown): void {
    const r = result as { error?: unknown } | null
    if (r === null || typeof r !== "object" || r.error == null) return
    let text: unknown = r.error
    try { if (typeof text !== "string") text = JSON.stringify(text, (_, v) => (typeof v === "bigint" ? v.toString() : v)) } catch { return }
    if (typeof text === "string" && text.length > MAX_XM_ERROR_CHARS) r.error = boundErrorMessage(text)
}

/**
 * A caller-supplied collection as its entry count, its first 10 entries as
 * `describe` gives them and a count of the rest. Only an object or an array
 * is enumerated (a string would give one entry per character), anything else
 * counts as empty. The legacy `log` wrapper has no level check, so the line is
 * bounded instead: only the first 10 entries are described.
 */
export function logEntries(
    collection: unknown,
    noun: string,
    describe: (entry: any) => string,
): string {
    // NOTE An array is used as is: Object.values would copy every entry
    const entries = Array.isArray(collection)
        ? collection
        : collection && typeof collection === "object"
          ? Object.values(collection)
          : []
    const listed = entries.slice(0, 10).map(describe)
    if (entries.length > 10) listed.push(`${entries.length - 10} more`)
    return `${entries.length} ${noun}: ${listed.join(", ")}`
}
