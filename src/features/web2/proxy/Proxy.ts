import https from "https"
import http from "http"
import httpProxy from "http-proxy"
import { URL } from "url"
import net from "net"
import dns from "node:dns/promises"
import { Config } from "src/config"
import {
    isPublicAddress,
    publicOnlyLookup,
} from "src/utilities/outboundAddress"
import {
    IWeb2Request,
    IWeb2Result,
    IAuthorizationConfig,
    ISendHTTPRequestParams,
    Web2Method,
} from "@kynesyslabs/demosdk/types"
import required from "src/utilities/required"
import SharedState from "@/utilities/sharedState"
import Hashing from "src/libs/crypto/hashing"
import log from "@/utilities/logger"
import { WEB2_REQUEST_TIMEOUT_MS } from "@/libs/abstraction/web2/boundedFetch"
import {
    DAHR_PROXY_ERROR_HEADER,
    UnattestableResponseError,
} from "src/features/web2/dahr/originStatus"


/** Counts the origin response bytes one request read. */
export interface Web2FetchMeter {
    bytes: number
}

/**
 * A proxy server class that handles HTTP/HTTPS requests by creating a local proxy server.
 * This allows intercepting and forwarding requests to target URLs while managing sessions
 * and handling various protocols and authentication.
 */
/** A status Node's writeHead accepts: an integer from 100 to 999. */
function isRelayableStatus(status: number | undefined): status is number {
    return Number.isInteger(status) && (status as number) >= 100 && (status as number) <= 999
}

export class Proxy {
    private _server: http.Server | https.Server | null = null
    private _proxyPort = 0
    private _isInitialized = false
    private _currentTargetUrl = ""
    private _agent: http.Agent | null = null
    /**
     * Relay starts of this session, one at a time. Two at once would each
     * create a listening server, and only the last one is ever closed.
     */
    private _queue: Promise<void> = Promise.resolve()
    /** Set by stopProxy: the session is over, and no relay is kept again. */
    private _stopped = false

    constructor(
        private readonly _dahrSessionId: string,
        // The relay is only ever reached from this process.
        private readonly _proxyHost: string = "127.0.0.1",
        private readonly _authConfig: IAuthorizationConfig = {
            requireAuthForAll: SharedState.getInstance().PROD,
            exceptions: [],
        },
        private readonly _sslConfig: {
            verifyCertificates: boolean
        } = {
            // Only an explicit operator dev flag turns certificate checks off.
            verifyCertificates: !Config.getInstance().outbound.web2InsecureTls,
        },
        private readonly _maxResponseBytes: number = Config.getInstance()
            .outbound.web2MaxResponseBytes,
        private readonly _requestTimeoutMs: number = WEB2_REQUEST_TIMEOUT_MS,
    ) {
        required(this._dahrSessionId, "Missing dahr session Id")
    }

