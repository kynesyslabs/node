/**
 * HTTP seat-intake `local` exemption: a request arriving from loopback behind
 * a same-host reverse proxy (carrying proxy headers like X-Forwarded-For) must
 * NOT bypass the seat intake budget, nor does a request signed with another
 * staked validator's key or a timestamp-only SDK header set; a plain loopback
 * operator request and a body-bound, audience-bound request signed with this
 * node's own key or the sudo key do.
 */

import { beforeEach, describe, expect, it, mock } from "bun:test"
import forge from "node-forge"
import { mockCore } from "src/utilities/testSupport/coreMocks"

const pair = forge.pki.ed25519.generateKeyPair()
const PUBKEY = Buffer.from(pair.publicKey).toString("hex")
const SENDER = "0x" + PUBKEY
const IDENTITY = "ed25519:" + SENDER
const OUR_GENESIS = "d5".repeat(32)
const OUR_NODE = "07".repeat(32)

const sharedState: Record<string, any> = {
    signingAlgorithm: "ed25519",
    lastBlockNumber: 10,
    keypair: { publicKey: new Uint8Array(32).fill(7) },
    publicKeyHex: OUR_NODE,
    genesisSudoPubkey: "",
    connectionString: "http://us:53550",
    genesisBlockHash: OUR_GENESIS,
    serverPort: 0,
    rateLimitConfig: {
        enabled: true,
        defaultLimit: { maxRequests: 10_000, windowMs: 60_000 },
        blockDurationMs: 60_000,
        whitelistedIPs: [],
        whitelistedKeys: [],
        methodLimits: {},
        txPerBlock: 1_000,
    },
}

mockCore(sharedState, { asInstance: true })

mock.module("src/model/datasource", () => ({
    __esModule: true,
    dataSource: {},
    default: {
        getInstance: async () => {
            throw new Error("no database in this test")
        },
    },
}))

const verifyEd25519 = async (signed: any) =>
    forge.pki.ed25519.verify({
        message: Buffer.from(signed.message),
        signature: Buffer.from(signed.signature) as any,
        publicKey: Buffer.from(signed.publicKey) as any,
    })
mock.module("src/libs/blockchain/validation/txValidatorPool", () => ({
    __esModule: true,
    default: {
        getInstance: () => ({ verify: verifyEd25519, verifyUnlessBusy: verifyEd25519 }),
    },
}))

const forks = await import("src/forks")
mock.module("src/forks", () => ({ ...forks, isForkActive: () => true }))

const staked = new Set<string>()
mock.module("src/libs/consensus/stakedSet", () => ({
    getStakedSet: async () => staked,
    getStakedSetHeight: () => 0,
    isStaked: async (key: string) => staked.has(key.toLowerCase()),
    isSelfStaked: async () => false,
    onSelfStakeChange: () => () => undefined,
    invalidateStakedSet: () => undefined,
    __resetStakedSet: () => undefined,
}))

const {
    resetSeatAdmissionForTesting,
    seatIntakeRefusal,
    SEAT_INTAKE_BURST,
    SEAT_INTAKE_BUSY,
} = await import("src/features/staking/seatAdmission")

const FIXED_NOW = 1_700_000_000_000
const dispatched: { local: boolean; refusal: string | null }[] = []

const rpcDispatch = await import("./rpcDispatch")
mock.module("./rpcDispatch", () => ({
    ...rpcDispatch,
    processPayload: async (_payload: any, _sender: string, _clientIP: string, local: boolean = false) => {
        const refusal = seatIntakeRefusal(FIXED_NOW, local)
        dispatched.push({ local, refusal })
        return { result: 200, response: refusal ?? "ok", require_reply: false, extra: null }
    },
}))

const { BunServer } = await import("./bunServer")
BunServer.prototype.start = function () {
    return null as any
}

