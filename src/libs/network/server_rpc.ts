/*  NOTE Importing this file automatically spawns a new server that listens for RPC requests */

import log from "src/utilities/logger"
import Hashing from "src/libs/crypto/hashing"
import { withAdmissionCaller } from "./admissionCaller"
import sharedState, { getSharedState } from "src/utilities/sharedState"
import { PeerManager } from "../peer"
import Chain from "../blockchain/chain"
import { asGenesisBlockContent } from "../blockchain/genesis/genesisBlockContent"
import Mempool from "../blockchain/mempool"
import GCR from "../blockchain/gcr/gcr"
import { BunServer, cors, json, jsonResponse } from "./bunServer"
import { RateLimiter } from "./middleware/rateLimiter"
import { bodyLimit } from "./middleware/bodyLimit"
import { isDahrRelayed, RELAYED_REQUEST_REFUSED } from "./relayMarker"
import { isOperatorRequest } from "./operatorAuth"
import { isMergePeerEligible } from "../consensus/mergePeerEligibility"
import { Config } from "src/config"
import { getAuthContext } from "./authContext"
import {
    gateEnabled,
    getGatewayContext,
    isDirectLoopback,
    verifyGatewayRequest,
} from "./gateway/gatewayAuth"
import { GATEWAY_REQUIRED, isStakingPageRoute, isUngatedGet, isUngatedRpc } from "./gateway/gatewayPolicy"
import {
    audienceKey,
    BODY_BOUND_GCR_ROUTINES,
    BODY_BOUND_METHODS,
    BODY_BOUND_NODE_CALLS,
    LARGE_BODY_METHOD,
    RPC_METHOD_HEADER,
    SUDO_METHODS,
} from "./peerHttpAuth"
import { reserveMergeBytes } from "./mergeBudget"
import { readRpcBody } from "./rpcBody"
import { admitSudoCall } from "./sudoReplayFloor"
import { handleError } from "src/errors"

import { isRPCRequest, processPayload, emptyResponse } from "./rpcDispatch"
import { handleIdentityTxRateLimit } from "./rpcRateLimit"
import { registerZkRoutes } from "./zkMerkle"
import {
    ConcurrencyGate,
    GateRejectedError,
    GateTimeoutError,
} from "./utils/concurrencyGate"
import {
    IDENTITIES_MAX_CONCURRENT,
    IDENTITIES_MAX_QUEUE,
    IDENTITIES_ACQUIRE_TIMEOUT_MS,
} from "src/utilities/constants"
import { nftGatingScheduled } from "@/forks/nftValidatorGatingGate"
import { isAclStorageRead, provesReader } from "@/features/storageprogram/readerAuth"

/** How long /health reuses one mempool count. */
const HEALTH_MEMPOOL_COUNT_TTL_MS = 1_000

// Bodies past this size hold their length against the in-flight bounds below
// until answered: SDK requests are far smaller.
const TRACKED_BODY_MIN_BYTES = 64 * 1024
// Public-limit bodies one address, and all addresses together, may have in flight.
const PUBLIC_BODIES_PER_CALLER = 2
const PUBLIC_BODIES_IN_FLIGHT = 16
// Merge-sized bodies in flight from all validators together; one per validator.
const LARGE_BODIES_IN_FLIGHT = 4

// Re-export for backward compatibility

export { emptyResponse }

/**
 *  HTTP server using Bun
 */