    /**
     * Sends an HTTP/HTTPS request through the proxy.
     *
     * `params.targetAuthorization` is the RAW token: the node adds the
     * `Bearer ` prefix itself, so pass `abc123`, not `Bearer abc123` (that
     * would be sent as `Bearer Bearer abc123`). `targetHeaders` and the URL
     * are copied into the signed on-chain `web2Request` tx; `targetAuthorization`
     * is not, so pass credentials there, not in `targetHeaders`.
     * `meter.bytes` grows by every response byte read, including those of a
     * response later refused, so the caller can be charged for them.
     * @returns Promise resolving to the response data
     * @throws Error if the proxy server fails to start or if the request fails
     */
    async sendHTTPRequest(
        params: ISendHTTPRequestParams,
        meter?: Web2FetchMeter,
    ): Promise<IWeb2Result> {
        const {
            web2Request,
            targetMethod,
            targetHeaders,
            payload,
            targetAuthorization,
        } = params
        const targetUrl = web2Request.raw.url
        required(web2Request.raw, "web2Request.raw")

        // Held until this request is connected to its relay, so the next
        // start cannot close it first and put another target on its port
        const release = await this.relayLock()
        let proxyPort: number
        try {
            proxyPort = await this.relayFor(targetUrl)
        } catch (error) {
            release()
            throw error
        }

        return new Promise<IWeb2Result>((resolve, reject) => {
            const headers = this.createHeaders(
                targetMethod,
                targetHeaders,
                targetAuthorization,
            )

            const req = http.request({
                hostname: this._proxyHost,
                port: proxyPort,
                method: targetMethod,
                path: "/",
                headers,
                timeout: this._requestTimeoutMs,
            })
            const deadline = setTimeout(() => {
                reject(
                    new Error(
                        `Web2 request did not complete within ${this._requestTimeoutMs} ms`,
                    ),
                )
                req.destroy()
            }, this._requestTimeoutMs)
            const settle =
                <T extends unknown[]>(fn: (...a: T) => void) =>
                (...a: T) => {
                    clearTimeout(deadline)
                    fn(...a)
                }
            req.once("socket", socket => {
                if (socket.connecting) socket.once("connect", release)
                else release()
            })
            resolve = settle(resolve)
            reject = settle(reject)
            req.on("timeout", () => {
                reject(
                    new Error(`Web2 request idle for ${this._requestTimeoutMs} ms`),
                )
                req.destroy()
            })
            const chunks: Buffer[] = []
            let responseHeaders: http.IncomingHttpHeaders = {}
            let statusCode = 500
            let statusMessage = "Unknown"
            let requestHash: string | undefined
            let received = 0
            let tooLarge = false

            req.on("response", res => {
                // A response the proxy made up itself must never reach
                // attestation, opt-in or not: it says nothing about the origin.
                const proxyError = res.headers[DAHR_PROXY_ERROR_HEADER]
                if (proxyError) {
                    res.resume()
                    reject(
                        new UnattestableResponseError(
                            `DAHR proxy did not relay an origin response (${String(proxyError)})`,
                            "proxy-error",
                            res.statusCode || 502,
                        ),
                    )
                    return
                }

                statusCode = res.statusCode || 500
                statusMessage = res.statusMessage || "Unknown"
                responseHeaders = res.headers

                res.on("data", chunk => {
                    if (tooLarge) return
                    received += chunk.length
                    if (meter) meter.bytes += chunk.length
                    // An unbounded body would be held in memory whole.
                    if (received > this._maxResponseBytes) {
                        tooLarge = true
                        req.destroy()
                        reject(
                            new Error(
                                `Origin response exceeds ${this._maxResponseBytes} bytes`,
                            ),
                        )
                        return
                    }
                    chunks.push(Buffer.from(chunk))
                })

                res.on("end", () => {
                    if (tooLarge) return
                    const dataBuffer = Buffer.concat(chunks)
                    const data = dataBuffer.toString()

                    // Create a hash over the exact UTF-8 bytes of the returned string data
                    const responseHash = Hashing.sha256Bytes(
                        Buffer.from(data, "utf8"),
                    )
                    const responseHeadersHash = Hashing.sha256(
                        this.canonicalizeHeaders(responseHeaders),
                    )

                    // The SDK signs these headers into the on-chain tx, and a
                    // cookie set for a credentialed request is a credential.
                    // The headers hash already leaves set-cookie out.
                    const { "set-cookie": _setCookie, ...returnedHeaders } =
                        responseHeaders

                    resolve({
                        status: statusCode,
                        statusText: statusMessage,
                        headers: returnedHeaders,
                        data: data,
                        responseHash: responseHash,
                        responseHeadersHash: responseHeadersHash,
                        // Optional: include requestHash when a body was sent
                        ...(requestHash ? { requestHash } : {}),
                    })
                })
            })

            req.on("error", error => {
                reject(error)
            })

            if (payload != null && !["GET", "DELETE"].includes(targetMethod)) {
                const body =
                    typeof payload === "string"
                        ? payload
                        : JSON.stringify(payload)
                // Compute hash over the exact bytes we are about to transmit
                requestHash = Hashing.sha256Bytes(Buffer.from(body, "utf8"))
                ;(req as any).setHeader(
                    "Content-Length",
                    Buffer.byteLength(body),
                )
                req.write(body)
            }

            req.end()
        }).finally(release)
    }

    /** Waits for the relay lock; the returned function releases it, once. */
    private async relayLock(): Promise<() => void> {
        let release!: () => void
        const held = new Promise<void>(r => (release = r))
        const before = this._queue
        this._queue = before.then(() => held)
        await before
        return release
    }

    /**
     * The port of a relay to `targetUrl`, started unless the one running
     * already relays there. Called under the relay lock.
     */
    private async relayFor(targetUrl: string): Promise<number> {
        if (this._stopped) {
            throw new Error("The web2 session's proxy is stopped")
        }
        if (this._isInitialized && this._currentTargetUrl === targetUrl) {
            return this._proxyPort
        }
        try {
            await this.startProxyServer(targetUrl)
        } catch (error) {
            log.error("[Web2API] Error starting proxy server:", error)
            throw error
        }
        // Stopped while it started: what it started is closed here
        if (this._stopped) {
            await this.closeRelay()
            throw new Error("The web2 session's proxy is stopped")
        }
        this._isInitialized = true
        this._currentTargetUrl = targetUrl
        return this._proxyPort
    }

