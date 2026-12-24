import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

// Lifecycle of the real GossipManager against a fake sidecar process
// (__fixtures__/fakeSidecar.mjs); only the node-side collaborators are
// stubbed.

const gossipCfg = {
    enabled: true,
    port: 9095,
    heightsIntervalMs: 100,
    keyFile: ".unused_gossip_key",
    ipcConnectTimeoutMs: 300,
}

const logLines: string[] = []
const logFn = (level: string) => (msg: unknown) => {
    logLines.push(`${level} ${String(msg)}`)
}
const logger = {
    default: {
        info: logFn("info"),
        warning: logFn("warning"),
        warn: logFn("warning"),
        error: logFn("error"),
        debug: () => undefined,
        custom: () => undefined,
        only: () => undefined,
    },
}
mock.module("src/utilities/logger", () => logger)
mock.module("@/utilities/logger", () => logger)

const sharedState = {
    subsystems: {} as Record<string, { status: string; extra?: unknown }>,
    publicKeyHex: "00",
    lastBlockNumber: 0,
    exposedUrl: "",
    identity: null,
}
mock.module("@/utilities/sharedState", () => ({ getSharedState: sharedState }))
mock.module("src/utilities/sharedState", () => ({ getSharedState: sharedState }))

mock.module("src/config", () => ({
    Config: { getInstance: () => ({ gossip: gossipCfg }) },
    isLoopbackHost: () => false,
    parseNodeUrl: () => null,
}))
let probePeers: { identity: string; connection: { string: string } }[] = []
let sayHello: () => Promise<string> = async () => "unreachable"
mock.module("src/libs/peer", () => ({
    Peer: class {},
    PeerManager: {
        getInstance: () => ({ getAll: () => probePeers, getPeers: () => [] }),
        sayHelloToPeer: async () => sayHello(),
    },
}))
mock.module("src/libs/peer/identityLiveness", () => ({ reportTwin: () => undefined, twinSeenWithin: () => false }))
// A slow stake lookup widens the window between "ready" and the end of a launch.
let stakeLookupMs = 0
mock.module("src/libs/consensus/stakedSet", () => ({
    isSelfStaked: async () => {
        if (stakeLookupMs > 0) await Bun.sleep(stakeLookupMs)
        return false
    },
    onSelfStakeChange: () => () => undefined,
    getStakedSet: async () => new Set<string>(probePeers.map(p => p.identity)),
}))
mock.module("src/libs/network/txSubmission", () => ({
    retryUnpublishedTxs: async () => undefined,
}))
mock.module("./records", () => ({
    buildHeightsRecord: async () => ({}),
    isHeightsRecordShape: () => false,
    isCanonicalPubkey: () => true,
}))
let blockValidation: { result: string; knownHash?: string; block?: unknown } = { result: "ignore" }
let heightsValidation: { result: string } | Error = { result: "ignore" }
const confirmedHashes: string[] = []
const applyingBlocks = new Set<string>()
let txValidation: { result: string; validityData?: unknown } = { result: "reject" }
mock.module("./validators", () => ({
    validateBlockMessage: async () => blockValidation,
    applyingBlocks,
    confirmBlock: (hash: string) => { confirmedHashes.push(hash) },
    validateHeightsMessage: async () => {
        if (heightsValidation instanceof Error) throw heightsValidation
        return heightsValidation
    },
    validateTxMessage: async () => txValidation,
}))
const degradedGauge: boolean[] = []
let relaunchFailures = 0
let recoveries = 0
const recordVerdict = mock(() => undefined)
mock.module("./metrics", () => ({
    registerGossipMetrics: () => undefined,
    countHeightsRecord: () => undefined,
    countPublishSkipped: () => undefined,
    setMeshPeersGauge: () => undefined,
    setReadyGauge: () => undefined,
    countTxIngest: () => undefined,
    countSidecarRestart: () => undefined,
    countSidecarRelaunchFailure: () => {
        relaunchFailures++
    },
    countSidecarRecovered: () => {
        recoveries++
    },
    setSidecarDegradedGauge: (d: boolean) => {
        degradedGauge.push(d)
    },
    countInbound: () => undefined,
    recordVerdict,
    countSilenceProbe: () => undefined,
}))

const gossipModule = await import("./GossipManager")

class ExitCalled extends Error {
    constructor(readonly code: number | undefined) {
        super(`process.exit(${code})`)
    }
}

const FIXTURE = path.join(import.meta.dir, "__fixtures__", "fakeSidecar.mjs")
let dir: string
let modeFile: string
let spawnLog: string
let exitCalls: (number | undefined)[]
let exitSpy: ReturnType<typeof spyOn>
const managers: InstanceType<typeof gossipModule.GossipManager>[] = []

