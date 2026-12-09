/** Longest request id a client may name; longer ones are not echoed. */
export const MAX_REQUEST_ID_LENGTH = 64

/**
 * The request id a client put on a frame, if it is one the server echoes
 * back: a non-empty string of at most MAX_REQUEST_ID_LENGTH characters.
 * Clients match error frames to their requests by it.
 */
export function frameRequestId(frame: unknown): string | undefined {
    if (!frame || typeof frame !== "object") return undefined
    const requestId = (frame as { requestId?: unknown }).requestId
    if (typeof requestId !== "string") return undefined
    if (requestId.length === 0 || requestId.length > MAX_REQUEST_ID_LENGTH) return undefined
    return requestId
}