    /**
     * Stops the proxy server and cleans up resources.
     * This method should be called when the proxy is no longer needed.
     * It stops the proxy server and closes any open connections.
     * @returns void
     */
    async stopProxy(): Promise<void> {
        this._stopped = true
        await this.closeRelay()
    }

    private async closeRelay(): Promise<void> {
        this._agent?.destroy()
        this._agent = null
        const srv = this._server
        if (!srv) {
            this._isInitialized = false
            return
        }
        await new Promise<void>(resolve => {
            srv.close(() => {
                // Only clear if we're still closing the same server
                if (this._server === srv) {
                    this._server = null
                    this._isInitialized = false
                }
                resolve()
            })
        })
    }

    private async startProxyServer(targetUrl: string): Promise<void> {
        // Whatever relay exists goes first, started for this session or not
        if (this._server || this._agent) {
            await this.closeRelay()
        }
        await this.createNewServer(targetUrl)
    }

    private relayOptions(targetUrl: string): httpProxy.ServerOptions {
        const { targetProtocol } = this.parseUrl(targetUrl)
        const isHttps = targetProtocol === "https:"
        return {
            target: targetUrl,
            changeOrigin: true,
            secure: isHttps ? this._sslConfig.verifyCertificates : false,
            ssl: isHttps
                ? { rejectUnauthorized: this._sslConfig.verifyCertificates }
                : undefined,
            // Idle limit only: a trickling origin never trips it. The total
            // deadline is enforced per request in createNewServer.
            proxyTimeout: this._requestTimeoutMs,
            timeout: this._requestTimeoutMs,
        }
    }

