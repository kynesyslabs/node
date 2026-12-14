// Relay through real sidecar processes: H (honest) and X (faulty) publish to
// B, which alone links them to C. The test is each sidecar's node over IPC.
// B's node answers each blocks message with the verdict named in its payload,
// so what reaches C shows what B forwarded. Needs the sidecar's dependencies
// (`bun install` in sidecar/); run with `npm test` there.
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import fs from "node:fs"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import readline from "node:readline"
import { after, before, describe, it } from "node:test"
import { fileURLToPath } from "node:url"

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../src")
const ENTRY = path.join(SRC, "index.js")
const VERSION = Number(
    fs.readFileSync(ENTRY, "utf8").match(/^const PROTOCOL_VERSION = (\d+)$/m)[1],
)
const BLOCKS = "demos/blocks/1"
// The bounds GossipManager hands over (src/libs/gossip/topics.ts)
const LIMITS = { "demos/heights/1": 1024, [BLOCKS]: 1024 * 1024 + 4096, "demos/txs/1": 256 * 1024, "demos/precommits/1": 16 * 1024 }

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

async function until(cond, what, timeoutMs = 10_000) {
    const deadline = Date.now() + timeoutMs
    while (!cond()) {
        if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
        await sleep(25)
    }
}

async function freePort() {
    const server = net.createServer()
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve))
    const { port } = server.address()
    await new Promise(resolve => server.close(resolve))
    return port
}

// The sidecar listens on a Unix socket, as the node runs it. Some sandboxes
// refuse to bind one, so there the test falls back to a loopback port.
const UNIX_IPC = await new Promise((resolve, reject) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sidecar-probe-"))
    const server = net.createServer()
    const done = (settle, value) => {
        fs.rmSync(dir, { recursive: true, force: true })
        settle(value)
    }
    server.once("error", e =>
        ["EPERM", "EACCES", "EINVAL"].includes(e.code) ? done(resolve, false) : done(reject, e),
    )
    server.listen(path.join(dir, "ipc.sock"), () => server.close(() => done(resolve, true)))
})

let seq = 0
const payload = answer => JSON.stringify({ hash: `${process.pid}-${++seq}`, answer })

class Sidecar {
    received = []
    held = []
    stats = null
    depthRefusals = 0

    constructor(name) {
        this.name = name
    }

    async start() {
        this.dir = fs.mkdtempSync(path.join(os.tmpdir(), `sidecar-${this.name}-`))
        let ipcPath
        if (UNIX_IPC) {
            ipcPath = path.join(this.dir, "ipc.sock")
            this.ipc = [ipcPath]
        } else {
            // Node listens on a numeric path as a port. With no host it takes
            // every address, so 127.0.0.1 reaches it; binding IPv4 alone would
            // need a host in the sidecar's listen. The sidecar unlinks the
            // path, then chmods it: a directory of that name survives both.
            const port = await freePort()
            fs.mkdirSync(path.join(this.dir, String(port)))
            ipcPath = String(port)
            this.ipc = [port, "127.0.0.1"]
        }
        this.proc = spawn(process.execPath, [ENTRY], {
            cwd: this.dir,
            env: {
                ...process.env,
                GOSSIP_PORT: "0",
                GOSSIP_KEY_FILE: path.join(this.dir, "key"),
                GOSSIP_IPC_PATH: ipcPath,
                GOSSIP_TX_ENVELOPE_DEPTH: "3",
                GOSSIP_TOPIC_MAX_BYTES: JSON.stringify(LIMITS),
                GOSSIP_SOURCE_BLOCK_BURST: "1000",
            },
            stdio: ["pipe", "ignore", "pipe"],
        })
        // Kept so a sidecar that never serves its IPC path says why.
        this.stderr = ""
        this.proc.stderr.on("data", chunk => {
            this.stderr = (this.stderr + chunk).slice(-4096)
        })
        await this.connect()
        await until(() => this.ready, `${this.name} ready`)
        const addr = this.ready.addrs.find(a => a.startsWith("/ip4/127.0.0.1/"))
        this.addr = addr.includes("/p2p/") ? addr : `${addr}/p2p/${this.ready.peerId}`
    }

    async connect() {
        const deadline = Date.now() + 15_000
        for (;;) {
            try {
                this.sock = await new Promise((resolve, reject) => {
                    const s = net.connect(...this.ipc)
                    s.once("connect", () => resolve(s))
                    s.once("error", reject)
                })
                break
            } catch (e) {
                if (Date.now() > deadline) {
                    const exit = this.proc.exitCode ?? this.proc.signalCode ?? "running"
                    throw new Error(`${this.name}: no IPC connection (sidecar ${exit}): ${e.message}\n${this.stderr}`)
                }
                await sleep(100)
            }
        }
        this.sock.on("error", () => undefined)
        readline.createInterface({ input: this.sock }).on("line", line => this.onLine(JSON.parse(line)))
        this.send({ type: "hello" })
    }

    disconnect() {
        this.sock.destroy()
    }

