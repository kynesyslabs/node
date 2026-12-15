import { Middleware } from "../bunServer"
import { InFlightBytes, InFlightLimits } from "./inFlightBytes"

export interface BodyLimitOptions {
    /** Largest body an ordinary caller may send, in bytes. */
    maxBytes: number
    /** Largest body a trusted caller may send, in bytes. */
    peerMaxBytes: number
    /**
     * The key of a caller allowed the larger limit for this request, or null.
     * Asked only for a body over maxBytes, before the body is read, so it may
     * look only at the headers.
     */
    largeBodyCaller: (req: Request) => Promise<string | null> | string | null
    /** Key of the caller for the ordinary in-flight bound, e.g. its IP. */
    callerKey: (req: Request) => string
    /** Ordinary bodies larger than this count against `inFlight`. */
    trackedMinBytes: number
    /** Bound on ordinary bodies over trackedMinBytes still being served. */
    inFlight: InFlightLimits
    /** Bound on bodies over maxBytes still being served. */
    largeInFlight: InFlightLimits
    /**
     * Optional budget check for a body over maxBytes, called with the caller
     * key and declared length once an in-flight slot is reserved and before
     * the body is read. Returning false turns the request away with 429.
     */
    admitLargeBody?: (
        caller: string,
        length: number,
        req: Request,
    ) => Promise<boolean> | boolean
}

const BODYLESS_METHODS = new Set(["GET", "HEAD", "OPTIONS"])

/** Seconds a caller turned away for bytes in flight should wait. */
const BUSY_RETRY_SECONDS = "1"

function reject(status: number, error: string, limit?: number): Response {
    return new Response(
        JSON.stringify(limit === undefined ? { error } : { error, limit }),
        { status, headers: { "Content-Type": "application/json" } },
    )
}

function busy(error = "Too many request bytes in flight"): Response {
    return new Response(
        JSON.stringify({ error }),
        {
            status: 429,
            headers: {
                "Content-Type": "application/json",
                "Retry-After": BUSY_RETRY_SECONDS,
            },
        },
    )
}

/**
 * Refuses a request whose declared body is over the caller's limit before any
 * handler reads it, so an oversized JSON document is never buffered or parsed.
 *
 * The length has to be declared: a chunked body has no size to check up
 * front, and the server's own ceiling would then be the only bound. Every
 * client of this API (axios, fetch, the SDK) sends a Content-Length for a
 * JSON body, so a request without one is turned away instead of streamed.
 *
 * Bodies past a small size also hold their length against an in-flight
 * bound per caller and in total until answered, and bodies past the
 * ordinary limit against a separate, larger one: a few large bodies at a
 * time are served, a flood of them waits outside.
 *
 * Trusted callers are looked up only when the body is over the ordinary
 * limit, so normal traffic never pays for the lookup.
 */
export function bodyLimit(options: BodyLimitOptions): Middleware {
    const inFlight = new InFlightBytes(options.inFlight)
    const largeInFlight = new InFlightBytes(options.largeInFlight)

    return async (req, next) => {
        if (BODYLESS_METHODS.has(req.method)) {
            return await next()
        }

        const declared = req.headers.get("content-length")
        if (declared === null) {
            // A request with no body has nothing to bound.
            if (req.body === null) {
                return await next()
            }
            return reject(411, "Content-Length required")
        }

        const length = Number(declared)
        if (!Number.isInteger(length) || length < 0) {
            return reject(400, "Invalid Content-Length")
        }

        let release: (() => void) | null
        let largeCaller: string | null = null
        if (length <= options.maxBytes) {
            if (length <= options.trackedMinBytes) {
                return await next()
            }
            release = inFlight.reserve(options.callerKey(req), length)
        } else {
            const caller =
                length <= options.peerMaxBytes
                    ? await options.largeBodyCaller(req)
                    : null
            if (caller === null) {
                return reject(413, "Request body too large", options.maxBytes)
            }
            largeCaller = caller
            release = largeInFlight.reserve(caller, length)
        }

        if (release === null) {
            return busy()
        }
        try {
            if (
                largeCaller !== null &&
                options.admitLargeBody &&
                !(await options.admitLargeBody(largeCaller, length, req))
            ) {
                return busy("Mempool exchange over budget")
            }
            return await next()
        } finally {
            release()
        }
    }
}
