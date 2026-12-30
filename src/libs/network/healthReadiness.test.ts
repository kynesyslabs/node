/**
 * /health answers 200 only when the node can serve: booted, synced and not
 * dormant. /health/live keeps the old meaning (200 unless the node is
 * failing) for the container healthcheck, which must not mark a node that
 * is still catching up as unhealthy.
 */

import { beforeEach, describe, expect, it, jest } from "bun:test"
import { mockCore } from "src/utilities/testSupport/coreMocks"
import { setAuthContext } from "./authContext"

const sharedState: Record<string, any> = {}
const LAST_UNCAUGHT = {
    at: 1_700_000_000_000,
    source: "uncaught_exception",
    message: "secret internal stack detail: /srv/node/src/index.ts:42",
}

function resetState() {
    Object.assign(sharedState, {
        version: "test",
        version_name: "test",
        commitHash: "<main>0123abcd",
        syncStatus: true,
        inSyncLoop: false,
        dormantMode: false,
        isInitialized: true,
        mainLoopSleepTime: 1000,
        mainLoopHeartbeatAt: Date.now(),
        mainLoopExited: false,
        mainLoopExitReason: null,
        mainLoopIterations: 1,
        uncaughtExceptionTotal: 2,
        unhandledRejectionTotal: 1,
        lastUncaughtException: LAST_UNCAUGHT,
        subsystems: buildInitialSubsystemRegistry(),
        bootTracker: new BootTracker(),
        getUptimeSeconds: () => 1,
        serverPort: 0,
        genesisSudoPubkey: "0xsudo",
    })
}

mockCore(sharedState, { asInstance: true })
const mempoolCount = jest.fn(async () => 0)
jest.mock("src/libs/blockchain/mempool", () => ({
    __esModule: true,
    default: { count: mempoolCount },
}))

const { BootTracker, buildInitialSubsystemRegistry } = await import(
    "src/utilities/subsystemRegistry"
)
resetState()

jest.mock("./middleware/rateLimiter", () => ({
    RateLimiter: {
        getInstance: () => ({
            createMiddleware: () => async (_req: any, next: any) => next(),
            getClientIP: () => "127.0.0.1",
            getStats: () => ({}),
            getCurrentLimits: () => null,
        }),
    },
}))

const routes = new Map<string, (req: any) => Promise<Response> | Response>()
const capturedServers: any[] = []
const realBunServer = await import("./bunServer")
jest.mock("./bunServer", () => ({
    ...realBunServer,
    BunServer: class {
        server = null
        constructor() {
            capturedServers.push(this)
        }
        use() {
            return this
        }
        get(path: string, handler: any) {
            routes.set("GET " + path, handler)
            return this
        }
        post(path: string, handler: any) {
            routes.set("POST " + path, handler)
            return this
        }
        start() {
            return null
        }
    },
}))

const { serverRpcBun } = await import("./server_rpc")
await serverRpcBun()

async function probe(
    path: string,
    headers?: Record<string, string>,
    sudo = false,
) {
    const handler = routes.get("GET " + path)
    if (!handler) throw new Error(`no route ${path}`)
    const req = new Request("http://node" + path, { headers })
    if (sudo) {
        setAuthContext(req, {
            verified: true,
            identity: "ed25519:0xsudo",
            publicKey: "0xsudo",
            algorithm: "ed25519",
        })
    }
    const res = await handler(req)
    return { code: res.status, body: (await res.json()) as any }
}

function fromSocket(address: string | undefined) {
    for (const server of capturedServers) {
        server.server = address
            ? { requestIP: () => ({ address }) }
            : null
    }
}

beforeEach(() => {
    resetState()
    fromSocket(undefined)
})

describe("/health readiness", () => {
    it("is 200 for a booted, synced node", async () => {
        const { code, body } = await probe("/health")
        expect(code).toBe(200)
        expect(body.ready).toBe(true)
    })

    it("names the exact build, and null when the image does not know it", async () => {
        expect((await probe("/health")).body.commit).toBe("<main>0123abcd")
        sharedState.commitHash = null
        expect((await probe("/health")).body.commit).toBeNull()
    })

    it("is 503 while the node is dormant", async () => {
        sharedState.dormantMode = true
        const { code, body } = await probe("/health")
        expect(code).toBe(503)
        expect(body.status).toBe("dormant")
        expect(body.ready).toBe(false)
    })

    it("is 503 while the node is not synced", async () => {
        sharedState.syncStatus = false
        const { code, body } = await probe("/health")
        expect(code).toBe(503)
        expect(body.not_ready).toContain("not_synced")
    })

    it("is 503 until boot has reached the main loop", async () => {
        sharedState.isInitialized = false
        const { code, body } = await probe("/health")
        expect(code).toBe(503)
        expect(body.not_ready).toContain("booting")
    })

    it("does not flap while a synced node runs a sync pass", async () => {
        sharedState.inSyncLoop = true
        expect((await probe("/health")).code).toBe(200)
    })
})