const { serverRpcBun } = await import("./server_rpc")
const Hashing = (await import("src/libs/crypto/hashing")).default
const { bodyBoundAuthHeaders } = await import("./peerHttpAuth")
const { RateLimiter } = await import("./middleware/rateLimiter")

const server: any = await serverRpcBun()
let arrivesFrom = "127.0.0.1"
const fakeServer = { requestIP: () => ({ address: arrivesFrom }) }
server.server = fakeServer

const BODY = JSON.stringify({ method: "nodeCall", params: [{ message: "getLastBlockNumber" }] })

async function post(from: string, headers: Record<string, string> = {}) {
    arrivesFrom = from
    const req = new Request("http://node/", {
        method: "POST",
        body: BODY,
        headers: {
            "Content-Type": "application/json",
            "Content-Length": String(Buffer.byteLength(BODY)),
            ...headers,
        },
    })
    return (server as any).handleRequest(req, fakeServer) as Promise<Response>
}

function signedHeaders(nonce: number): Record<string, string> {
    const timestamp = String(Date.now() + nonce)
    const signature = Buffer.from(
        forge.pki.ed25519.sign({
            message: Buffer.from(Hashing.sha256(`${IDENTITY}:${timestamp}`)),
            privateKey: pair.privateKey,
        }),
    ).toString("hex")
    return { identity: IDENTITY, signature, timestamp }
}

async function boundHeaders(audience?: string): Promise<Record<string, string>> {
    return bodyBoundAuthHeaders({
        genesisHash: OUR_GENESIS,
        identity: IDENTITY,
        body: BODY,
        audience,
        sign: async message =>
            new Uint8Array(
                forge.pki.ed25519.sign({
                    message: Buffer.from(message),
                    privateKey: pair.privateKey,
                }),
            ),
    })
}

beforeEach(async () => {
    dispatched.length = 0
    staked.clear()
    resetSeatAdmissionForTesting()
    await RateLimiter.getInstance().refreshValidatorKeys()
})