function setMode(mode: "ok" | "hang" | "crash" | "readyexit"): void {
    fs.writeFileSync(modeFile, mode)
}

function spawns(): { pid: number; mode: string; at: number }[] {
    if (!fs.existsSync(spawnLog)) return []
    return fs
        .readFileSync(spawnLog, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map(l => {
            const [pid, mode, at] = l.split(" ")
            return { pid: Number(pid), mode, at: Number(at) }
        })
}

function alive(pid: number): boolean {
    try {
        process.kill(pid, 0)
        return true
    } catch {
        return false
    }
}

async function waitFor(
    cond: () => boolean,
    timeoutMs: number,
    what: string,
): Promise<void> {
    const deadline = Date.now() + timeoutMs
    while (!cond()) {
        if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
        await Bun.sleep(20)
    }
}

function manager(
    backoff: { baseMs?: number; capMs?: number; random?: () => number } = {},
) {
    const gm = new gossipModule.GossipManager({ baseMs: 50, capMs: 200, random: () => 1, ...backoff })
    managers.push(gm)
    return gm
}

function lastSpawn() {
    const all = spawns()
    return all[all.length - 1]
}

beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "gossip-lifecycle-"))
    modeFile = path.join(dir, "mode")
    spawnLog = path.join(dir, "spawns.log")
    process.env.GOSSIP_SIDECAR_PATH = FIXTURE
    process.env.GOSSIP_IPC_PATH = path.join(dir, "gossip.sock")
    process.env.FAKE_SIDECAR_MODE_FILE = modeFile
    process.env.FAKE_SIDECAR_LOG = spawnLog
    setMode("ok")
    sharedState.subsystems = {}
    logLines.length = 0
    degradedGauge.length = 0
    relaunchFailures = 0
    recoveries = 0
    stakeLookupMs = 0
    probePeers = []
    sayHello = async () => "unreachable"
    blockValidation = { result: "ignore" }
    heightsValidation = { result: "ignore" }
    confirmedHashes.length = 0
    applyingBlocks.clear()
    exitCalls = []
    exitSpy = spyOn(process, "exit").mockImplementation(((code?: number) => {
        exitCalls.push(code)
        throw new ExitCalled(code)
    }) as never)
})

afterEach(async () => {
    for (const gm of managers.splice(0)) await gm.stop()
    for (const s of spawns()) {
        if (alive(s.pid)) process.kill(s.pid, "SIGKILL")
    }
    exitSpy.mockRestore()
    fs.rmSync(dir, { recursive: true, force: true })
})