    private async createNewServer(targetUrl: string): Promise<void> {
        return new Promise<void>((resolve, reject) => {
            const { targetProtocol, targetHostname } = this.parseUrl(targetUrl)

            // Fast refusal for a literal or currently-private target. The
            // connection itself goes through publicOnlyLookup, which checks
            // the address actually dialled.
            const isDisallowedAddress = (addr: string): boolean =>
                !isPublicAddress(addr)

            const preflight = async () => {
                try {
                    // If hostname is already an IP, just check it; otherwise resolve all
                    const ipVersion = net.isIP(targetHostname)
                    if (ipVersion) {
                        if (isDisallowedAddress(targetHostname)) {
                            throw new Error(
                                "Target resolves to a private/link-local/loopback address",
                            )
                        }
                    } else {
                        const answers = await dns.lookup(targetHostname, {
                            all: true,
                        })
                        if (answers.some(a => isDisallowedAddress(a.address))) {
                            throw new Error(
                                "Target resolves to a private/link-local/loopback address",
                            )
                        }
                    }
                } catch (e) {
                    reject(e)
                    return false
                }
                return true
            }

            const agent =
                targetProtocol === "https:"
                    ? new https.Agent({
                          lookup: publicOnlyLookup,
                          rejectUnauthorized: this._sslConfig.verifyCertificates,
                      })
                    : new http.Agent({ lookup: publicOnlyLookup })
            // One relay per session, whatever order the calls come in
            this._agent?.destroy()
            this._agent = agent

            // Create the proxy server (defaults; per-request options are supplied in proxyServer.web)
            const proxyServer = httpProxy.createProxyServer({
                ...this.relayOptions(targetUrl),
                agent,
            })

            // http-proxy only knows an idle timeout, and its abort on a gone
            // client does not fire under Bun, so the relay cuts the origin
            // request itself; this maps each inbound request to that cut.
            const originHandlers = new WeakMap<
                http.IncomingMessage,
                (proxyReq: http.ClientRequest) => void
            >()
            proxyServer.on("proxyReq", (proxyReq, req) => {
                originHandlers.get(req)?.(proxyReq)
            })

            // Handle proxy errors
            proxyServer.on("error", (err: any, _req, res) => {
                // A cut origin errors after the response has started (or the
                // client is gone); there is nothing left to answer.
                if (
                    res instanceof http.ServerResponse &&
                    (res.headersSent || res.destroyed)
                ) {
                    res.destroy()
                    return
                }
                // Handle SSL certificate errors specifically
                if (
                    err.code === "UNABLE_TO_VERIFY_LEAF_SIGNATURE" ||
                    err.code === "CERT_HAS_EXPIRED" ||
                    err.code === "DEPTH_ZERO_SELF_SIGNED_CERT"
                ) {
                    if (res instanceof http.ServerResponse) {
                        res.writeHead(502, {
                            "Content-Type": "application/json",
                            [DAHR_PROXY_ERROR_HEADER]: "tls",
                        })
                        res.end(
                            JSON.stringify({
                                error: "SSL Certificate verification failed",
                                message: err.message,
                                code: err.code,
                            }),
                        )
                    }
                    return
                }

                // Handle other proxy errors
                if (res instanceof http.ServerResponse) {
                    res.writeHead(500, {
                        "Content-Type": "application/json",
                        [DAHR_PROXY_ERROR_HEADER]: "upstream",
                    })
                    res.end(
                        JSON.stringify({
                            error: "Proxy error",
                            message: err.message,
                        }),
                    )
                } else if (res instanceof net.Socket) {
                    log.error("[Web2API] Socket error:", err)
                    res.end(
                        "HTTP/1.1 500 Internal Server Error\r\n\r\n" +
                            JSON.stringify({
                                error: "Proxy error",
                                message: err.message,
                            }),
                    )
                }
            })

            // Listen for proxy responses to set the correct status code
            proxyServer.on("proxyRes", (proxyRes, _req, res) => {
                // The origin must not be able to forge the proxy's own marker.
                delete proxyRes.headers[DAHR_PROXY_ERROR_HEADER]
                // This runs in an event listener, outside any caller's
                // try/catch: a status or header writeHead refuses would
                // otherwise throw out of the process.
                const status = proxyRes.statusCode
                try {
                    if (!isRelayableStatus(status)) {
                        throw new Error(`the origin answered HTTP status ${String(status)}`)
                    }
                    res.writeHead(status, proxyRes.headers)
                } catch (error) {
                    proxyRes.destroy()
                    if (!res.headersSent) {
                        res.writeHead(502, {
                            "Content-Type": "application/json",
                            [DAHR_PROXY_ERROR_HEADER]: "upstream",
                        })
                    }
                    res.end(
                        JSON.stringify({
                            error: "Proxy error",
                            message: error instanceof Error ? error.message : String(error),
                        }),
                    )
                }
            })

            // Create the main HTTP server
            this._server?.close()
            this._server = http.createServer(async (req, res) => {
                let origin: http.ClientRequest | null = null
                let closed = false
                const deadline = setTimeout(() => {
                    res.destroy()
                    origin?.destroy()
                }, this._requestTimeoutMs)
                // A finished response's socket may serve the next keep-alive
                // request, so the deadline must not outlive it.
                res.on("finish", () => clearTimeout(deadline))
                // A caller that left early must not keep the origin busy.
                res.on("close", () => {
                    closed = true
                    clearTimeout(deadline)
                    if (!res.writableFinished) origin?.destroy()
                })
                originHandlers.set(req, proxyReq => {
                    origin = proxyReq
                    if (closed && !res.writableFinished) proxyReq.destroy()
                })

                if (!this.isAuthorizedRequest(req)) {
                    res.writeHead(403, {
                        [DAHR_PROXY_ERROR_HEADER]: "unauthorized",
                    })
                    res.end("Unauthorized")
                    return
                }

                // Ensure target is still safe at request time (DNS may have changed)
                const ok = await preflight()
                if (!ok) {
                    res.writeHead(400, {
                        [DAHR_PROXY_ERROR_HEADER]: "invalid-target",
                    })
                    res.end("Invalid target host")
                    return
                }

                const { targetPathname, targetSearch, targetOrigin } =
                    this.parseUrl(targetUrl)
                const outgoingPath = targetPathname + targetSearch

                // Overwrite req.url with the correct path/query before proxying
                req.url = outgoingPath

                proxyServer.web(req, res, {
                    target: targetOrigin,
                    agent,
                    changeOrigin: true,
                    secure:
                        targetProtocol === "https:"
                            ? this._sslConfig.verifyCertificates
                            : false,
                })
            })

            // Start the server
            this._server.listen(0, this._proxyHost, () => {
                const address = this._server?.address()
                if (typeof address === "object" && address !== null) {
                    this._proxyPort = address.port
                    resolve()
                } else {
                    reject(new Error("[Web2API] Failed to get server address"))
                }
            })

            // Error handling for the main HTTP server
            this._server.on("error", error => {
                log.error("[Web2API] HTTP Server error:", error)
                reject(error)
            })
        })
    }

