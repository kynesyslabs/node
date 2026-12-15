/** Maximum character length of a UD link challenge message. */
export const UD_SIGNED_DATA_MAX_LENGTH = 2048

const CHALLENGE_PREFIX = "Link "
const CHALLENGE_MARKER = " to Demos identity "
const MIN_CHALLENGE_LINE_LENGTH =
    CHALLENGE_PREFIX.length + 1 + CHALLENGE_MARKER.length + 1

const INVALID_CHALLENGE_MESSAGE =
    "Challenge message does not contain correct Demos public key or format is invalid"

function isLineTerminator(code: number): boolean {
    return code === 0x0a || code === 0x0d || code === 0x2028 || code === 0x2029
}

function isHexCode(code: number): boolean {
    return (
        (code >= 0x30 && code <= 0x39) ||
        (code >= 0x41 && code <= 0x46) ||
        (code >= 0x61 && code <= 0x66)
    )
}

function readOptional0xHex(line: string, start: number): string | null {
    let pos = start
    if (
        line.charCodeAt(pos) === 0x30 &&
        line.charCodeAt(pos + 1) === 0x78 &&
        pos + 2 < line.length &&
        isHexCode(line.charCodeAt(pos + 2))
    ) {
        pos += 2
    }
    let end = pos
    while (end < line.length && isHexCode(line.charCodeAt(end))) {
        end++
    }
    return end > pos ? line.slice(pos, end) : null
}

/**
 * Refuses missing, non-string, or oversized UD link challenge messages.
 */
export function udSignedDataLengthRefusal(signedData: unknown): string | null {
    if (typeof signedData !== "string" || signedData.length === 0) {
        return "Challenge message is missing or invalid"
    }
    if (signedData.length > UD_SIGNED_DATA_MAX_LENGTH) {
        return `Challenge message is longer than ${UD_SIGNED_DATA_MAX_LENGTH} characters`
    }
    return null
}

/**
 * Extracts the hex Demos public key from a UD link challenge message matching
 * `Link <non-empty> to Demos identity [0x]<hex>` on a single line.
 */
export function extractUdChallengeSender(signedData: string): string | null {
    let lineStart = 0
    const len = signedData.length

    while (lineStart < len) {
        let lineEnd = lineStart
        while (lineEnd < len && !isLineTerminator(signedData.charCodeAt(lineEnd))) {
            lineEnd++
        }

        if (lineEnd - lineStart >= MIN_CHALLENGE_LINE_LENGTH) {
            const line = signedData.slice(lineStart, lineEnd)
            const firstLink = line.indexOf(CHALLENGE_PREFIX)
            if (firstLink !== -1) {
                const minMarker = firstLink + CHALLENGE_PREFIX.length + 1
                let searchFrom = line.length - CHALLENGE_MARKER.length - 1
                while (searchFrom >= minMarker) {
                    const marker = line.lastIndexOf(CHALLENGE_MARKER, searchFrom)
                    if (marker < minMarker) break
                    const hex = readOptional0xHex(
                        line,
                        marker + CHALLENGE_MARKER.length,
                    )
                    if (hex !== null) return hex
                    searchFrom = marker - 1
                }
            }
        }

        lineStart = lineEnd + 1
    }

    return null
}

/**
 * Checks that `signedData` is within {@link UD_SIGNED_DATA_MAX_LENGTH} and
 * contains a UD link challenge naming `sender`.
 */
export function verifyUdChallenge(
    signedData: unknown,
    sender: string,
): { ok: true } | { ok: false; message: string } {
    const lengthRefusal = udSignedDataLengthRefusal(signedData)
    if (lengthRefusal) {
        return { ok: false, message: lengthRefusal }
    }

    const normalizedSender =
        typeof sender === "string"
            ? sender.replace(/^0x/i, "").toLowerCase()
            : ""
    if (normalizedSender.length === 0) {
        return { ok: false, message: INVALID_CHALLENGE_MESSAGE }
    }

    const extracted = extractUdChallengeSender(signedData as string)
    if (!extracted || extracted.toLowerCase() !== normalizedSender) {
        return { ok: false, message: INVALID_CHALLENGE_MESSAGE }
    }

    return { ok: true }
}