describe("GossipManager sidecar lifecycle", () => {
    it("records the sidecar's tx depth refusals once per stats batch", async () => {
        const gm = manager() as any
        recordVerdict.mockClear()
        await gm.onIpcMessage({ type: "stats", txDepthRefusals: 3 })
        await gm.onIpcMessage({ type: "stats", txDepthRefusals: 0 })
        expect(recordVerdict).toHaveBeenCalledTimes(1)
        expect(recordVerdict).toHaveBeenCalledWith("txs", "depth_refusal", 3)
    })

    it("admits a gossiped tx as its verified publisher, whatever peer ID authored the message", async () => {
        const { admissionCaller } = await import("src/libs/network/admissionCaller")
        const gm = manager() as any
        spyOn(gm, "send").mockImplementation(() => undefined)
        const callers: unknown[] = []
        spyOn(gm, "applyTx").mockImplementation(async () => { callers.push(admissionCaller()) })
        txValidation = {
            result: "accept",
            validityData: { rpc_public_key: { data: "0x" + "AB".repeat(32) }, data: { transaction: { hash: "01" } } },
        }
        try {
            await gm.onGossipMessage("demos/txs/1", Buffer.from("{}"), "12D3KooWfirst")
            await gm.onGossipMessage("demos/txs/1", Buffer.from("{}"), "12D3KooWsecond")
        } finally {
            txValidation = { result: "reject" }
        }
        expect(callers).toEqual([
            { kind: "peer", id: "ab".repeat(32) },
            { kind: "peer", id: "ab".repeat(32) },
        ])
    })

    it("answers a message dropped at its topic's in-flight cap, so the sidecar's verdict slot is freed", async () => {
        const gm = manager() as any
        const sent: Array<Record<string, unknown>> = []
        spyOn(gm, "send").mockImplementation((m: Record<string, unknown>) => { sent.push(m) })
        spyOn(gm.inflight, "claim").mockImplementation(() => false)
        const handled = spyOn(gm, "onIpcMessage").mockImplementation(async () => undefined)
        gm.onIpcData(Buffer.from(JSON.stringify({ type: "message", topic: "demos/txs/1", id: "m1", data: "" }) + "\n"))
        expect(handled).not.toHaveBeenCalled()
        expect(sent).toEqual([{ type: "verdict", id: "m1", result: "ignore" }])
    })

    it("allows retry after applying is skipped or fails", async () => {
        const gm = manager() as any
        const send = spyOn(gm, "send").mockImplementation(() => undefined)
        const hash = "ef".repeat(32)
        blockValidation = { result: "accept", block: { number: 1, hash } }
        const apply = spyOn(gm, "applyBlock").mockImplementation(async () => false)
        await gm.onGossipMessage("demos/blocks/1", Buffer.from("{}"), "relay")
        apply.mockImplementation(async () => { throw new Error("apply failed") })
        await expect(gm.onGossipMessage("demos/blocks/1", Buffer.from("{}"), "relay")).rejects.toThrow("apply failed")
        expect(applyingBlocks.size).toBe(0)
        apply.mockImplementation(async () => true)
        await gm.onGossipMessage("demos/blocks/1", Buffer.from("{}"), "relay")
        expect(apply).toHaveBeenCalledTimes(3)
        expect(confirmedHashes).toEqual([hash])
        expect(send).toHaveBeenCalledWith({ type: "remember_block", hash })
    })

    it("answers each message the sidecar holds with its validator's verdict, before applying", async () => {
        const gm = manager() as any
        const sent: unknown[] = []
        spyOn(gm, "send").mockImplementation((m: unknown) => { sent.push(m) })
        spyOn(gm, "applyBlock").mockImplementation(async () => {
            sent.push("applied")
            return false
        })
        const deliver = (topic: string, id?: string) =>
            gm.onIpcMessage({ type: "message", topic, data: Buffer.from("{}").toString("base64"), from: "relay", id })
        blockValidation = { result: "accept", block: { number: 1, hash: "34".repeat(32) } }
        await deliver("demos/blocks/1", "b1")
        blockValidation = { result: "reject" }
        await deliver("demos/blocks/1", "b2")
        await deliver("demos/txs/1", "t1")
        await deliver("demos/heights/1", "h1")
        await deliver("demos/other/1", "o1")
        await deliver("demos/blocks/1")
        expect(sent).toEqual([
            { type: "verdict", id: "b1", result: "accept" },
            "applied",
            { type: "verdict", id: "b2", result: "reject" },
            { type: "verdict", id: "t1", result: "reject" },
            { type: "verdict", id: "h1", result: "ignore" },
            { type: "verdict", id: "o1", result: "ignore" },
        ])
    })

    it("answers ignore when validating a held message throws", async () => {
        const gm = manager() as any
        const send = spyOn(gm, "send").mockImplementation(() => undefined)
        heightsValidation = new Error("staked set unreadable")
        await expect(gm.onIpcMessage({
            type: "message", topic: "demos/heights/1", data: "", from: "relay", id: "h1",
        })).rejects.toThrow("staked set unreadable")
        expect(send).toHaveBeenCalledTimes(1)
        expect(send).toHaveBeenCalledWith({ type: "verdict", id: "h1", result: "ignore" })
    })

    it("applies one accepted copy while another copy of the same hash is in flight", async () => {
        const gm = manager() as any
        blockValidation = { result: "accept", block: { number: 1, hash: "12".repeat(32) } }
        let finishApply!: (applied: boolean) => void
        const apply = spyOn(gm, "applyBlock").mockImplementation(() => new Promise<boolean>(resolve => { finishApply = resolve }))
        const first = gm.onGossipMessage("demos/blocks/1", Buffer.from("{}"), "relay")
        await gm.onGossipMessage("demos/blocks/1", Buffer.from("{}"), "relay")
        expect(applyingBlocks.has("12".repeat(32))).toBe(true)
        expect(apply).toHaveBeenCalledTimes(1)
        finishApply(true)
        await first
        expect(applyingBlocks.size).toBe(0)
    })

    it("keeps the node up when a relaunch times out on IPC, and recovers once the sidecar comes back", async () => {
        const gm = manager()
        await gm.start()
        expect(gm.getPeerId()).toStartWith("fake-")
        expect(sharedState.subsystems.gossip?.status).toBe("ready")
        const first = lastSpawn()

        setMode("hang")
        process.kill(first.pid, "SIGKILL")

        await waitFor(() => relaunchFailures >= 2, 5_000, "two failed relaunches")
        expect(exitCalls).toEqual([])
        expect(gm.getDegradedState()).not.toBeNull()
        expect(gm.getDegradedState()?.reason).toContain("could not connect to sidecar IPC")
        expect(sharedState.subsystems.gossip?.status).toBe("failed")
        expect(gm.isReady()).toBe(false)
        expect(degradedGauge).toContain(true)
        expect(
            logLines.some(l =>
                l.includes("node keeps running without gossip, retrying in"),
            ),
        ).toBe(true)

        const hung = spawns().filter(s => s.mode === "hang")
        setMode("ok")
        await waitFor(() => gm.getDegradedState() === null, 5_000, "recovery")

        expect(exitCalls).toEqual([])
        expect(sharedState.subsystems.gossip?.status).toBe("ready")
        expect(gm.getPeerId()).toBe(`fake-${lastSpawn().pid}`)
        expect(degradedGauge[degradedGauge.length - 1]).toBe(false)
        await waitFor(() => gm.isReady(), 2_000, "ready after recovery")
        // Every half-started sidecar was cleaned up before the next try.
        for (const s of hung) expect(alive(s.pid)).toBe(false)
    })

    it("backs off between repeated failures and caps the delay", async () => {
        const gm = manager({ baseMs: 40, capMs: 160 })
        await gm.start()
        setMode("crash")
        process.kill(lastSpawn().pid, "SIGKILL")

        await waitFor(() => relaunchFailures >= 7, 8_000, "seven failed relaunches")
        expect(exitCalls).toEqual([])
        const crashes = spawns().filter(s => s.mode === "crash")
        const gaps = crashes.slice(1).map((s, i) => s.at - crashes[i].at)
        // random() = 1 makes the delays exact: 40, 80, 160, then capped at 160.
        const floors = [40, 80, 160, 160, 160, 160]
        gaps.slice(0, floors.length).forEach((gap, i) => {
            expect(gap).toBeGreaterThanOrEqual(floors[i] - 5)
        })
        // Capped, not still doubling.
        const tail = gaps.slice(3, 6)
        for (const gap of tail) expect(gap).toBeLessThan(160 + 1_000)

        const before = spawns().length
        await Bun.sleep(400)
        // No spinning: at most ~400/160 more launches in 400 ms.
        expect(spawns().length - before).toBeLessThanOrEqual(3)
    })

    it("stops cleanly while a retry is pending", async () => {
        const gm = manager({ baseMs: 10_000, capMs: 10_000 })
        await gm.start()
        setMode("crash")
        process.kill(lastSpawn().pid, "SIGKILL")
        await waitFor(() => relaunchFailures >= 1, 5_000, "first failed relaunch")
        await waitFor(
            () => (gm.getDegradedState()?.nextAttemptAt ?? 0) > Date.now(),
            2_000,
            "a scheduled retry",
        )

        const launchesBefore = spawns().length
        const t0 = Date.now()
        await gm.stop()
        expect(Date.now() - t0).toBeLessThan(2_000)
        await Bun.sleep(200)
        expect(spawns().length).toBe(launchesBefore)
        expect(exitCalls).toEqual([])
        for (const s of spawns()) expect(alive(s.pid)).toBe(false)
    })

    it("stops cleanly while a relaunch is waiting on IPC", async () => {
        const gm = manager({ baseMs: 50, capMs: 50 })
        gossipCfg.ipcConnectTimeoutMs = 10_000
        try {
            await gm.start()
            setMode("hang")
            process.kill(lastSpawn().pid, "SIGKILL")
            await waitFor(() => lastSpawn().mode === "hang", 5_000, "a hanging relaunch")

            const t0 = Date.now()
            await gm.stop()
            expect(Date.now() - t0).toBeLessThan(3_000)
            expect(exitCalls).toEqual([])
            for (const s of spawns()) expect(alive(s.pid)).toBe(false)
        } finally {
            gossipCfg.ipcConnectTimeoutMs = 300
        }
    })

    it("relaunches a sidecar that exits right after reporting ready", async () => {
        const gm = manager()
        await gm.start()
        stakeLookupMs = 300
        setMode("readyexit")
        process.kill(lastSpawn().pid, "SIGKILL")
        await waitFor(
            () => spawns().filter(s => s.mode === "readyexit").length >= 2,
            5_000,
            "a second relaunch after a ready-then-exit sidecar",
        )
        expect(exitCalls).toEqual([])

        setMode("ok")
        await waitFor(
            () => lastSpawn().mode === "ok" && gm.getDegradedState() === null,
            5_000,
            "recovery onto a healthy sidecar",
        )
        await waitFor(() => gm.isReady(), 2_000, "ready")
        expect(alive(lastSpawn().pid)).toBe(true)
        expect(gm.getPeerId()).toBe(`fake-${lastSpawn().pid}`)
        expect(sharedState.subsystems.gossip?.status).toBe("ready")
    })

    it("does not stay down when the first launch's sidecar exits right after ready", async () => {
        setMode("readyexit")
        stakeLookupMs = 300
        const gm = manager()
        await gm.start()
        expect(exitCalls).toEqual([])
        setMode("ok")
        await waitFor(
            () => lastSpawn().mode === "ok" && gm.isReady(),
            5_000,
            "a healthy sidecar after a ready-then-exit first launch",
        )
        expect(alive(lastSpawn().pid)).toBe(true)
    })

    it("fails fast at first boot when the sidecar entry is missing", async () => {
        process.env.GOSSIP_SIDECAR_PATH = path.join(dir, "missing-sidecar.mjs")
        const gm = manager()
        await expect(gm.start()).rejects.toBeInstanceOf(ExitCalled)
        expect(exitCalls).toEqual([1])
        expect(spawns()).toEqual([])
        expect(logLines.some(l => l.includes("sidecar entry not found"))).toBe(true)
    })

    it("does not exit when the first launch fails transiently; it retries in the background", async () => {
        setMode("hang")
        const gm = manager()
        await gm.start()
        expect(exitCalls).toEqual([])
        expect(gm.getDegradedState()).not.toBeNull()

        setMode("ok")
        await waitFor(() => gm.getDegradedState() === null, 5_000, "recovery")
        expect(sharedState.subsystems.gossip?.status).toBe("ready")
        expect(exitCalls).toEqual([])
    })
})