    private isAuthorizedRequest(req: http.IncomingMessage): boolean {
        const sessionIdHeader = req.headers["x-dahr-session-id"]
        const url = req.url || ""
        const method = req.method as Web2Method

        // Check if this URL/method combination is in exceptions
        const isExempt = this._authConfig.exceptions.some(
            exception =>
                exception.urlPattern.test(url) &&
                exception.methods.includes(method),
        )

        if (isExempt) {
            return true
        }

        if (this._authConfig.requireAuthForAll) {
            return (
                typeof sessionIdHeader === "string" &&
                sessionIdHeader === this._dahrSessionId
            )
        }

        return true
    }

    private parseUrl(url: string) {
        const parsedUrl = new URL(url)
        return {
            targetProtocol: parsedUrl.protocol,
            targetHostname: parsedUrl.hostname,
            targetPathname: parsedUrl.pathname,
            targetSearch: parsedUrl.search,
            targetFullPath: parsedUrl.pathname + parsedUrl.search,
            targetOrigin: parsedUrl.origin,
            targetPort: parsedUrl.port
                ? Number(parsedUrl.port)
                : parsedUrl.protocol === "https:"
                  ? 443
                  : parsedUrl.protocol === "http:"
                    ? 80
                    : undefined,
        }
    }

    private createHeaders(
        targetMethod: Web2Method,
        targetHeaders: IWeb2Request["raw"]["headers"],
        targetAuthorization: string,
    ): IWeb2Request["raw"]["headers"] {
        // Base headers - only essential ones
        const headers: IWeb2Request["raw"]["headers"] = {
            "x-dahr-session-id": this._dahrSessionId,
        }

        // Convert all targetHeaders values to strings
        for (const [key, value] of Object.entries(targetHeaders)) {
            if (Array.isArray(value)) {
                headers[key] = value.join(", ")
            } else if (value !== undefined) {
                headers[key] = value.toString()
            }
        }

        // Only set Content-Type if not provided by user, in any letter case:
        // a second key would replace the caller's value on the wire
        const hasContentType = Object.keys(headers).some(
            k => k.toLowerCase() === "content-type",
        )
        if (["POST", "PUT", "PATCH"].includes(targetMethod) && !hasContentType) {
            headers["Content-Type"] = "application/json"
        }

        // Default to identity encoding for deterministic response bytes if not set by caller
        const hasAcceptEncoding = Object.keys(headers).some(
            k => k.toLowerCase() === "accept-encoding",
        )
        if (!hasAcceptEncoding) {
            headers["Accept-Encoding"] = "identity"
        }

        // Only forward an Authorization the caller actually supplied.
        // `requireAuthForAll` governs INBOUND access to this proxy (the
        // x-dahr-session-id check in isAuthorizedRequest) and says nothing
        // about what the target site should receive. Keying the outbound
        // header on it stamps `Bearer undefined` onto every proxied request,
        // which any site that validates the header rejects — GitHub answers
        // 401 on api.github.com and 404 on raw.githubusercontent.com.
        if (targetAuthorization) {
            // A caller header under any other casing would also go on the
            // wire, so the target could read the caller's value instead of
            // the token.
            for (const key of Object.keys(headers)) {
                if (key.toLowerCase() === "authorization") {
                    delete headers[key]
                }
            }
            headers["Authorization"] = `Bearer ${targetAuthorization}`
        }

        return headers
    }

    /**
     * Canonicalize headers for deterministic hashing:
     * - Lowercase keys
     * - Omit volatile headers (date, set-cookie)
     * - Join array values with ", "
     * - Trim whitespace
     * - Sort by key
     */
    private canonicalizeHeaders(headers: http.IncomingHttpHeaders): string {
        const volatile = new Set([
            "date",
            "set-cookie",
            "connection",
            "keep-alive",
            "transfer-encoding",
            "upgrade",
            "proxy-authenticate",
            "proxy-authorization",
            "te",
            "trailer",
            "via",
            "warning",
            "server",
            // Optional: content-length can vary across intermediaries
            "content-length",
        ]) // omit volatile/hop-by-hop headers
        const entries: Array<{ key: string; value: string }> = []
        for (const [rawKey, rawVal] of Object.entries(headers)) {
            const key = rawKey.toLowerCase()
            if (volatile.has(key)) continue
            if (rawVal == null) continue
            let value: string
            if (Array.isArray(rawVal)) {
                value = rawVal.join(", ")
            } else {
                value = String(rawVal)
            }
            entries.push({ key, value: value.trim() })
        }
        entries.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
        return entries.map(e => `${e.key}:${e.value}`).join("\n")
    }
}