describe("/health error details", () => {
    it("hides last_uncaught from a remote caller while keeping the rest of the body and status", async () => {
        fromSocket("198.51.100.7")
        const { code, body } = await probe("/health")
        expect(code).toBe(200)
        expect("last_uncaught" in body.errors).toBe(true)
        expect(body.errors.last_uncaught).toBeNull()
        expect(body.errors.uncaught_total).toBe(2)
        expect(body.errors.unhandled_rejection_total).toBe(1)
        expect(typeof body.mempool_size).toBe("number")
        expect(body.ready).toBe(true)
        expect(body.status).toBe("ok")
    })

    it("hides last_uncaught from a remote caller on /health/live and on a 503 /health", async () => {
        fromSocket("198.51.100.7")
        const live = await probe("/health/live")
        expect(live.code).toBe(200)
        expect(live.body.errors.last_uncaught).toBeNull()

        sharedState.syncStatus = false
        const notReady = await probe("/health")
        expect(notReady.code).toBe(503)
        expect(notReady.body.errors.last_uncaught).toBeNull()
        expect(notReady.body.ready).toBe(false)
    })

    it("hides last_uncaught from a loopback caller behind a reverse proxy", async () => {
        fromSocket("127.0.0.1")
        const { code, body } = await probe("/health", {
            "x-forwarded-for": "198.51.100.7",
        })
        expect(code).toBe(200)
        expect(body.errors.last_uncaught).toBeNull()
    })

    it("shows last_uncaught to a plain loopback caller and to the sudo key", async () => {
        fromSocket("127.0.0.1")
        expect((await probe("/health")).body.errors.last_uncaught).toEqual(
            LAST_UNCAUGHT,
        )

        fromSocket("198.51.100.7")
        const sudoRes = await probe("/health", undefined, true)
        expect(sudoRes.body.errors.last_uncaught).toEqual(LAST_UNCAUGHT)
    })
})

describe("/health subsystem and main loop error text", () => {
    function failSubsystemAndMainLoop() {
        const name = Object.keys(sharedState.subsystems)[0]
        sharedState.subsystems[name] = {
            ...sharedState.subsystems[name],
            status: "failed",
            lastError: { at: 5, message: "connect ECONNREFUSED 10.0.0.9:5432", source: "db" },
        }
        sharedState.mainLoopExited = true
        sharedState.mainLoopExitReason = "relation \"blocks\" does not exist at /srv/node/src/x.ts"
        return name
    }

    it("hides each subsystem's lastError message and the main loop's exit reason from a remote caller, keeping status and shape", async () => {
        const name = failSubsystemAndMainLoop()
        fromSocket("198.51.100.7")
        for (const path of ["/health", "/health/live"]) {
            const { code, body } = await probe(path)
            expect(code).toBe(503)
            expect(body.subsystems[name].status).toBe("failed")
            expect(body.subsystems[name].lastError).toEqual({ at: 5, message: null, source: "db" })
            expect(body.main_loop.exited).toBe(true)
            expect("exit_reason" in body.main_loop).toBe(true)
            expect(body.main_loop.exit_reason).toBeNull()
            expect(JSON.stringify(body)).not.toContain("ECONNREFUSED")
            expect(JSON.stringify(body)).not.toContain("/srv/node")
        }
    })

    it("hides each subsystem's lastError message on /health/subsystems from a remote caller", async () => {
        const name = failSubsystemAndMainLoop()
        fromSocket("198.51.100.7")
        const { body } = await probe("/health/subsystems")
        expect(body.subsystems[name].status).toBe("failed")
        expect(body.subsystems[name].lastError).toEqual({ at: 5, message: null, source: "db" })
        fromSocket("127.0.0.1")
        expect((await probe("/health/subsystems")).body.subsystems[name].lastError.message).toContain("ECONNREFUSED")
    })

    it("shows them to a plain loopback caller and to the sudo key, after a remote caller was refused them", async () => {
        const name = failSubsystemAndMainLoop()
        fromSocket("198.51.100.7")
        for (const path of ["/health", "/health/live", "/health/subsystems"]) await probe(path)
        expect(sharedState.subsystems[name].lastError.message).toContain("ECONNREFUSED")
        expect(sharedState.mainLoopExitReason).toContain("/srv/node")
        fromSocket("127.0.0.1")
        const local = (await probe("/health")).body
        expect(local.subsystems[name].lastError.message).toContain("ECONNREFUSED")
        expect(local.main_loop.exit_reason).toContain("/srv/node")
        fromSocket("198.51.100.7")
        const sudo = (await probe("/health/live", undefined, true)).body
        expect(sudo.subsystems[name].lastError.message).toContain("ECONNREFUSED")
        expect(sudo.main_loop.exit_reason).toContain("/srv/node")
    })
})

describe("/health under a stream of probes", () => {
    it("counts the mempool at most once a second, however many probes arrive", async () => {
        await new Promise(resolve => setTimeout(resolve, 1_050))
        mempoolCount.mockClear()
        await Promise.all(Array.from({ length: 50 }, () => probe("/health")))
        for (let i = 0; i < 50; i++) await probe("/health/live")
        expect(mempoolCount).toHaveBeenCalledTimes(1)
    })
})

describe("/public_logs and /diagnostics", () => {
    it("are refused to a caller that is neither loopback nor the operator key", async () => {
        for (const path of ["/public_logs", "/diagnostics"]) {
            const { code, body } = await probe(path)
            expect(code).toBe(401)
            expect(body.error).toBe("Unauthorized")
        }
    })
})

describe("/health/live", () => {
    it("stays 200 for a node that is up but not ready", async () => {
        sharedState.syncStatus = false
        sharedState.isInitialized = false
        const { code, body } = await probe("/health/live")
        expect(code).toBe(200)
        expect(body.ready).toBe(false)
    })

    it("stays 200 while dormant", async () => {
        sharedState.dormantMode = true
        expect((await probe("/health/live")).code).toBe(200)
    })

    it("is 503 when the node is failing", async () => {
        sharedState.mainLoopExited = true
        expect((await probe("/health/live")).code).toBe(503)
    })
})