    send(obj) {
        if (!this.sock.destroyed) this.sock.write(JSON.stringify({ v: VERSION, ...obj }) + "\n")
    }

    onLine(msg) {
        if (msg.type === "ready") this.ready = msg
        if (msg.type === "stats") {
            this.stats = msg
            this.depthRefusals += msg.txDepthRefusals ?? 0
        }
        if (msg.type !== "message") return
        const body = JSON.parse(Buffer.from(msg.data, "base64").toString())
        this.received.push({ ...body, id: msg.id, topic: msg.topic })
        if (msg.id === undefined) return
        const answer = body.answer ?? "accept"
        if (["accept", "reject", "ignore"].includes(answer)) {
            this.send({ type: "verdict", id: msg.id, result: answer })
        } else if (answer === "late") {
            setTimeout(() => this.send({ type: "verdict", id: msg.id, result: "accept" }), 4_000)
        } else {
            this.held.push(msg.id)
        }
    }

    release(result) {
        for (const id of this.held.splice(0)) this.send({ type: "verdict", id, result })
    }

    publish(data) {
        this.send({ type: "publish", topic: BLOCKS, data: Buffer.from(data).toString("base64") })
    }

    got(data) {
        const hash = JSON.parse(data).hash
        return this.received.some(m => m.hash === hash)
    }

    mesh() {
        return this.stats?.perTopic?.[BLOCKS]?.mesh ?? 0
    }

    async stop() {
        this.proc?.kill("SIGKILL")
        fs.rmSync(this.dir, { recursive: true, force: true })
    }
}

const IPC = UNIX_IPC ? "a Unix socket" : "a loopback port"

describe(`blocks relay through a sidecar (IPC on ${IPC})`, { timeout: 180_000 }, () => {
    const [b, c, h, x] = ["B", "C", "H", "X"].map(name => new Sidecar(name))
    // Long enough for B to have forwarded a message it would forward.
    const RELAY_MS = 1_500

    before(async () => {
        await Promise.all([b, c, h, x].map(s => s.start()))
        for (const s of [c, h, x]) s.send({ type: "dial", addrs: [b.addr] })
        await until(() => b.mesh() === 3 && c.mesh() === 1 && h.mesh() === 1 && x.mesh() === 1, "the blocks mesh")
        assert.equal(c.stats.connections, 1, "C is linked to B only")
    })

    after(async () => {
        await Promise.all([b, c, h, x].map(s => s.stop()))
    })

    it("logs and reports tx depth drops using the supplied limit", async () => {
        const topic = "demos/txs/1"
        for (const peer of [b, h]) peer.send({ type: "subscribe", topic })
        await until(() => h.stats?.perTopic[topic]?.mesh === 1, "the tx mesh")
        for (const data of ["[[1]]", "[[[2]]]", "[[[3]]]"]) {
            const body = Buffer.from(`{"data":${data}}`).toString("base64")
            h.send({ type: "publish", topic, data: body })
        }
        await until(() => b.depthRefusals === 2, "two tx depth refusals")
        assert.match(b.stderr, /over the depth limit on demos\/txs\/1/)
        assert.deepEqual(b.received.filter(m => m.topic === topic).map(m => m.data), [[[1]]])
    })

    it("forwards a message once B's node accepts it", async () => {
        const m = payload("accept")
        h.publish(m)
        await until(() => c.got(m), "C to receive the accepted message")
        assert.ok(b.got(m))
    })

    it("does not forward a message B's node ignores, and keeps its sender in the mesh", async () => {
        const m = payload("ignore")
        h.publish(m)
        await until(() => b.got(m), "B's node to see it")
        await sleep(RELAY_MS)
        assert.equal(c.got(m), false, "C received a message B's node ignored")
        await sleep(2_500)
        assert.equal(b.mesh(), 3)
    })

    it("does not forward a message B's node rejects, and prunes its sender", async () => {
        const m = payload("reject")
        x.publish(m)
        await until(() => b.got(m), "B's node to see it")
        await sleep(RELAY_MS)
        assert.equal(c.got(m), false, "C received a message B's node rejected")
        await until(() => b.mesh() === 2, "B to prune the sender of a rejected message", 5_000)
    })

    it("does not forward a message whose verdict does not come in time", async () => {
        // B's node answers accept 4 s after it sees the message, past the 3 s timeout
        const m = payload("late")
        const mesh = b.mesh()
        h.publish(m)
        await until(() => b.got(m), "B's node to see it")
        await sleep(4_000 + RELAY_MS)
        assert.equal(c.got(m), false, "C received a message B's node did not judge in time")
        assert.equal(b.mesh(), mesh, "B pruned a sender over a verdict that came late")
    })

    it("does not forward a message held when its node goes away, nor one received while it is away", async () => {
        const held = payload("hold")
        h.publish(held)
        await until(() => b.got(held), "B's node to see the held message")
        b.held.splice(0)
        b.disconnect()
        await sleep(200)
        const m = payload("accept")
        h.publish(m)
        await sleep(2 * RELAY_MS)
        assert.equal(c.got(held), false, "C received a message B held when its node went away")
        assert.equal(c.got(m), false, "C received a message B got with no node connected")
        b.ready = null
        await b.connect()
        await until(() => b.ready, "B to accept its node again")
        const next = payload("accept")
        h.publish(next)
        await until(() => c.got(next), "C to receive the next message B's node accepts")
    })

    it("answers ignore past a sender's share of the pending cap and still hands the message to its node", async () => {
        // More than one sender's share: an eighth of the blocks cap
        // (PENDING_VERDICTS in index.js)
        const burst = Array.from({ length: 80 }, () => payload("hold"))
        for (const m of burst) h.publish(m)
        await until(() => burst.every(m => b.got(m)), "B's node to see the burst")
        const unheld = burst.filter(m => b.received.find(r => r.hash === JSON.parse(m).hash).id === undefined)
        assert.equal(burst.length - unheld.length, 64 / 8, "B held more than one sender's share")
        b.release("accept")
        const held = burst.filter(m => !unheld.includes(m))
        await until(() => held.every(m => c.got(m)), "C to receive the released messages")
        await sleep(RELAY_MS)
        assert.equal(unheld.filter(m => c.got(m)).length, 0, "C received a message past its sender's share")
    })

    it("keeps a sender whose messages B's node ignores at a non-negative score", async () => {
        const ignored = Array.from({ length: 30 }, () => payload("ignore"))
        for (const m of ignored) {
            h.publish(m)
            await sleep(50)
        }
        await until(() => ignored.every(m => b.got(m)), "B's node to see every ignored message")
        await sleep(2_500)
        assert.equal(b.mesh(), 2, "B pruned a sender whose messages its node only ignored")
        const m = payload("accept")
        h.publish(m)
        await until(() => c.got(m), "C to receive H's next accepted message")
    })

    it("stops taking messages from a sender whose messages B's node keeps rejecting", async () => {
        const rejected = Array.from({ length: 40 }, () => payload("reject"))
        for (const m of rejected) {
            x.publish(m)
            await sleep(200)
        }
        await sleep(RELAY_MS)
        const seen = rejected.filter(m => b.got(m)).length
        // X carries under 1 of its earlier rejected message, so -80 takes 8 or 9 more
        assert.ok(seen >= 8, `B's node saw only ${seen} messages before the sender was dropped`)
        assert.ok(seen <= 25, `B's node took ${seen} of 40 rejected messages from one sender`)
        assert.equal(rejected.slice(-10).filter(m => b.got(m)).length, 0)
        assert.equal(rejected.filter(m => c.got(m)).length, 0)
    })
})

