// JSON.parse keeps only the last occurrence of a member. On an already
// parsed, depth-bounded document, every colon outside strings must still
// have one corresponding own member, even if a key used a Unicode escape.
export function uniqueMembers(text: string, value: unknown): boolean {
    let count = 0
    let quoted = false
    for (let i = 0; i < text.length; i++) {
        const c = text[i]
        if (quoted && c === "\\") i++
        else if (c === "\"") quoted = !quoted
        else if (!quoted && c === ":") count++
    }
    function visit(item: unknown) {
        if (Array.isArray(item)) item.forEach(visit)
        else if (item && typeof item === "object") {
            for (const child of Object.values(item)) {
                count--
                visit(child)
            }
        }
    }
    visit(value)
    return count === 0
}

// Check the nodeCall wrapper before dispatch discards it. Keep the usual
// RPC metadata (id, etc.) outside params independent of the signed method.
export function malformedEnrollmentCall(payload: unknown, text: string, raw: Uint8Array): boolean {
    const rpc = payload as { method?: string; params?: { message?: string }[] }
    const call = rpc?.params?.[0]
    if (rpc?.method !== "nodeCall" || call?.message !== "getParticipantEnrollmentProof") return false
    if (rpc.params.length !== 1 || Object.keys(call).length !== 2 || !Object.hasOwn(call, "data")) return true
    if (text.includes("\ufffd")) {
        // Distinguish an intentional replacement character from invalid UTF-8.
        new TextDecoder("utf-8", { fatal: true }).decode(raw)
    }
    return !uniqueMembers(text, payload)
}