describe("silence probe", () => {
    const peer = { identity: "aa".repeat(32), connection: { string: "http://peer.example:53550" } }

    function probe(gm: unknown, now: number): Promise<void> {
        return (gm as { probeSilence(now: number): Promise<void> }).probeSilence(now)
    }

    it("does not restart when mesh traffic resumed while the peers were probed", async () => {
        const gm = manager()
        const restart = spyOn(gm as any, "restartSidecar").mockResolvedValue(undefined)
        probePeers = [peer]
        sayHello = async () => {
            ;(gm as any).lastInboundAt = Date.now()
            return "ok"
        }
        ;(gm as any).lastInboundAt = Date.now() - 60_000
        await probe(gm, Date.now())
        expect(restart).not.toHaveBeenCalled()
    })

    it("restarts when the mesh is still silent and a probed peer answers", async () => {
        const gm = manager()
        const restart = spyOn(gm as any, "restartSidecar").mockResolvedValue(undefined)
        probePeers = [peer]
        sayHello = async () => "ok"
        ;(gm as any).lastInboundAt = Date.now() - 60_000
        await probe(gm, Date.now())
        expect(restart).toHaveBeenCalledTimes(1)
        expect(String(restart.mock.calls[0][0])).toMatch(/^mesh silent for [0-9]+ms/)
    })
})