describe(`a sidecar with its blocks topic full (IPC on ${IPC})`, { timeout: 180_000 }, () => {
    // Eight senders hold one share each (an eighth of the 64 blocks cap,
    // PENDING_VERDICTS in index.js), which fills the topic; the ninth is under
    // its share. Each links to B only.
    const b = new Sidecar("B")
    const senders = Array.from({ length: 9 }, (_, i) => new Sidecar(`S${i}`))
    // Long enough for B to have forwarded a message it would forward.
    const RELAY_MS = 1_500

    before(async () => {
        await Promise.all([b, ...senders].map(s => s.start()))
        // libp2p takes at most 5 inbound connections a second from one host
        for (const [i, s] of senders.entries()) {
            if (i && i % 4 === 0) await sleep(1_200)
            s.send({ type: "dial", addrs: [b.addr] })
        }
        await until(() => b.mesh() === 9 && senders.every(s => s.mesh() === 1), "the blocks mesh", 20_000)
    })

    after(async () => {
        await Promise.all([b, ...senders].map(s => s.stop()))
    })

    it("hands its node a block that comes in while the topic is full, and does not forward it", async () => {
        const held = senders.slice(0, 8).flatMap(s => {
            const burst = Array.from({ length: 8 }, () => payload("hold"))
            for (const m of burst) s.publish(m)
            return burst
        })
        await until(() => held.every(m => b.got(m)), "B's node to see the held blocks", 2_000)
        const ids = b.received.filter(r => held.some(m => JSON.parse(m).hash === r.hash)).map(r => r.id)
        assert.equal(ids.filter(id => id !== undefined).length, 64, "B did not hold the full cap")
        const m = payload("accept")
        senders[8].publish(m)
        await until(() => b.got(m), "B's node to see the block that came in while full", 1_000)
        assert.equal(b.received.find(r => r.hash === JSON.parse(m).hash).id, undefined, "B held it")
        b.release("accept")
        await until(() => senders[8].got(held[0]), "the ninth sender to receive a released block")
        await sleep(RELAY_MS)
        assert.equal(senders.slice(0, 8).filter(s => s.got(m)).length, 0, "B forwarded it")
        assert.equal(b.mesh(), 9, "B pruned the sender of a block it did not judge")
    })
})