describe("HTTP seat-intake local exemption", () => {
    it("takes a token from the intake budget for a 127.0.0.1 request carrying X-Forwarded-For", async () => {
        for (let i = 0; i < SEAT_INTAKE_BURST; i++) {
            const res = await post("127.0.0.1", { "X-Forwarded-For": "203.0.113.5" })
            expect(res.status).toBe(200)
            expect(dispatched.at(-1)).toEqual({ local: false, refusal: null })
        }

        const exhausted = await post("127.0.0.1", { "X-Forwarded-For": "203.0.113.5" })
        expect(exhausted.status).toBe(200)
        expect(dispatched.at(-1)).toEqual({ local: false, refusal: SEAT_INTAKE_BUSY })
    })

    it("does not take a token for a plain loopback operator request", async () => {
        // Exhaust the budget first, then verify a plain loopback call still bypasses it
        // and does not consume any token.
        for (let i = 0; i < SEAT_INTAKE_BURST; i++) {
            expect(seatIntakeRefusal(FIXED_NOW, false)).toBeNull()
        }
        expect(seatIntakeRefusal(FIXED_NOW, false)).toBe(SEAT_INTAKE_BUSY)

        const res = await post("127.0.0.1")
        expect(res.status).toBe(200)
        expect(dispatched.at(-1)).toEqual({ local: true, refusal: null })
    })

    it("takes a token for a verified staked validator key that is not this node's", async () => {
        staked.add(SENDER.toLowerCase())
        await RateLimiter.getInstance().refreshValidatorKeys()
        expect(RateLimiter.getInstance().isTrustedPeerKey(SENDER)).toBe(true)

        for (let i = 0; i < SEAT_INTAKE_BURST; i++) {
            const res = await post("198.51.100.7", signedHeaders(i + 1))
            expect(res.status).toBe(200)
            expect(dispatched.at(-1)).toEqual({ local: false, refusal: null })
        }

        const exhausted = await post("198.51.100.7", await boundHeaders(sharedState.publicKeyHex))
        expect(exhausted.status).toBe(200)
        expect(dispatched.at(-1)).toEqual({ local: false, refusal: SEAT_INTAKE_BUSY })
    })

    for (const [who, field] of [
        ["this node's own key", "publicKeyHex"],
        ["the sudo key", "genesisSudoPubkey"],
    ] as const) {
        it(`does not take a token for a body-bound audience-bound request signed with ${who}`, async () => {
            const before = sharedState[field]
            sharedState[field] = SENDER
            try {
                for (let i = 0; i < SEAT_INTAKE_BURST; i++) {
                    expect(seatIntakeRefusal(FIXED_NOW, false)).toBeNull()
                }
                expect(seatIntakeRefusal(FIXED_NOW, false)).toBe(SEAT_INTAKE_BUSY)

                // Works from a public IP and behind a same-host proxy header.
                const firstHeaders = await boundHeaders(sharedState.publicKeyHex)
                const fromPublic = await post("198.51.100.7", firstHeaders)
                expect(fromPublic.status).toBe(200)
                expect(dispatched.at(-1)).toEqual({ local: true, refusal: null })

                // The claimed body-bound headers are accepted only once.
                const countBeforeRepeat = dispatched.length
                const repeated = await post("198.51.100.7", firstHeaders)
                expect(repeated.status).toBe(401)
                expect(dispatched.length).toBe(countBeforeRepeat)

                const behindProxy = await post("127.0.0.1", {
                    "X-Forwarded-For": "198.51.100.7",
                    ...(await boundHeaders(sharedState.publicKeyHex)),
                })
                expect(behindProxy.status).toBe(200)
                expect(dispatched.at(-1)).toEqual({ local: true, refusal: null })
            } finally {
                sharedState[field] = before
            }
        })

        it(`takes a token for timestamp-only SDK headers signed with ${who}`, async () => {
            const before = sharedState[field]
            sharedState[field] = SENDER
            try {
                for (let i = 0; i < SEAT_INTAKE_BURST; i++) {
                    const res = await post("198.51.100.7", signedHeaders(i + 1))
                    expect(res.status).toBe(200)
                    expect(dispatched.at(-1)).toEqual({ local: false, refusal: null })
                }

                const exhausted = await post("198.51.100.7", signedHeaders(SEAT_INTAKE_BURST + 1))
                expect(exhausted.status).toBe(200)
                expect(dispatched.at(-1)).toEqual({ local: false, refusal: SEAT_INTAKE_BUSY })

                const behindProxy = await post("127.0.0.1", {
                    "X-Forwarded-For": "198.51.100.7",
                    ...signedHeaders(SEAT_INTAKE_BURST + 2),
                })
                expect(behindProxy.status).toBe(200)
                expect(dispatched.at(-1)).toEqual({ local: false, refusal: SEAT_INTAKE_BUSY })
            } finally {
                sharedState[field] = before
            }
        })

        it(`takes a token for a body-bound request without an audience signed with ${who}`, async () => {
            const before = sharedState[field]
            sharedState[field] = SENDER
            try {
                for (let i = 0; i < SEAT_INTAKE_BURST; i++) {
                    expect(seatIntakeRefusal(FIXED_NOW, false)).toBeNull()
                }
                expect(seatIntakeRefusal(FIXED_NOW, false)).toBe(SEAT_INTAKE_BUSY)

                const noAudience = await post("198.51.100.7", await boundHeaders())
                expect(noAudience.status).toBe(200)
                expect(dispatched.at(-1)).toEqual({ local: false, refusal: SEAT_INTAKE_BUSY })

                const countBeforeOther = dispatched.length
                const otherNode = await post("198.51.100.7", await boundHeaders("aa".repeat(32)))
                expect(otherNode.status).toBe(401)
                expect(dispatched.length).toBe(countBeforeOther)
            } finally {
                sharedState[field] = before
            }
        })
    }
})
