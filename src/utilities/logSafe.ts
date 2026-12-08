// C0, DEL, C1 and the Unicode line and paragraph separators.
// eslint-disable-next-line no-control-regex
const CONTROL_CHARACTERS = new RegExp("[\\u0000-\\u001f\\u007f-\\u009f\\u2028\\u2029]", "g")

/**
 * Renders a client-provided value for a log line. Control characters would let
 * the sender start a line of their own in the log, and an unbounded value
 * would let one request fill it.
 */
export function sanitizeForLog(value: unknown, maxLength = 64): string {
    const text = typeof value === "string" ? value : String(value)
    const clean = text.replace(CONTROL_CHARACTERS, "")
    return clean.length > maxLength ? `${clean.slice(0, maxLength)}...` : clean
}

/** Longest message one log entry keeps, in characters. */
export const LOG_MESSAGE_MAX_CHARS = 16 * 1024

/**
 * Cut a log message to LOG_MESSAGE_MAX_CHARS, so no single call can fill the
 * in-memory ring, the log files or the terminal, whatever it was handed.
 */
export function capLogMessage(message: string): string {
    if (message.length <= LOG_MESSAGE_MAX_CHARS) return message
    const cut = message.length - LOG_MESSAGE_MAX_CHARS
    return `${message.slice(0, LOG_MESSAGE_MAX_CHARS)}... [${cut} more characters]`
}

/**
 * A value as one sanitized JSON line of at most `maxLength` characters, for
 * client data of any size and depth. Bigints print as decimals; a value
 * JSON cannot render (a cycle) prints as the reason instead of throwing.
 */
export function jsonForLog(value: unknown, maxLength = 512): string {
    let text: string
    try {
        text =
            JSON.stringify(value, (_key, item) =>
                typeof item === "bigint" ? item.toString() : item,
            ) ?? String(value)
    } catch (error) {
        text = `unprintable (${error instanceof Error ? error.message : String(error)})`
    }
    return sanitizeForLog(text, maxLength)
}
