import { IWeb2Request } from "@kynesyslabs/demosdk/types"
import { DAHRFactory } from "src/features/web2/dahr/DAHRFactory"
import {
    SESSION_URL_MAX_CHARS,
    Web2SessionLimitError,
} from "src/features/web2/dahr/sessionLimit"
import { DAHR } from "./dahr/DAHR"
import { WEB2_PROXY_MAX_HEADERS } from "./web2RequestLimits"
import type { Web2FetchCaller } from "src/features/web2/web2FetchLimiter"
import { sanitizeForLog } from "src/utilities/logSafe"
import log from "src/utilities/logger"

function boundedField(value: unknown, maxLength: number): string {
    if (typeof value !== "string") return ""
    return sanitizeForLog(value.slice(0, maxLength * 2), maxLength)
}

/**
 * Origin and path of an http(s) URL; never its userinfo, query or fragment.
 * Any other URL, or one past the session URL limit, is not logged.
 */
function summarizeUrl(rawUrl: unknown): string {
    if (typeof rawUrl !== "string" || !rawUrl) return ""
    if (rawUrl.length > SESSION_URL_MAX_CHARS) return "[not logged]"
    try {
        const parsed = new URL(rawUrl)
        if (parsed.protocol === "http:" || parsed.protocol === "https:") {
            return boundedField(`${parsed.origin}${parsed.pathname}`, 128)
        }
    } catch {
        // not a URL: not logged
    }
    return "[not logged]"
}

function boundedHeaderCount(headers: unknown): string {
    if (!headers || typeof headers !== "object" || Array.isArray(headers)) {
        return "0"
    }
    let count = 0
    for (const key in headers) {
        if (Object.prototype.hasOwnProperty.call(headers, key)) {
            if (++count > WEB2_PROXY_MAX_HEADERS) {
                return `>${WEB2_PROXY_MAX_HEADERS}`
            }
        }
    }
    return String(count)
}

function summarizeWeb2Request(web2Request: IWeb2Request): string {
    const raw = web2Request?.raw
    const action = boundedField(raw?.action, 32)
    const method = boundedField(raw?.method, 16)
    const url = summarizeUrl(raw?.url)
    const headers = boundedHeaderCount(raw?.headers)
    return `action=${action} method=${method} url=${url} headers=${headers}`
}

/**
 * Handles a Web2 request.
 *
 * This function receives a request from a socket and creates a DAHR instance
 * to handle the Web2 proxy functionality.
 *
 * @param {IWeb2Request} web2Request - The Web2 request to handle.
 * @param {Web2FetchCaller} caller - Who the new session counts against.
 *
 * @returns {Promise<DAHR | string>} - Returns a DAHR instance or an error message.
 *
 * @throws {Web2SessionLimitError} When the node holds its maximum of sessions.
 */
export async function handleWeb2(
    web2Request: IWeb2Request,
    caller?: Web2FetchCaller,
): Promise<string | DAHR> {
    // TODO Remember that web2 could need to be signed and could need a fee
    log.debug("[PAYLOAD FOR WEB2] [*] Received a Web2 Payload.")
    log.debug(
        `[PAYLOAD FOR WEB2] [*] Web2 Request: ${summarizeWeb2Request(web2Request)}`,
    )

    log.debug(
        "[REQUEST FOR WEB2] [+] Found and loaded payload.message as expected...",
    )

    try {
        const dahrFactoryInstance = DAHRFactory.instance
        const dahr = await dahrFactoryInstance.createDAHR(web2Request, caller)

        log.debug("[handleWeb2] DAHR instance created.")

        return dahr
    } catch (error) {
        // A full node is answered with 429 by the RPC handler, not as a fault.
        if (error instanceof Web2SessionLimitError) throw error
        log.error("Error in handleWeb2:", error)
        const errorMsg = error instanceof Error ? error.message : String(error)
        return errorMsg
    }
}
