/**
 * The relay is a public endpoint and registration needs only a key, so what
 * one socket, one address or one subnet can cost the others is bounded here:
 * registration rate, queued rows per recipient, frame size and reply size.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, jest } from "bun:test"
import {
    Client,
    encrypted,
    historyRows,
    identity,
    orderings,
    pageLoads,
    sizeQueries,
    historyProofFor,
    proofFor,
    register,
    relay,
    resetRelay,
    rows,
    sendAndWait,
    service,
    startRelayServer,
    stopRelayServer,
    submitToL2PS,
} from "./relayHarness"

// After the harness: importing the server first would load the real datasource.
const {
    HISTORY_FRAMES_PER_SOCKET,
    HISTORY_FRAMES_PER_KEY,
    HISTORY_FRAMES_PER_ADDRESS,
    MAX_TRACKED_ADDRESSES,
} = await import("../L2PSMessagingServer")

beforeAll(startRelayServer)
afterAll(stopRelayServer)
beforeEach(resetRelay)

const REAL_NOW = Date.now
const REAL_MONOTONIC_NOW = performance.now
afterEach(() => {
    Date.now = REAL_NOW
    performance.now = REAL_MONOTONIC_NOW
    delete process.env.L2PS_MESSAGING_TRUST_PROXY
})
const advance = (ms: number) => {
    Date.now = () => REAL_NOW() + ms
}
const limiter = () => (relay.server as any).registerByAddress as {
    size: number
    take(key: string, now: number): number
    windows: Map<string, unknown>
}

// ─── Registration rate ───────────────────────────────────────────

/**
 * Frame limits per key and address are tested apart from the verification
 * budgets and the failure share per address (historyVerifyLimit tests).
 */
function forgetProofSources(): void {
    const server = relay.server as any
    server.proofSources.clear()
    server.historyVerifications.clear()
    server.registerVerifications.clear()
}

