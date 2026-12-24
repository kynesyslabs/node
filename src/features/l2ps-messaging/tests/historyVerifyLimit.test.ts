import { afterAll, beforeAll, beforeEach, expect, it, spyOn } from "bun:test"
import { UnifiedCrypto, ucrypto } from "@kynesyslabs/demosdk/encryption"

const { Client, historyProofFor, identity, proofFor, register, relay, resetRelay, startRelayServer, stopRelayServer } = await import("./relayHarness")
const { HISTORY_FRAMES_PER_SOCKET } = await import("../L2PSMessagingServer")
const { FAILED_PROOFS_PER_SOURCE } = await import("../verificationBudget")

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

it("does not verify history frames beyond a socket's attempt limit or a source's failure share", async () => {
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
            // Failed proofs from one address are verified a few times a minute
            expect(reply.payload.code).toBe(i < FAILED_PROOFS_PER_SOURCE ? "INVALID_PROOF" : "RATE_LIMITED")
        }
        expect(verify).toHaveBeenCalledTimes(Math.min(FAILED_PROOFS_PER_SOURCE, HISTORY_FRAMES_PER_SOCKET))
    } finally {
        m.client.close()
    }
})

it("keeps registration and proven readers available while failing history proofs spend the open budget", async () => {
    const realNow = performance.now
    const previousTrust = process.env.L2PS_MESSAGING_TRUST_PROXY
    process.env.L2PS_MESSAGING_TRUST_PROXY = "true"
    let now = 0
    performance.now = () => now
    const clients: InstanceType<typeof Client>[] = []
    const peerKey = identity().publicKey
    const timestamp = Date.now()
    const me = identity()
    const badProof = historyProofFor(me, peerKey, timestamp - 1)
    try {
        // Five registered clients on five addresses, then their proofs fail
        for (let i = 0; i < 5; i++) {
            const client = await Client.open("", `192.0.2.${i + 1}`)
            clients.push(client)
            const ts = timestamp + i
            const id = identity()
            client.frame("register", { publicKey: id.publicKey, l2psUid: "subnet_a", proof: proofFor(id, ts) }, ts)
            expect((await client.next("registered")).type).toBe("registered")
        }
        now += 1_000
        verify.mockClear()
        const read = async (client: InstanceType<typeof Client>, offset: number, proof = badProof) => {
            client.frame("history", { peerKey, proof }, timestamp + offset)
            return (await client.next("history_response")).payload
        }
        // 15 tokens; sources without a valid last proof stop at the 5 reserved
        const codes: string[] = []
        for (let round = 0; round < 3; round++) {
            for (const client of clients) codes.push((await read(client, round)).code)
        }
        expect(codes.filter(code => code === "INVALID_PROOF")).toHaveLength(10)
        expect(codes.slice(10).every(code => code === "RATE_LIMITED")).toBe(true)
        expect(verify).toHaveBeenCalledTimes(10)

        // A user whose last proof was valid still reads from the reserve
        const honestId = identity()
        const honest = await register(honestId)
        try {
            expect(honest.reply.type).toBe("registered")
            const other = identity().publicKey
            honest.client.frame("history", { peerKey: other, proof: historyProofFor(honestId, other, timestamp + 50) }, timestamp + 50)
            const reply = await honest.client.next("history_response")
            expect(reply.payload.code).toBeUndefined()
        } finally {
            honest.client.close()
        }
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
        // Failing addresses get the 7 tokens outside the 3 reserved
        for (let i = 0; i < 7; i++) expect((await attempt(i)).code).toBe("INVALID_PROOF")
        expect(await attempt(7)).toMatchObject({ code: "RATE_LIMITED", retryAfterMs: 100 })
        expect(verify).toHaveBeenCalledTimes(7)
        // The budget refills continuously: a tenth of a second frees one token
        now += 100
        expect((await attempt(8)).code).toBe("INVALID_PROOF")
        expect(verify).toHaveBeenCalledTimes(8)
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