export async function serverRpcBun() {
    const port = getSharedState.serverPort
    const { rpcBind, rpcMaxBodyBytes, rpcPeerMaxBodyBytes } =
        Config.getInstance().server
    // Bun enforces the larger ceiling before a handler runs; the body-limit
    // middleware below holds ordinary callers to the smaller one.
    const server = new BunServer(port, rpcBind, {
        maxRequestBodySize: Math.max(rpcMaxBodyBytes, rpcPeerMaxBodyBytes),
    })

    // Initialize rate limiter
    const rateLimiter = RateLimiter.getInstance()
    const reservedMergeBytes = new WeakMap<Request, number>()

    // Global concurrency gate for the expensive /identities full-table read.
    // Per-IP rate limiting (above) stops a single source flooding; this gate
    // caps TOTAL in-flight /identities work across ALL callers so a
    // distributed (many-IP) burst still can't pile unbounded DB load. Overflow
    // callers queue briefly, then get a fast 503 rather than waiting forever.
    const identitiesGate = new ConcurrencyGate({
        maxConcurrent: IDENTITIES_MAX_CONCURRENT,
        maxQueue: IDENTITIES_MAX_QUEUE,
        acquireTimeoutMs: IDENTITIES_ACQUIRE_TIMEOUT_MS,
    })

    // Apply middlewares
    // server.use(async (req, next) => {
    //     const url = new URL(req.url)
    //     let bodyLog = ""
    //     if (req.method === "POST") {
    //         try {
    //             const cloned = req.clone()
    //             const body = await cloned.text()
    //             bodyLog = body.length > 1024
    //                 ? body.slice(0, 768) + "...(truncated)..." + body.slice(-256)
    //                 : body
    //         } catch {
    //             bodyLog = "(unreadable body)"
    //         }
    //     }
    //     const requestStart = performance.now()
    //     const response = await next()
    //     const durationMs = (performance.now() - requestStart).toFixed(2)
    //     const message = bodyLog
    //         ? `[HTTP] ${req.method} ${url.pathname} -> ${response.status} (${durationMs}ms) body: ${bodyLog}`
    //         : `[HTTP] ${req.method} ${url.pathname} -> ${response.status} (${durationMs}ms)`
    //     log.only(message, false)
    //     return response
    // })
    // A request the DAHR relay sent on a caller's behalf, refused before
    // anything is read: it may come from a validator's address.
    server.use(async (req, next) => {
        if (isDahrRelayed(req.headers)) {
            return jsonResponse({ result: 403, response: RELAYED_REQUEST_REFUSED }, 403)
        }
        return await next()
    })
    server.use(cors())
    // A gateway's signature is checked before the rate limiter, which then
    // counts the request against the client the gateway signed for.
    server.use(async (req, next) => {
        const url = new URL(req.url)
        const verdict = verifyGatewayRequest(req, url)
        if (verdict && "error" in verdict) {
            return jsonResponse({ result: 401, response: verdict.error }, 401)
        }
        // The main RPC route is gated per method once its body is parsed;
        // every other route is gated here.
        const rpcRoute = req.method === "POST" && url.pathname === "/"
        if (
            !rpcRoute &&
            !verdict &&
            gateEnabled() &&
            !isUngatedGet(url.pathname) &&
            !isStakingPageRoute(req.method, url.pathname) &&
            !isDirectLoopback(req, server.server?.requestIP(req)?.address)
        ) {
            return jsonResponse({ result: 403, response: GATEWAY_REQUIRED }, 403)
        }
        return await next()
    })
    server.use(rateLimiter.createMiddleware())
    server.use(
        bodyLimit({
            maxBytes: rpcMaxBodyBytes,
            peerMaxBytes: rpcPeerMaxBodyBytes,
            // Only the mempool merge may send more than the public limit, and
            // only signed for this node by a merge-eligible validator. The
            // method comes from a header, as the body is not read yet; the
            // route holds the signed body to it before parsing.
            largeBodyCaller: async req => {
                // Only the main route holds the signed bytes to the header.
                if (
                    new URL(req.url).pathname !== "/" ||
                    req.headers.get(RPC_METHOD_HEADER) !== LARGE_BODY_METHOD
                ) {
                    return null
                }
                const auth = getAuthContext(req)
                if (
                    !auth.verified ||
                    !auth.publicKey ||
                    !auth.audienceBound ||
                    !auth.bodyHash
                ) {
                    return null
                }
                const key = auth.publicKey.includes(":")
                    ? auth.publicKey.split(":")[1]
                    : auth.publicKey
                return (await isMergePeerEligible(key)) ? audienceKey(key) : null
            },
            admitLargeBody: (caller, length, req) => {
                if (reserveMergeBytes(caller, length)) {
                    return false
                }
                reservedMergeBytes.set(req, length)
                return true
            },
            callerKey: req => rateLimiter.getClientIP(req, server.server),
            trackedMinBytes: TRACKED_BODY_MIN_BYTES,
            inFlight: {
                perCaller: rpcMaxBodyBytes * PUBLIC_BODIES_PER_CALLER,
                total: rpcMaxBodyBytes * PUBLIC_BODIES_IN_FLIGHT,
            },
            largeInFlight: {
                perCaller: rpcPeerMaxBodyBytes,
                total: rpcPeerMaxBodyBytes * LARGE_BODIES_IN_FLIGHT,
            },
        }),
    )
    // The main route holds the body to the gateway's hash in readRpcBody;
    // other POST routes are held to it here, after the size limit.
    server.use(async (req, next) => {
        const gateway = getGatewayContext(req)
        if (gateway && req.method === "POST" && new URL(req.url).pathname !== "/") {
            const raw = new Uint8Array(await req.clone().arrayBuffer())
            if (Hashing.sha256Bytes(raw) !== gateway.bodyHash) {
                return jsonResponse(
                    { result: 401, response: "Request body does not match the gateway's signed body hash" },
                    401,
                )
            }
        }
        return await next()
    })
    server.use(json())

    // ── GET endpoints ─────────────────────────────────────────
    server.get("/", req => {
        const clientIP = rateLimiter.getClientIP(req, server.server)
        return new Response(
            JSON.stringify({
                message: "Hello, World!",
                yourIP: clientIP,
            }),
        )
    })

    server.get("/info", async () => {
        const info = await sharedState.getInstance().getInfo()
        return jsonResponse({
            version: getSharedState.version,
            version_name: getSharedState.version_name,
            commitMessage: getSharedState.commitMessage,
            commitHash: getSharedState.commitHash,
            ...info,
        })
    })

    // The probe routes skip the rate limiter, so the one database read
    // behind them runs at most once a second, shared by every probe.
    let mempoolCount: { at: number; size: Promise<number | null> } | null = null
    const recentMempoolSize = (): Promise<number | null> => {
        const now = Date.now()
        if (mempoolCount && now - mempoolCount.at < HEALTH_MEMPOOL_COUNT_TTL_MS) {
            return mempoolCount.size
        }
        const size = Mempool.count().then(
            count => count,
            err => {
                log.error("[/health] Mempool.count() failed: " + (err instanceof Error ? err.message : String(err)))
                return null
            },
        )
        mempoolCount = { at: now, size }
        return size
    }

    // Shared body for /health (readiness) and /health/live (liveness); only
    // the HTTP status differs. Error text (last_uncaught, each subsystem's
    // lastError.message, main_loop.exit_reason) is included only for
    // operators: it can carry paths, peer addresses or the input that failed.
    // Other callers get the same keys with null in its place.
    const healthReport = async (operator: boolean) => {
        // PR #797 contract — preserve every field so SDK probes do not
        // break. New blocks are additive (Epic 13 T7):
        //   - `status`: ok | degraded | dormant | failing
        //   - `dormant`: true when peer list was empty at boot
        //   - `boot`: counts of step states + name of running step (if any)
        //   - `subsystems`: per-subsystem registry snapshot
        //   - `ports`: requested vs actual for drift visibility
        //   - `errors`: counters from the uncaughtException hooks
        const { KNOWN_SUBSYSTEMS } = await import("@/utilities/subsystemRegistry")

        const accepting =
            getSharedState.syncStatus && !getSharedState.inSyncLoop

        const mempoolSize = await recentMempoolSize()

        const subsystems = await subsystemsFor(operator)
        const bootSummary = getSharedState.bootTracker.summary()

        // mainLoop heartbeat staleness — if it's been over 3× the
        // configured sleep time since the last tick (or never), treat as
        // dead. dormantMode is handled separately below.
        const sleepMs = getSharedState.mainLoopSleepTime || 1000
        const heartbeatThresholdMs = Math.max(sleepMs * 3, 30_000)
        const hbAt = getSharedState.mainLoopHeartbeatAt
        const heartbeatAgeMs = hbAt ? Date.now() - hbAt : null
        const mainLoopDead =
            getSharedState.mainLoopExited ||
            (hbAt !== null && heartbeatAgeMs! > heartbeatThresholdMs)
        if (mainLoopDead && subsystems.main_loop) {
            subsystems.main_loop.status = "failed"
        }

        // Status precedence: failing > dormant > degraded > ok
        let status: "ok" | "degraded" | "dormant" | "failing"
        const dbDown = mempoolSize === null
        if (
            dbDown ||
            subsystems.chain?.status === "failed" ||
            (mainLoopDead && !getSharedState.dormantMode)
        ) {
            status = "failing"
        } else if (getSharedState.dormantMode) {
            status = "dormant"
        } else {
            const anyOptionalFailed = Object.values(subsystems).some(
                s => s.status === "failed",
            )
            status = anyOptionalFailed ? "degraded" : "ok"
        }

        const portInfo: Record<
            string,
            { requested: number | null; actual: number | null; drifted: boolean }
        > = {}
        for (const name of KNOWN_SUBSYSTEMS) {
            const s = subsystems[name]
            if (!s) continue
            const requested = s.requestedPort ?? null
            const actual = s.port ?? null
            if (requested === null && actual === null) continue
            portInfo[name] = {
                requested,
                actual,
                drifted:
                    requested !== null &&
                    actual !== null &&
                    requested !== actual,
            }
        }

        // syncStatus alone, not `accepting`: a synced node runs short sync
        // passes, and readiness must not flap with each one.
        const notReady: string[] = []
        if (status === "failing") notReady.push("failing")
        if (getSharedState.dormantMode) notReady.push("dormant")
        if (!getSharedState.isInitialized) notReady.push("booting")
        if (!getSharedState.syncStatus) notReady.push("not_synced")

        const body = {
            version: getSharedState.version,
            version_name: getSharedState.version_name,
            // /version is refused behind the gateway gate, so probes read the build here.
            commit: getSharedState.commitHash,
            accepting,
            mempool_size: mempoolSize,
            uptime_s: getSharedState.getUptimeSeconds(),
            status,
            ready: notReady.length === 0,
            not_ready: notReady,
            dormant: getSharedState.dormantMode,
            boot: {
                complete: bootSummary.complete,
                steps_total: bootSummary.total,
                steps_ready: bootSummary.ready,
                steps_failed: bootSummary.failed,
                steps_skipped: bootSummary.skipped,
                current: bootSummary.current,
            },
            subsystems,
            ports: portInfo,
            main_loop: {
                heartbeat_age_s:
                    heartbeatAgeMs === null
                        ? null
                        : Math.round(heartbeatAgeMs / 1000),
                iterations_total: getSharedState.mainLoopIterations,
                exited: getSharedState.mainLoopExited,
                exit_reason: operator ? getSharedState.mainLoopExitReason : null,
            },
            errors: {
                uncaught_total: getSharedState.uncaughtExceptionTotal,
                unhandled_rejection_total:
                    getSharedState.unhandledRejectionTotal,
                last_uncaught: operator
                    ? getSharedState.lastUncaughtException
                    : null,
            },
        }

        const extraHeaders: Record<string, string> = {}
        if (status === "dormant") {
            extraHeaders["X-Demos-Dormant"] = "true"
        }
        return { body, status, ready: notReady.length === 0, extraHeaders }
    }

    // The subsystem registry as /health and /health/subsystems serve it:
    // each lastError's message only for an operator. A snapshot is a copy,
    // so the registry keeps its text.
    async function subsystemsFor(operator: boolean) {
        const { snapshotSubsystems } = await import("@/utilities/subsystemRegistry")
        const subsystems = snapshotSubsystems(getSharedState.subsystems)
        if (!operator) {
            for (const info of Object.values(subsystems)) {
                if (info.lastError) {
                    info.lastError = { ...info.lastError, message: null as never }
                }
            }
        }
        return subsystems
    }

    const isOperator = (req: Request): boolean =>
        isOperatorRequest({
            auth: getAuthContext(req),
            sudoPubkey: getSharedState.genesisSudoPubkey,
            socketAddress: server.server?.requestIP(req)?.address,
            headers: req.headers,
        })

    // Readiness: 200 only for a node that can serve the chain. A dormant,
    // booting or unsynced node answers RPC from stale state, so a load
    // balancer or orchestrator must not route traffic to it.
    server.get("/health", async req => {
        const { body, ready, extraHeaders } = await healthReport(isOperator(req))
        return jsonResponse(body, ready ? 200 : 503, extraHeaders)
    })

    // Liveness: 503 only when the node is failing. The container
    // healthcheck uses this one, so a node catching up for hours is not
    // reported unhealthy.
    server.get("/health/live", async req => {
        const { body, status, extraHeaders } = await healthReport(isOperator(req))
        return jsonResponse(body, status === "failing" ? 503 : 200, extraHeaders)
    })

    // Slim sibling endpoint for ops dashboards that only need the
    // subsystem state. Same data as /health.subsystems, smaller body.
    server.get("/health/subsystems", async req =>
        jsonResponse({
            dormant: getSharedState.dormantMode,
            subsystems: await subsystemsFor(isOperator(req)),
        }),
    )

    server.get("/version", () =>
        jsonResponse({
            version: getSharedState.version,
            commit: getSharedState.commitHash,
        }),
    )

    server.get("/publickey", () => jsonResponse(getSharedState.publicKeyHex))

    server.get("/connectionstring", async () =>
        jsonResponse(await getSharedState.getConnectionString()),
    )

    server.get("/peerlist", () =>
        jsonResponse(PeerManager.getInstance().getPeers()),
    )

    // Operator-only: log tails and live host load let a caller watch the
    // effect of its own resource attack on this node.
    const operatorOnly =
        (serve: () => Response) =>
        (req: Request): Response => {
            const allowed = isOperatorRequest({
                auth: getAuthContext(req),
                sudoPubkey: getSharedState.genesisSudoPubkey,
                socketAddress: server.server?.requestIP(req)?.address,
                headers: req.headers,
            })
            return allowed ? serve() : jsonResponse({ error: "Unauthorized" }, 401)
        }

    server.get("/public_logs", operatorOnly(() => jsonResponse(log.getPublicLogs())))

    server.get("/diagnostics", operatorOnly(() => jsonResponse(log.getDiagnostics())))

    server.get("/mcp", () => {
        return jsonResponse({
            enabled: getSharedState.isMCPServerStarted,
            transport: "sse",
            status: getSharedState.isMCPServerStarted ? "running" : "stopped",
        })
    })

    server.get("/genesis", async () => {
        try {
            let genesisData =
                asGenesisBlockContent((await Chain.getGenesisBlock()).content)
                    .extra?.genesisData || null

            if (typeof genesisData === "string") {
                try {
                    genesisData = JSON.parse(genesisData)
                } catch (_e) {
                    return jsonResponse({ result: 503, response: "STATE_NOT_READY", extra: { message: "Corrupt genesis data" } }, 503)
                }
            }

            return jsonResponse(genesisData)
        } catch (e) {
            return jsonResponse({ result: 503, response: "STATE_NOT_READY", extra: { message: e instanceof Error ? e.message : String(e) } }, 503)
        }
    })

    // Full genesis block (block 0) — the entire stored Blocks record,
    // not just the embedded genesisData that /genesis returns.
    server.get("/genesisBlock", async () => {
        try {
            const genesisBlock = await Chain.getGenesisBlock()
            if (!genesisBlock) {
                return jsonResponse(
                    {
                        result: 503,
                        response: "STATE_NOT_READY",
                        extra: { message: "Genesis block not found" },
                    },
                    503,
                )
            }
            return jsonResponse(genesisBlock)
        } catch (e) {
            return jsonResponse(
                {
                    result: 503,
                    response: "STATE_NOT_READY",
                    extra: {
                        message: e instanceof Error ? e.message : String(e),
                    },
                },
                503,
            )
        }
    })

    // Paginated listing of every account's linked identities (pubkey +
    // identities blob only). Query params: ?limit=<1-1000>&cursor=<pubkey>.
    // Keyset pagination — pass the response's `nextCursor` back as `cursor`
    // to fetch the next page; a null nextCursor means the end of the table.
    //
    // Wrapped in the global concurrency gate: at most IDENTITIES_MAX_CONCURRENT
    // of these run at once. Overflow callers queue up to IDENTITIES_MAX_QUEUE
    // deep and wait at most IDENTITIES_ACQUIRE_TIMEOUT_MS for a slot, after
    // which (or if the queue is already full) they get a 503 + Retry-After
    // instead of adding to the DB load.
    server.get("/identities", async req => {
        const url = new URL(req.url)
        const limitParam = url.searchParams.get("limit")
        const cursorParam = url.searchParams.get("cursor") || undefined
        const limit = limitParam ? Number(limitParam) : undefined

        try {
            const result = await identitiesGate.run(() =>
                GCR.listIdentities(limit, cursorParam),
            )
            const httpStatus = result.result === 200 ? 200 : 500
            return jsonResponse(result.response, httpStatus)
        } catch (e) {
            if (
                e instanceof GateTimeoutError ||
                e instanceof GateRejectedError
            ) {
                const retryAfterSecs = Math.ceil(
                    IDENTITIES_ACQUIRE_TIMEOUT_MS / 1000,
                )
                return jsonResponse(
                    {
                        success: false,
                        error: "Service busy",
                        message:
                            "Too many concurrent /identities requests; retry shortly.",
                    },
                    503,
                    { "Retry-After": String(retryAfterSecs) },
                )
            }
            // Anything else is a genuine failure, not backpressure.
            log.error(
                "[/identities] unexpected error: " +
                    (e instanceof Error ? e.message : String(e)),
            )
            return jsonResponse(
                {
                    success: false,
                    error: "Failed to list identities",
                    message: e instanceof Error ? e.message : String(e),
                },
                500,
            )
        }
    })

    // Operator-only: it reveals how many clients are being throttled, which
    // is a probe for the limiter's thresholds.
    server.get("/rate-limit/stats", req => {
        const allowed = isOperatorRequest({
            auth: getAuthContext(req),
            sudoPubkey: getSharedState.genesisSudoPubkey,
            socketAddress: server.server?.requestIP(req)?.address,
            headers: req.headers,
        })
        if (!allowed) {
            return jsonResponse({ error: "Unauthorized" }, 401)
        }
        return jsonResponse(rateLimiter.getStats())
    })

    // ── ZK routes ─────────────────────────────────────────────
    registerZkRoutes(server)

    // ── Main RPC endpoint ─────────────────────────────────────
    server.post("/", async req => {
        try {
            const clientIP = rateLimiter.getClientIP(req, server.server)
            const authCtx = getAuthContext(req)

            const body = await readRpcBody(
                req,
                authCtx,
                rpcMaxBodyBytes,
                reservedMergeBytes.get(req),
                rateLimiter.isTrustedInternalRequest(req, clientIP),
                getGatewayContext(req)?.bodyHash,
            )
            if ("error" in body) {
                return jsonResponse({ error: body.error }, body.status)
            }
            const payload: any = body.payload

            const rateLimitResponse = handleIdentityTxRateLimit(
                req,
                clientIP,
                payload,
                rateLimiter,
                body.rawBytes,
            )

            if (rateLimitResponse) {
                return rateLimitResponse
            }

            if (!isRPCRequest(payload)) {
                return jsonResponse(
                    { error: "Invalid request format. Not an RPCRequest" },
                    400,
                )
            }

            if (
                gateEnabled() &&
                !getGatewayContext(req) &&
                !isUngatedRpc(payload) &&
                !isDirectLoopback(req, server.server?.requestIP(req)?.address)
            ) {
                return jsonResponse(
                    { result: 403, response: GATEWAY_REQUIRED, require_reply: false, extra: null },
                    403,
                )
            }

            if (BODY_BOUND_METHODS.has(payload.method) && !authCtx.bodyHash) {
                return jsonResponse(
                    {
                        result: 401,
                        response: `${payload.method} requires a body-bound signature`,
                        require_reply: false,
                        extra: null,
                    },
                    401,
                )
            }

            const nodeCallMessage =
                payload.method === "nodeCall" ? (payload.params?.[0] as any)?.message : undefined
            // The dispatcher would read any other value as a method name too,
            // one this check could not see
            if (nodeCallMessage !== undefined && typeof nodeCallMessage !== "string") {
                return jsonResponse(
                    {
                        result: 400,
                        response: "nodeCall message must be a string",
                        require_reply: false,
                        extra: null,
                    },
                    400,
                )
            }
            if (
                typeof nodeCallMessage === "string" &&
                BODY_BOUND_NODE_CALLS.has(nodeCallMessage) &&
                !(authCtx.bodyHash && authCtx.audienceBound)
            ) {
                return jsonResponse(
                    {
                        result: 401,
                        response: `${nodeCallMessage} requires a body-bound signature naming this node as the audience`,
                        require_reply: false,
                        extra: null,
                    },
                    401,
                )
            }

            const gcrMethod =
                payload.method === "gcr_routine" ? (payload.params?.[0] as any)?.method : undefined
            if (gcrMethod !== undefined && typeof gcrMethod !== "string") {
                return jsonResponse(
                    {
                        result: 400,
                        response: "gcr_routine method must be a string",
                        require_reply: false,
                        extra: null,
                    },
                    400,
                )
            }
            if (
                typeof gcrMethod === "string" &&
                BODY_BOUND_GCR_ROUTINES.has(gcrMethod) &&
                !(authCtx.verified && authCtx.bodyHash && authCtx.audienceBound)
            ) {
                return jsonResponse(
                    {
                        result: 401,
                        response: `${gcrMethod} requires a body-bound signature naming this node as the audience`,
                        require_reply: false,
                        extra: null,
                    },
                    401,
                )
            }

            // Peer and sudo methods alike: a request signed for one node is
            // not a request to this one.
            if (BODY_BOUND_METHODS.has(payload.method) && !authCtx.audienceBound) {
                return jsonResponse(
                    {
                        result: 401,
                        response: `${payload.method} must be signed for this node: name its public key as the audience`,
                        require_reply: false,
                        extra: null,
                    },
                    401,
                )
            }

            const sender = authCtx.publicKey || ""
            // Only a call from the sudo key may raise the floor; any other
            // sender is refused by processPayload without touching it.
            if (SUDO_METHODS.has(payload.method) && sender === getSharedState.genesisSudoPubkey) {
                const refusal = admitSudoCall(getSharedState.identityFile, authCtx.timestamp)
                if (refusal) {
                    return jsonResponse(
                        { result: 401, response: refusal, require_reply: false, extra: null },
                        401,
                    )
                }
            }
            const boundAuth = Boolean(authCtx.verified && authCtx.bodyHash && authCtx.audienceBound)
            const local = isOperatorRequest({ auth: { ...authCtx, verified: boundAuth }, sudoPubkey: getSharedState.genesisSudoPubkey, socketAddress: server.server?.requestIP(req)?.address, headers: req.headers }) ||
                Boolean(boundAuth && authCtx.publicKey && authCtx.publicKey === getSharedState.publicKeyHex)
            // A storage read under the replayable timestamp form is anonymous
            const dispatchSender =
                isAclStorageRead(payload) && !provesReader(authCtx) ? "" : sender
            const mergeBytes = {
                rawBytes: body.rawBytes,
                reservedBytes: body.reservedBytes,
            }
            const response = await withAdmissionCaller({ kind: "client", id: clientIP }, () =>
                processPayload(payload, dispatchSender, clientIP, local, mergeBytes),
            )

            // Surface current rate-limit window so SDK clients can
            // self-throttle (best-effort: skip when no IP data yet).
            const limits = rateLimiter.getCurrentLimits(clientIP)
            const extraHeaders = limits
                ? {
                      "X-RateLimit-Limit": String(limits.limit),
                      "X-RateLimit-Remaining": String(limits.remaining),
                      "X-RateLimit-Reset": String(limits.resetEpochSeconds),
                  }
                : undefined
            return jsonResponse(response, 200, extraHeaders)
        } catch (e) {
            handleError(e, "NETWORK", { source: "serverRpcBun" })
            return jsonResponse({ error: "Invalid request format" }, 400)
        }
    })

    // ── Feature routes (lazy loaded) ──────────────────────────
    if (Config.getInstance().tlsnotary.enabled) {
        try {
            const { registerTLSNotaryRoutes } =
                await import("@/features/tlsnotary/routes")
            registerTLSNotaryRoutes(server)
        } catch (error) {
            log.warning("[RPC] Failed to register TLSNotary routes: " + error)
        }
    }

    try {
        const { registerStorageProgramRoutes } =
            await import("@/features/storageprogram/routes")
        registerStorageProgramRoutes(server)
    } catch (error) {
        log.warning("[RPC] Failed to register StorageProgram routes: " + error)
    }

    // Staking page and its proof relay; the routes answer only while this
    // node has no seat. A network that never schedules NFT gating has no use
    // for them, and they relay to Solana on the node's endpoints.
    if (nftGatingScheduled()) {
        try {
            const { registerStakingValidationRoutes } =
                await import("@/features/staking/validationPage")
            registerStakingValidationRoutes(server)
        } catch (error) {
            log.warning("[RPC] Failed to register staking page routes: " + error)
        }
    }

    log.info(`[RPC Call] Server is running on ${rpcBind}:${port}`, true)
    server.start()
    return server
}