describe("registration is rate limited before any signature is checked", () => {
    it("a socket over its register rate is refused with a retry hint, and may register again after the window", async () => {
        const id = identity()
        const client = await Client.open()
        const attempt = async (offset: number) => {
            const ts = Date.now() + offset
            client.frame("register", { publicKey: id.publicKey, l2psUid: "subnet_a", proof: proofFor(id, ts) }, ts)
            return client.next("registered")
        }
        for (let i = 0; i < 5; i++) expect((await attempt(i)).type).toBe("registered")

        const refused = await attempt(5)
        expect(refused.type).toBe("error")
        expect(refused.payload.code).toBe("RATE_LIMITED")
        expect(refused.payload.retryAfterMs).toBeGreaterThan(0)
        expect(refused.payload.retryAfterMs).toBeLessThanOrEqual(10_000)

        advance(11_000)
        expect((await attempt(6)).type).toBe("registered")
        client.close()
    })

    it("a rate-limited frame never reaches the signature check", async () => {
        const client = await Client.open()
        const bad = { publicKey: identity().publicKey, l2psUid: "subnet_a", proof: "ab".repeat(64) }
        const codes: string[] = []
        for (let i = 0; i < 7; i++) {
            client.frame("register", bad)
            codes.push((await client.next("registered")).payload.code)
        }
        expect(codes.slice(0, 5)).toEqual(Array(5).fill("INVALID_PROOF"))
        expect(codes.slice(5)).toEqual(["RATE_LIMITED", "RATE_LIMITED"])
        client.close()
    })

    it("an address over its rate is refused across sockets, failed proofs included, and recovers after the window", async () => {
        const codes: string[] = []
        // Twenty bad proofs, then ten good ones: all thirty count.
        for (let i = 0; i < 30; i++) {
            // Spread the attempts across registration verification windows.
            performance.now = () => Math.floor(i / 10) * 1_000
            forgetProofSources()
            const client = await Client.open()
            const id = identity()
            const ts = Date.now()
            const proof = i < 20 ? "ab".repeat(64) : proofFor(id, ts)
            client.frame("register", { publicKey: id.publicKey, l2psUid: "subnet_a", proof }, ts)
            codes.push((await client.next("registered")).payload?.code ?? "ok")
            client.close()
        }
        expect(codes.filter(c => c === "INVALID_PROOF")).toHaveLength(20)
        expect(codes.filter(c => c === "ok")).toHaveLength(10)

        performance.now = () => 3_000
        const over = await register(identity())
        expect(over.reply.payload.code).toBe("RATE_LIMITED")
        expect(over.reply.payload.retryAfterMs).toBeGreaterThan(0)
        over.client.close()

        advance(61_000)
        const later = await register(identity())
        expect(later.reply.type).toBe("registered")
        later.client.close()
    })

    it("the table of tracked addresses stays within its bound", () => {
        const now = Date.now()
        for (let i = 0; i < MAX_TRACKED_ADDRESSES + 500; i++) limiter().take(`10.0.${i >> 8}.${i & 255}/${i}`, now)
        expect(limiter().size).toBeLessThanOrEqual(MAX_TRACKED_ADDRESSES)
        // The newest address is still counted; only the oldest were forgotten.
        expect(limiter().windows.has(`10.0.${(MAX_TRACKED_ADDRESSES + 499) >> 8}.${(MAX_TRACKED_ADDRESSES + 499) & 255}/${MAX_TRACKED_ADDRESSES + 499}`)).toBe(true)
    })

    const withForwardedFor = async (header: string) => {
        const ws = new WebSocket(`ws://localhost:${relay.port}`, { headers: { "x-forwarded-for": header } } as any)
        await new Promise((resolve, reject) => {
            ws.addEventListener("open", resolve)
            ws.addEventListener("error", reject)
        })
        const client = new Client(ws)
        const id = identity()
        const timestamp = Date.now()
        client.frame("register", { publicKey: id.publicKey, l2psUid: "subnet_a", proof: proofFor(id, timestamp) }, timestamp)
        expect((await client.next("registered")).type).toBe("registered")
        client.frame("history", { peerKey: identity().publicKey, proof: "ab".repeat(64) })
        await client.next("history_response")
        client.close()
    }

    it("ignores x-forwarded-for unless the relay is told it sits behind a proxy", async () => {
        await withForwardedFor("198.51.100.7, 203.0.113.9")
        expect(limiter().windows.has("203.0.113.9")).toBe(false)
        expect(limiter().windows.has("198.51.100.7")).toBe(false)
        expect(limiter().size).toBe(1)
    })

    it("documents proxy trust as opt-in in the example environment", async () => {
        const example = await Bun.file(new URL("../../../../.env.example", import.meta.url)).text()
        expect(example).toMatch(/^# .*L2PS_MESSAGING_TRUST_PROXY=true.*X-Forwarded-For/m)
        expect(example).not.toMatch(/^L2PS_MESSAGING_TRUST_PROXY=true/m)
    })

    it("passes proxy trust through direct Docker deployments with an empty default", async () => {
        const file = Bun.file(new URL("../../../../docker-compose.yml", import.meta.url))
        const compose = Bun.YAML.parse(await file.text()) as {
            services: { node: { environment: Record<string, string> } }
        }
        expect(compose.services.node.environment.L2PS_MESSAGING_TRUST_PROXY)
            .toBe("${L2PS_MESSAGING_TRUST_PROXY:-}")
    })

    it("uses Caddy's last hop for registration and history in Docker proxy mode", async () => {
        const file = Bun.file(new URL("../../../../docker-compose.proxy.yml", import.meta.url))
        const compose = Bun.YAML.parse(await file.text()) as {
            services: { node: { environment: Record<string, string> } }
        }
        const trustProxy = compose.services.node.environment.L2PS_MESSAGING_TRUST_PROXY
        expect(trustProxy).toBe("true")
        process.env.L2PS_MESSAGING_TRUST_PROXY = trustProxy
        await withForwardedFor("198.51.100.7, 203.0.113.9")
        expect(limiter().windows.has("203.0.113.9")).toBe(true)
        expect(limiter().windows.has("198.51.100.7")).toBe(false)
        const history = (relay.server as any).historyByAddress
        expect(history.windows.has("203.0.113.9")).toBe(true)
        expect(history.windows.has("198.51.100.7")).toBe(false)
    })
})

// ─── Recipient queue ─────────────────────────────────────────────

const queuedRow = (n: number, toKey: string, extra: Record<string, unknown> = {}) => ({
    id: `row-${n}`,
    l2psUid: "subnet_a",
    fromKey: `f${n}`.padEnd(64, "0"),
    toKey,
    messageHash: `h${n}`,
    encrypted,
    l2psTxHash: "0xtx",
    timestamp: String(1_000_000 + n),
    status: "queued",
    ...extra,
})

describe("a recipient's queue is bounded", () => {
    const fillQueue = (toKey: string, count: number) => {
        for (let i = 0; i < count; i++) rows.set(`row-${i}`, queuedRow(i, toKey))
    }

    it("queued rows above the recipient cap are refused with QUEUE_FULL and nothing is stored", async () => {
        const sender = identity()
        const victim = identity()
        fillQueue(victim.publicKey, 1_000)
        const s = await register(sender)

        const reply = await sendAndWait(s.client, victim, "one-too-many")
        expect(reply.type).toBe("error")
        expect(reply.payload.code).toBe("QUEUE_FULL")
        expect(rows.size).toBe(1_000)
        expect(service.offlineMessageCounts.get(sender.publicKey) ?? 0).toBe(0)

        // Another recipient is not affected.
        expect((await sendAndWait(s.client, identity(), "elsewhere")).type).toBe("message_queued")
        s.client.close()
    })

    it("an online recipient is not subject to the queue cap", async () => {
        const sender = identity()
        const victim = identity()
        fillQueue(victim.publicKey, 1_000)
        const s = await register(sender)
        const v = await register(victim)
        await v.client.next("message") // delivery of the first page of the backlog
        expect((await sendAndWait(s.client, victim, "live")).type).toBe("message_sent")
        s.client.close()
        v.client.close()
    })

    it("a requeue into a full queue is refused and the row is left failed, so the sender can retry", async () => {
        const victim = identity()
        fillQueue(victim.publicKey, 1_000)
        rows.set("late", queuedRow(5_000, victim.publicKey, { id: "late", status: "delivered" }))

        expect(await service.requeue("late", "ff".repeat(32))).toBe(false)
        expect(rows.get("late")!.status).toBe("failed")
        expect(service.heldSlots.has("late")).toBe(false)
    })

    it("a requeue below the cap still queues the row and takes a slot", async () => {
        const victim = identity()
        rows.set("late", queuedRow(1, victim.publicKey, { id: "late", status: "delivered" }))

        expect(await service.requeue("late", "ff".repeat(32))).toBe(true)
        expect(rows.get("late")!.status).toBe("queued")
        expect(service.heldSlots.has("late")).toBe(true)
        service.releaseSlot("late")
    })
})

describe("a submitted message is never submitted twice", () => {
    it("a resend after a requeue hit the recipient cap retries delivery only, with the original tx hash", async () => {
        const victim = identity()
        const from = "ff".repeat(32)
        const sent = await service.processMessage(from, victim.publicKey, "subnet_a", "msg-1", "h-1", encrypted, true)
        expect(sent.success).toBe(true)
        expect(sent.l2psTxHash).toBe("0xtx")

        for (let i = 0; i < 1_000; i++) rows.set(`row-${i}`, queuedRow(i, victim.publicKey))
        expect(await service.requeue("msg-1", from)).toBe(false)
        expect(rows.get("msg-1")!.status).toBe("failed")
        expect(rows.get("msg-1")!.l2psTxHash).toBe("0xtx")

        // Still full: refused, row untouched.
        const full = await service.processMessage(from, victim.publicKey, "subnet_a", "msg-2", "h-1", encrypted, false)
        expect(full.success).toBe(false)
        expect(full.code).toBe("QUEUE_FULL")
        expect(rows.get("msg-1")!.status).toBe("failed")

        for (let i = 0; i < 1_000; i++) rows.delete(`row-${i}`)
        const again = await service.processMessage(from, victim.publicKey, "subnet_a", "msg-3", "h-1", encrypted, false)

        expect(again.success).toBe(true)
        expect(again.duplicate).toBeUndefined()
        expect(again.messageId).toBe("msg-1")
        expect(again.l2psTxHash).toBe("0xtx")
        expect(again.status).toBe("queued")
        expect(rows.size).toBe(1)
        expect(rows.get("msg-1")!.status).toBe("queued")
        expect(rows.get("msg-1")!.l2psTxHash).toBe("0xtx")
        expect(submitToL2PS).toHaveBeenCalledTimes(1)
        expect(service.heldSlots.get("msg-1")).toBe(from)
        service.releaseSlot("msg-1")
    })

    it("a resend to a recipient who is online again is delivered, still without a second submission", async () => {
        const victim = identity()
        const from = "ff".repeat(32)
        await service.processMessage(from, victim.publicKey, "subnet_a", "msg-1", "h-1", encrypted, true)
        rows.get("msg-1")!.status = "failed"

        const again = await service.processMessage(from, victim.publicKey, "subnet_a", "msg-2", "h-1", encrypted, true)

        expect(again.success).toBe(true)
        expect(again.status).toBe("delivered")
        expect(again.l2psTxHash).toBe("0xtx")
        expect(submitToL2PS).toHaveBeenCalledTimes(1)
        expect(rows.size).toBe(1)
    })

    it("a retry with a changed envelope delivers the one that was submitted", async () => {
        const victim = identity()
        const from = "ff".repeat(32)
        await service.processMessage(from, victim.publicKey, "subnet_a", "msg-1", "h-1", encrypted, true)
        rows.get("msg-1")!.status = "failed"
        const changed = { ciphertext: Buffer.from("other").toString("base64"), nonce: encrypted.nonce }

        const again = await service.processMessage(from, victim.publicKey, "subnet_a", "msg-2", "h-1", changed, true)

        expect(again.success).toBe(true)
        expect(again.encrypted).toEqual(encrypted)
        expect(rows.get("msg-1")!.encrypted).toEqual(encrypted)
    })

    it("a failed row that was never submitted is still submitted on retry", async () => {
        const victim = identity()
        const from = "ff".repeat(32)
        relay.submitResult = { success: false, error: "mempool unavailable" }
        await service.processMessage(from, victim.publicKey, "subnet_a", "msg-1", "h-1", encrypted, true)
        relay.submitResult = { success: true, txHash: "0xtx2" }

        const again = await service.processMessage(from, victim.publicKey, "subnet_a", "msg-2", "h-1", encrypted, true)

        expect(again.l2psTxHash).toBe("0xtx2")
        expect(submitToL2PS).toHaveBeenCalledTimes(2)
    })
})

describe("queued delivery is paged", () => {
    it("marks offline pages within one MiB each and continues to the end", async () => {
        const victim = identity()
        const padded = { ciphertext: "a", nonce: "漢".repeat(70_000) }
        for (let i = 0; i < 6; i++) rows.set(`row-${i}`, queuedRow(i, victim.publicKey, { encrypted: padded }))
        const marked = jest.spyOn(service, "markDelivered")
        const r = await register(victim)
        for (let i = 0; i < 6; i++) expect((await r.client.next("message")).payload.messageHash).toBe(`h${i}`)
        expect(marked.mock.calls.map(c => (c[0] as string[]).length)).toEqual([4, 2])
        marked.mockRestore()
        r.client.close()
    })

    it("250 queued rows are delivered in pages of 100, marked per page, in order", async () => {
        const victim = identity()
        for (let i = 0; i < 250; i++) rows.set(`row-${i}`, queuedRow(i, victim.publicKey))
        const fetched = jest.spyOn(service, "getQueuedMessages")
        const marked = jest.spyOn(service, "markDelivered")

        const r = await register(victim)
        const hashes: string[] = []
        for (let i = 0; i < 250; i++) hashes.push((await r.client.next("message")).payload.messageHash)
        await Bun.sleep(50)

        expect(hashes).toEqual(Array.from({ length: 250 }, (_, i) => `h${i}`))
        expect(marked.mock.calls.map(c => (c[0] as string[]).length)).toEqual([100, 100, 50])
        expect(fetched.mock.calls.every(c => c[2] === 100)).toBe(true)
        expect([...rows.values()].every(row => row.status === "sent")).toBe(true)

        fetched.mockRestore()
        marked.mockRestore()
        r.client.close()
    })

    it("stops at the first failed send and leaves the rest queued", async () => {
        const victim = identity()
        for (let i = 0; i < 150; i++) rows.set(`row-${i}`, queuedRow(i, victim.publicKey))
        const marked = jest.spyOn(service, "markDelivered")
        const server = relay.server as any
        const original = server.send.bind(server)
        let sent = 0
        const send = jest.spyOn(server, "send").mockImplementation((ws: any, frame: any) =>
            frame.type === "message" && ++sent > 120 ? false : original(ws, frame))

        const r = await register(victim)
        await Bun.sleep(100)

        const left = [...rows.values()].filter(row => row.status === "queued")
        expect(left.length).toBe(30)
        expect(marked.mock.calls.map(c => (c[0] as string[]).length)).toEqual([100, 20])

        send.mockRestore()
        marked.mockRestore()
        r.client.close()
    })

    it("does not resend forever when the rows cannot be marked delivered", async () => {
        const victim = identity()
        for (let i = 0; i < 100; i++) rows.set(`row-${i}`, queuedRow(i, victim.publicKey))
        const marked = jest.spyOn(service, "markDelivered").mockImplementation(async () => {})
        const fetched = jest.spyOn(service, "getQueuedMessages")

        const r = await register(victim)
        await Bun.sleep(100)

        expect(fetched.mock.calls.length).toBe(2)
        fetched.mockRestore()
        marked.mockRestore()
        r.client.close()
    })
})

// ─── Frame size ──────────────────────────────────────────────────

describe("frame limits are enforced on bytes", () => {
    it("a frame above the payload limit closes the socket instead of being buffered", async () => {
        const client = await Client.open()
        const closed = new Promise<void>(resolve => client.ws.addEventListener("close", () => resolve()))
        client.ws.send("x".repeat(300 * 1024))
        await Promise.race([closed, Bun.sleep(2000).then(() => Promise.reject(new Error("socket stayed open")))])
    })

    it("a frame under the limit in characters but over it in bytes closes the socket", async () => {
        const id = identity()
        const s = await register(id)
        // 100k CJK characters are 300 KB: well under 256k characters, over 256 KB.
        const closed = new Promise<void>(resolve => s.client.ws.addEventListener("close", () => resolve()))
        s.client.ws.send(JSON.stringify({ type: "discover", payload: { pad: "漢".repeat(100_000) }, timestamp: Date.now() }))
        await Promise.race([closed, Bun.sleep(2000).then(() => Promise.reject(new Error("socket stayed open")))])
    })

    it("accepts a full ciphertext, AES-GCM nonce and hex X25519 key", async () => {
        const s = await register(identity())
        const envelope = { ciphertext: "A".repeat(128 * 1024), nonce: "A".repeat(16), ephemeralKey: "ab".repeat(32) }
        s.client.frame("send", { to: identity().publicKey, encrypted: envelope, messageHash: "h" })
        expect((await s.client.next("message_queued")).type).toBe("message_queued")
        s.client.close()
    })

    it("accepts only bounded encrypted fields", async () => {
        const s = await register(identity())
        for (const fields of [{ nonce: "a".repeat(200_000) }, { extra: "x" }, { ephemeralKey: 1 }, { ephemeralKey: "a".repeat(67) }]) {
            s.client.frame("send", { to: identity().publicKey, encrypted: { ...encrypted, ...fields }, messageHash: "h" })
            const reply = await s.client.next(["message_sent", "message_queued"])
            expect(reply.payload.code).toBe("INVALID_MESSAGE")
        }
        expect(rows.size).toBe(0)
        s.client.close()
    })

    it("a messageHash of 2048 multi-byte characters exceeds the index row limit and is refused", async () => {
        const sender = identity()
        const s = await register(sender)
        s.client.frame("send", { to: identity().publicKey, encrypted, messageHash: "漢".repeat(2048) })
        const reply = await s.client.next(["message_sent", "message_queued"])
        expect(reply.type).toBe("error")
        expect(reply.payload.code).toBe("INVALID_MESSAGE")
        expect(rows.size).toBe(0)
        s.client.close()
    })
})

// ─── History ─────────────────────────────────────────────────────

describe("a history read needs a fresh proof and has a bounded reply", () => {
    const ask = async (timestamp: number, beforeId?: string | null) => {
        const me = identity()
        const peer = identity()
        const m = await register(me)
        const proof = historyProofFor(me, peer.publicKey, timestamp)
        m.client.frame("history", { peerKey: peer.publicKey, proof, beforeId }, timestamp)
        const reply = await m.client.next("history_response")
        m.client.close()
        return reply
    }

    it("treats a null beforeId as absent on the first history page", async () => {
        const reply = await ask(Date.now(), null)
        expect(reply.type).toBe("history_response")
    })

    it("refuses a proof outside the clock window, in either direction", async () => {
        for (const offset of [-6 * 60_000, 6 * 60_000]) {
            const reply = await ask(Date.now() + offset)
            expect(reply.type).toBe("error")
            expect(reply.payload.code).toBe("INVALID_PROOF")
        }
    })

    it("accepts a proof inside the window", async () => {
        expect((await ask(Date.now() - 60_000)).type).toBe("history_response")
    })

    it("bounds history attempts on one connection and accepts a fresh read after the window", async () => {
        performance.now = () => 0
        const me = identity()
        const peer = identity()
        const m = await register(me)
        const timestamp = Date.now()
        const proof = historyProofFor(me, peer.publicKey, timestamp - 1)
        let limited = false
        for (let i = 0; i < 30; i++) {
            m.client.frame("history", { peerKey: peer.publicKey, proof }, timestamp)
            const reply = await m.client.next("history_response")
            if (reply.payload?.code === "RATE_LIMITED") {
                expect(reply.payload.retryAfterMs).toBeGreaterThan(0)
                limited = true
                break
            }
            expect(reply.payload.code).toBe("INVALID_PROOF")
        }
        expect(limited).toBe(true)

        performance.now = () => 11_000
        const later = Date.now()
        m.client.frame("history", { peerKey: peer.publicKey, proof: historyProofFor(me, peer.publicKey, later) }, later)
        expect((await m.client.next("history_response")).type).toBe("history_response")
        m.client.close()
    })

    it("counts history attempts for a key across connections despite wall-clock rollback", async () => {
        performance.now = () => 0
        const me = identity()
        const peer = identity()
        for (let socket = 0; socket < HISTORY_FRAMES_PER_KEY / HISTORY_FRAMES_PER_SOCKET; socket++) {
            performance.now = () => socket * 1_000
            const m = await register(me, "subnet_a", Date.now() + socket)
            for (let i = 0; i < HISTORY_FRAMES_PER_SOCKET; i++) {
                forgetProofSources()
                const timestamp = Date.now() + socket * HISTORY_FRAMES_PER_SOCKET + i
                m.client.frame("history", {
                    peerKey: peer.publicKey,
                    proof: historyProofFor(me, peer.publicKey, timestamp - 1),
                }, timestamp)
                expect((await m.client.next("history_response")).payload.code).toBe("INVALID_PROOF")
            }
            m.client.close()
        }
        const later = await register(me, "subnet_a", Date.now() + HISTORY_FRAMES_PER_KEY)
        advance(-600_000)
        const timestamp = Date.now()
        later.client.frame("history", { peerKey: peer.publicKey, proof: historyProofFor(me, peer.publicKey, timestamp) }, timestamp)
        const reply = await later.client.next("history_response")
        expect(reply.payload.code).toBe("RATE_LIMITED")
        expect(reply.payload.retryAfterMs).toBeGreaterThan(0)
        expect(reply.payload.retryAfterMs).toBeLessThanOrEqual(60_000)

        performance.now = () => 60_000
        const fresh = Date.now() + 1
        later.client.frame("history", { peerKey: peer.publicKey, proof: historyProofFor(me, peer.publicKey, fresh) }, fresh)
        expect((await later.client.next("history_response")).type).toBe("history_response")
        later.client.close()
    })

    it("counts history attempts for an address across keys and bounds tracking", async () => {
        const peer = identity()
        for (let socket = 0; socket < HISTORY_FRAMES_PER_ADDRESS / HISTORY_FRAMES_PER_SOCKET; socket++) {
            performance.now = () => socket * 1_000
            const me = identity()
            const m = await register(me)
            for (let i = 0; i < HISTORY_FRAMES_PER_SOCKET; i++) {
                forgetProofSources()
                const timestamp = Date.now() + socket * HISTORY_FRAMES_PER_SOCKET + i
                m.client.frame("history", {
                    peerKey: peer.publicKey,
                    proof: historyProofFor(me, peer.publicKey, timestamp - 1),
                }, timestamp)
                expect((await m.client.next("history_response")).payload.code).toBe("INVALID_PROOF")
            }
            m.client.close()
        }
        const over = await register(identity())
        over.client.frame("history", { peerKey: peer.publicKey, proof: "ab".repeat(64) })
        const reply = await over.client.next("history_response")
        expect(reply.payload.code).toBe("RATE_LIMITED")
        expect(reply.payload.retryAfterMs).toBeGreaterThan(0)
        over.client.close()

        const keyLimiter = (relay.server as any).historyByKey as { clear(): void; take(key: string, now: number): number; size: number }
        keyLimiter.clear()
        for (let i = 0; i < MAX_TRACKED_ADDRESSES; i++) {
            expect(keyLimiter.take(`key-${i}`, performance.now())).toBe(0)
        }
        expect(keyLimiter.take("next-key", performance.now())).toBe(0)
        expect(keyLimiter.size).toBe(MAX_TRACKED_ADDRESSES)

        const addressLimiter = (relay.server as any).historyByAddress as { clear(): void; take(key: string, now: number): number; size: number }
        addressLimiter.clear()
        for (let i = 0; i < MAX_TRACKED_ADDRESSES; i++) {
            expect(addressLimiter.take(`address-${i}`, performance.now())).toBe(0)
        }
        expect(addressLimiter.take("next-address", performance.now())).toBe(0)
        expect(addressLimiter.size).toBe(MAX_TRACKED_ADDRESSES)
    })

    it("reads one page per proof, and only on the subnet the proof names", async () => {
        const me = identity()
        const peer = identity()
        const m = await register(me)
        const ts = Date.now()
        const proof = historyProofFor(me, peer.publicKey, ts)
        m.client.frame("history", { peerKey: peer.publicKey, proof }, ts)
        expect((await m.client.next("history_response")).type).toBe("history_response")
        m.client.frame("history", { peerKey: peer.publicKey, proof }, ts)
        expect((await m.client.next("history_response")).payload).toEqual({
            code: "INVALID_PROOF",
            message: "History proof already used",
        })

        const other = historyProofFor(me, peer.publicKey, ts + 1, "subnet_b")
        m.client.frame("history", { peerKey: peer.publicKey, proof: other }, ts + 1)
        expect((await m.client.next("history_response")).payload.code).toBe("INVALID_PROOF")
        m.client.close()
    })

    for (const prior of ["success", "error", "socket close"]) {
        it(`enforces the three-read limit across ${prior} and accepts a retry`, async () => {
            const me = identity()
            const ts = Date.now()
            let { client } = await register(me, "subnet_a", ts)
            const peerKey = identity().publicKey
            const request = (time: number) =>
                client.frame("history", { peerKey, proof: historyProofFor(me, peerKey, time) }, time, String(time))
            const page = { messages: [], hasMore: false }
            const reconnect = prior === "socket close"
            let finishOriginal!: () => void
            const original = new Promise<void>(resolve => { finishOriginal = resolve })
            let release!: () => void
            const pending = new Promise<void>(resolve => { release = resolve })
            const read = jest.spyOn(service, "getHistory")
            try {
                if (reconnect) {
                    let started!: () => void
                    const entered = new Promise<void>(resolve => { started = resolve })
                    read.mockImplementationOnce(async () => {
                        started()
                        await original
                        return page
                    })
                    request(ts)
                    await entered
                    const closed = new Promise(resolve => client.ws.addEventListener("close", resolve))
                    client.close()
                    await closed
                    client = (await register(me, "subnet_a", ts + 1)).client
                } else {
                    if (prior === "error") read.mockRejectedValueOnce(new Error("history unavailable"))
                    else read.mockResolvedValueOnce(page)
                    request(ts)
                    const first = await client.next("history_response")
                    if (prior === "error") expect(first.payload.code).toBe("INTERNAL_ERROR")
                    else expect(first.type).toBe("history_response")
                }

                read.mockImplementation(async () => {
                    await pending
                    return page
                })
                const available = reconnect ? 2 : 3
                for (let i = 1; i <= available + 1; i++) request(ts + i)
                const refused = await client.next("history_response")
                expect(refused.payload.code).toBe("RATE_LIMITED")
                expect(refused.payload.retryAfterMs).toBeGreaterThan(0)
                expect(refused.requestId).toBe(String(ts + available + 1))
                expect(read).toHaveBeenCalledTimes(1 + available)

                if (reconnect) {
                    // Only the disconnected read finishes. Both newer reads stay pending.
                    finishOriginal()
                    read.mockResolvedValueOnce(page)
                } else {
                    release()
                    for (let i = 0; i < available; i++) {
                        expect((await client.next("history_response")).type).toBe("history_response")
                    }
                }
                request(Number(refused.requestId))
                const retry = await client.next("history_response")
                expect(retry.type).toBe("history_response")
                expect(retry.requestId).toBe(refused.requestId)
            } finally {
                finishOriginal()
                release()
                read.mockRestore()
                client.close()
            }
        })
    }

    it("counts all stored fields in the history response", async () => {
        for (let i = 0; i < 10; i++) {
            historyRows.push(queuedRow(i, "aa", { encrypted: { ...encrypted, extra: "漢".repeat(70_000) } }))
        }
        const reply = await ask(Date.now())
        expect(pageLoads).toEqual([4])
        expect(reply.payload.messages).toHaveLength(4)
        expect(Buffer.byteLength(JSON.stringify(reply))).toBeLessThanOrEqual(1024 * 1024)
        expect(reply.payload.hasMore).toBe(true)
    })

    it("stops adding rows at the byte budget and says there is more", async () => {
        const big = "A".repeat(128 * 1024)
        for (let i = 0; i < 12; i++) {
            historyRows.push(queuedRow(i, "aa".repeat(32), { status: "sent", encrypted: { ciphertext: big, nonce: "n" } }))
        }
        const reply = await ask(Date.now())
        expect(reply.type).toBe("history_response")
        expect(reply.payload.messages).toHaveLength(7)
        expect(Buffer.byteLength(JSON.stringify(reply))).toBeLessThanOrEqual(1024 * 1024)
        expect(reply.payload.hasMore).toBe(true)
    })

    it("continues a full timestamp group by message id", async () => {
        const big = { ciphertext: "A".repeat(128 * 1024), nonce: "n" }
        for (let i = 8; i >= 0; i--) {
            historyRows.push(queuedRow(i, "aa".repeat(32), { timestamp: "5000", encrypted: big }))
        }
        const result = await service.getHistory("aa", "bb", "subnet_a")

        expect(result.messages).toHaveLength(7)
        expect(result.hasMore).toBe(true)
        const rest = await service.getHistory("aa", "bb", "subnet_a", 5000, 50, 128, result.messages.at(-1).id)
        expect(rest.messages.map((m: any) => m.id)).toEqual(["row-1", "row-0"])
        expect(rest.hasMore).toBe(false)
    })

    it("moves a partial timestamp group to the next page", async () => {
        const big = { ciphertext: "A".repeat(128 * 1024), nonce: "n" }
        for (let i = 0; i < 6; i++) historyRows.push(queuedRow(i, "aa".repeat(32), { timestamp: String(9000 - i), encrypted: big }))
        for (let i = 6; i < 10; i++) historyRows.push(queuedRow(i, "aa".repeat(32), { timestamp: "100", encrypted: big }))
        historyRows.push(queuedRow(10, "aa".repeat(32), { timestamp: "50", encrypted: big }))

        const result = await service.getHistory("aa", "bb", "subnet_a")

        expect(result.messages).toHaveLength(6)
        expect(result.messages.at(-1)!.timestamp).toBe(8995)
        expect(result.hasMore).toBe(true)
    })

    it("orders history by timestamp and then id, both newest first", async () => {
        await service.getHistory("aa", "bb", "subnet_a")
        expect(orderings).toEqual(["m.timestamp DESC", "m.id DESC"])
    })

    it("sizes only the ordered page and lookahead by id", async () => {
        for (let i = 5; i > 0; i--) historyRows.push(queuedRow(i, "aa"))
        const page = await service.getHistory("aa", "bb", "subnet_a", undefined, 2)
        expect(sizeQueries).toEqual([["row-5", "row-4", "row-3"]])
        expect(page.messages.map((m: any) => m.id)).toEqual(["row-5", "row-4"])
    })

    it("finishes a leading group that fits for a timestamp-only client", async () => {
        for (let i = 4; i > 0; i--) historyRows.push(queuedRow(i, "aa", { timestamp: "5000" }))
        historyRows.push(queuedRow(0, "aa", { timestamp: "4000" }))
        const page = await service.getHistory("aa", "bb", "subnet_a", 6000, 1)
        expect(page.messages.map((m: any) => m.id)).toEqual(["row-4", "row-3", "row-2", "row-1"])
        expect(page.hasMore).toBe(true)
        const rest = await service.getHistory("aa", "bb", "subnet_a", 5000, 1)
        expect(rest.messages.map((m: any) => m.id)).toEqual(["row-0"])
    })

    it("skips oversized history rows even across a full candidate batch", async () => {
        const encrypted = { ciphertext: "A".repeat(2 * 1024 * 1024), nonce: "n" }
        historyRows.push(queuedRow(3, "aa", { encrypted }), queuedRow(2, "aa", { encrypted }), queuedRow(1, "aa"))
        const page = await service.getHistory("aa", "bb", "subnet_a", undefined, 1)
        expect(page.messages.map((m: any) => m.id)).toEqual(["row-1"])
        expect(page.hasMore).toBe(false)
        expect(pageLoads).toEqual([1])
    })

    it("fails an oversized queued head and delivers the following message", async () => {
        const victim = identity()
        const encrypted = { ciphertext: "A".repeat(2 * 1024 * 1024), nonce: "n" }
        rows.set("row-1", queuedRow(1, victim.publicKey, { encrypted }))
        rows.set("row-2", queuedRow(2, victim.publicKey))
        const r = await register(victim)
        expect((await r.client.next("message")).payload.messageHash).toBe("h2")
        expect(rows.get("row-1")?.status).toBe("failed")
        r.client.close()
    })
})
