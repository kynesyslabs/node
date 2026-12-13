import { afterAll, beforeAll, beforeEach, expect, it, spyOn } from "bun:test"
import { UnifiedCrypto, ucrypto } from "@kynesyslabs/demosdk/encryption"

const { Client, historyProofFor, identity, proofFor, register, relay, resetRelay, startRelayServer, stopRelayServer } = await import("./relayHarness")
const { HISTORY_FRAMES_PER_SOCKET } = await import("../L2PSMessagingServer")

// The SDK proxy binds methods on access. Spy on the instance it delegates to.
const sdk = UnifiedCrypto.getInstance()
const originalVerify = sdk.verify
const originalCrypto = ucrypto
const verify = spyOn(sdk, "verify")

beforeAll(startRelayServer)
beforeEach(resetRelay)
afterAll(() => {
    verify.mockRestore()
    stopRelayServer()
    expect(sdk.verify).toBe(originalVerify)
    expect(ucrypto).toBe(originalCrypto)
})

it("does not verify history frames beyond a socket's attempt limit", async () => {
    const me = identity()
    const peer = identity()
    const m = await register(me)
    verify.mockClear() // exclude registration proof verification
    const timestamp = Date.now()
    const proof = historyProofFor(me, peer.publicKey, timestamp - 1)
    try {
        for (let i = 0; i < HISTORY_FRAMES_PER_SOCKET + 6; i++) {
            m.client.frame("history", { peerKey: peer.publicKey, proof }, timestamp + i)
            const reply = await m.client.next("history_response")
            expect(reply.payload.code).toBe(i < HISTORY_FRAMES_PER_SOCKET ? "INVALID_PROOF" : "RATE_LIMITED")
        }
        expect(verify).toHaveBeenCalledTimes(HISTORY_FRAMES_PER_SOCKET)
    } finally {
        m.client.close()
    }
})

it("keeps registration available through a history burst and caps history at 15 checks per second", async () => {
    const realNow = performance.now
    const previousTrust = process.env.L2PS_MESSAGING_TRUST_PROXY
    process.env.L2PS_MESSAGING_TRUST_PROXY = "true"
    let now = 0
    performance.now = () => now
    const clients: InstanceType<typeof Client>[] = []
    const peerKey = identity().publicKey
    const timestamp = Date.now()
    const me = identity()
    const proof = historyProofFor(me, peerKey, timestamp - 1)
    try {
        for (let i = 0; i < 3; i++) {
            const client = await Client.open("", `192.0.2.${Math.floor(i / 2) + 1}`)
            clients.push(client)
            const ts = timestamp + i
            const id = identity()
            client.frame("register", {
                publicKey: id.publicKey,
                l2psUid: "subnet_a",
                proof: proofFor(id, ts),
            }, ts)
            expect((await client.next("registered")).type).toBe("registered")
            now += 1_000
        }
        verify.mockClear()
        const read = async (client: InstanceType<typeof Client>, offset: number) => {
            client.frame("history", { peerKey, proof }, timestamp + offset)
            return (await client.next("history_response")).payload
        }
        const freshRegistration = async () => {
            const fresh = await register(identity())
            fresh.client.close()
            expect(fresh.reply.type).toBe("registered")
        }
        for (let round = 0; round < 5; round++) {
            for (const client of clients) {
                expect((await read(client, round)).code).toBe("INVALID_PROOF")
            }
            if (round === 0) await freshRegistration()
        }
        const refused = await read(clients[0], 5)
        expect(refused.code).toBe("RATE_LIMITED")
        expect(refused.retryAfterMs).toBe(1_000)
        await freshRegistration()
        expect(verify).toHaveBeenCalledTimes(17)
        now += 1_000
        expect((await read(clients[0], 5)).code).toBe("INVALID_PROOF")
        expect(verify).toHaveBeenCalledTimes(18)
    } finally {
        for (const client of clients) client.close()
        performance.now = realNow
        if (previousTrust === undefined) delete process.env.L2PS_MESSAGING_TRUST_PROXY
        else process.env.L2PS_MESSAGING_TRUST_PROXY = previousTrust
    }
})

it("limits registration to 10 checks per second across addresses", async () => {
    const realNow = performance.now
    const previousTrust = process.env.L2PS_MESSAGING_TRUST_PROXY
    process.env.L2PS_MESSAGING_TRUST_PROXY = "true"
    let now = 0
    performance.now = () => now
    const id = identity()
    const timestamp = Date.now()
    const proof = proofFor(id, timestamp - 1)
    const attempt = async (i: number) => {
        const client = await Client.open("", `192.0.2.${1 + i % 4}`)
        try {
            client.frame("register", { publicKey: id.publicKey, l2psUid: "subnet_a", proof }, timestamp)
            return (await client.next("registered")).payload
        } finally {
            client.close()
        }
    }
    try {
        verify.mockClear()
        for (let i = 0; i < 10; i++) expect((await attempt(i)).code).toBe("INVALID_PROOF")
        expect(await attempt(10)).toMatchObject({ code: "RATE_LIMITED", retryAfterMs: 1_000 })
        expect(verify).toHaveBeenCalledTimes(10)
        now += 1_000
        expect((await attempt(11)).code).toBe("INVALID_PROOF")
        expect(verify).toHaveBeenCalledTimes(11)
    } finally {
        performance.now = realNow
        if (previousTrust === undefined) delete process.env.L2PS_MESSAGING_TRUST_PROXY
        else process.env.L2PS_MESSAGING_TRUST_PROXY = previousTrust
    }
})

it("skips proof pruning when the server refuses verification", async () => {
    const me = identity()
    const { client } = await register(me)
    const server = relay.server
    const original = server.takeProofVerification
    server.takeProofVerification = () => ({ code: "RATE_LIMITED", message: "busy", retryAfterMs: 1 })
    server.lastProofPrune = 0
    server.rejectedHistoryProofs.set("expired", 0)
    try {
        const peerKey = identity().publicKey
        const timestamp = Date.now()
        client.frame("history", { peerKey, proof: historyProofFor(me, peerKey, timestamp) }, timestamp)
        expect((await client.next("history_response")).payload.code).toBe("RATE_LIMITED")
        const fresh = await register(identity())
        fresh.client.close()
        expect(fresh.reply.payload.code).toBe("RATE_LIMITED")
        expect(server.rejectedHistoryProofs.has("expired")).toBe(true)
    } finally {
        server.takeProofVerification = original
        client.close()
    }
})