describe("sidecar teardown", () => {
    // A child that ignores SIGTERM and reports its exit only `closeAfterKillMs`
    // after SIGKILL (never, when null).
    function stubbornChild(closeAfterKillMs: number | null) {
        const { EventEmitter } = require("node:events") as typeof import("node:events")
        const child = new EventEmitter() as any
        child.pid = 4242
        child.exitCode = null
        child.signalCode = null
        child.stderr = null
        child.kill = (signal?: string) => {
            if (signal !== "SIGKILL" || closeAfterKillMs === null) return true
            setTimeout(() => {
                child.signalCode = "SIGKILL"
                child.emit("close")
            }, closeAfterKillMs)
            return true
        }
        return child
    }

    it("waits for the exit that follows SIGKILL before it resolves", async () => {
        const gm = manager()
        const child = stubbornChild(500)
        ;(gm as any).proc = child
        const confirmed = await (gm as any).teardownSidecar()
        expect(confirmed).toBe(true)
        expect(child.signalCode).toBe("SIGKILL")
    }, 10_000)

    it("reports an unconfirmed exit and holds the next relaunch until the process is gone", async () => {
        const gm = manager()
        const child = stubbornChild(null)
        ;(gm as any).proc = child
        expect(await (gm as any).teardownSidecar()).toBe(false)
        expect(logLines.some(l => l.includes("did not exit"))).toBe(true)
        // Still running: a second teardown (the start of a relaunch) refuses too.
        expect(await (gm as any).teardownSidecar()).toBe(false)
        child.signalCode = "SIGKILL"
        child.emit("close")
        expect(await (gm as any).teardownSidecar()).toBe(true)
    }, 20_000)
})

