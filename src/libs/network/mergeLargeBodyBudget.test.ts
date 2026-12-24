/**
 * Enforces normalized large-body caller keys, pre-read merge byte budgeting on
 * large bodies, merge byte budgeting on mismatched body hashes, and merge byte
 * budgeting in the HTTP mempool handler.
 */

import { afterAll, beforeEach, describe, expect, it, mock, setSystemTime, spyOn } from "bun:test"
import forge from "node-forge"
import { mockCore } from "src/utilities/testSupport/coreMocks"

const PUBLIC_MAX = 4096
const PEER_MAX = 8192
process.env.RPC_MAX_BODY_BYTES = String(PUBLIC_MAX)
process.env.RPC_PEER_MAX_BODY_BYTES = String(PEER_MAX)

const pair = forge.pki.ed25519.generateKeyPair()
const PUBKEY_LOWER = Buffer.from(pair.publicKey).toString("hex").toLowerCase()
const PUBKEY_UPPER = PUBKEY_LOWER.toUpperCase()
const SENDER_LOWER = "0x" + PUBKEY_LOWER
const SENDER_UPPER = "0x" + PUBKEY_UPPER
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
        getInstance: () => ({
            verify: verifyEd25519,
            verifyUnlessBusy: verifyEd25519,
        }),
    },
}))

const forks = await import("src/forks")
mock.module("src/forks", () => ({ ...forks, isForkActive: () => true }))

const staked = new Set<string>([SENDER_LOWER])
mock.module("src/libs/consensus/stakedSet", () => ({
    getStakedSet: async () => staked,
    getStakedSetHeight: () => 0,
    isStaked: async (key: string) => staked.has(key.toLowerCase()),
    isSelfStaked: async () => false,
    onSelfStakeChange: () => () => undefined,
    invalidateStakedSet: () => undefined,
    __resetStakedSet: () => undefined,
}))

let holdReceive: (() => Promise<void>) | null = null
const receivedBatches: unknown[][] = []
mock.module("src/libs/blockchain/mempool", () => ({
    __esModule: true,
    default: {
        receive: async (txs: unknown[]) => {
            if (holdReceive) await holdReceive()
            receivedBatches.push(txs)
            return { success: true, mempool: [{ hash: "0xreply" }] }
        },
        count: async () => 0,
    },
}))

const peerlistMerge = await import("src/libs/consensus/v2/routines/peerlistMerge")
mock.module("src/libs/consensus/v2/routines/peerlistMerge", () => ({
    ...peerlistMerge,
    contributePeerlist: async () => undefined,
    localPeerlistContribution: async () => [],
}))

const { Config } = await import("src/config")
expect(Config.getInstance().server.rpcMaxBodyBytes).toBe(PUBLIC_MAX)
expect(Config.getInstance().server.rpcPeerMaxBodyBytes).toBe(PEER_MAX)

const { BunServer } = await import("./bunServer")
BunServer.prototype.start = function () {
    return null as any
}

const { serverRpcBun } = await import("./server_rpc")
const { bodyBoundAuthHeaders, BODY_HASH_HEADER, RPC_METHOD_HEADER } = await import(
    "./peerHttpAuth"
)
const { __resetMergeBudget, reserveMergeBytes } = await import("./mergeBudget")
const { __resetMempoolLimits, __setMempoolLimits } = await import(
    "src/libs/blockchain/mempoolLimits"
)
const { MERGE_BYTES_BURST } = await import("src/utilities/constants")

const server: any = await serverRpcBun()
const fakeServer = { requestIP: () => ({ address: "198.51.100.7" }) }
server.server = fakeServer

const signAsSender = async (message: Uint8Array) =>
    new Uint8Array(
        forge.pki.ed25519.sign({
            message: Buffer.from(message),
            privateKey: pair.privateKey,
        }),
    )

function makeLargeMerge(targetBytes: number): string {
    const base = JSON.stringify({
        method: "mempool",
        params: [{ txs: [{ hash: "0x1", pad: "" }], peerlist: [], blockRef: 1 }],
    })
    const padLen = Math.max(0, targetBytes - Buffer.byteLength(base))
    return JSON.stringify({
        method: "mempool",
        params: [
            {
                txs: [{ hash: "0x1", pad: "x".repeat(padLen) }],
                peerlist: [],
                blockRef: 1,
            },
        ],
    })
}

async function signedHeaders(
    body: string,
    options: { identity?: string; signedBody?: string } = {},
): Promise<Record<string, string>> {
    return bodyBoundAuthHeaders({
        genesisHash: OUR_GENESIS,
        identity: options.identity ?? `ed25519:${SENDER_LOWER}`,
        body: options.signedBody ?? body,
        sign: signAsSender,
        audience: OUR_NODE,
        method: "mempool",
    })
}

async function deliver(
    body: string,
    length: number,
    headers: Record<string, string>,
): Promise<{ res: Response; bodyRead: boolean }> {
    const req = new Request("http://node/", {
        method: "POST",
        body,
        headers: {
            "Content-Type": "application/json",
            "Content-Length": String(length),
            ...headers,
        },
    })
    const arrayBufferSpy = spyOn(req, "arrayBuffer")
    const textSpy = spyOn(req, "text")
    const jsonSpy = spyOn(req, "json")
    const res = (await (server as any).handleRequest(req, fakeServer)) as Response
    const bodyRead =
        req.bodyUsed ||
        arrayBufferSpy.mock.calls.length > 0 ||
        textSpy.mock.calls.length > 0 ||
        jsonSpy.mock.calls.length > 0
    return { res, bodyRead }
}

const FIXED_NOW = Date.now()

beforeEach(() => {
    setSystemTime(new Date(FIXED_NOW))
    __resetMergeBudget()
    __resetMempoolLimits()
    receivedBatches.length = 0
    holdReceive = null
})

afterAll(() => {
    setSystemTime()
})

describe("HTTP mempool large-body slots and merge byte budget", () => {
    it("holds one validator to one large-body slot across key case variants", async () => {
        let releaseFirst!: () => void
        let enteredFirst!: () => void
        const firstEntered = new Promise<void>(resolve => {
            enteredFirst = resolve
        })
        const firstGate = new Promise<void>(resolve => {
            releaseFirst = resolve
        })
        let heldFirst = false
        holdReceive = async () => {
            if (heldFirst) return
            heldFirst = true
            enteredFirst()
            await firstGate
        }

        const body = makeLargeMerge(6000)
        const firstHeaders = await signedHeaders(body, {
            identity: `ed25519:${SENDER_LOWER}`,
        })
        const secondHeaders = await signedHeaders(body, {
            identity: `ed25519:${SENDER_UPPER}`,
        })

        const firstPromise = deliver(body, Buffer.byteLength(body), firstHeaders)
        await firstEntered

        try {
            const second = await deliver(
                body,
                Buffer.byteLength(body),
                secondHeaders,
            )
            expect(second.res.status).toBe(429)
            expect(second.bodyRead).toBe(false)
        } finally {
            releaseFirst()
            const first = await firstPromise
            expect(first.res.status).toBe(200)
        }
        expect(receivedBatches).toHaveLength(1)
    })

    it("refuses a large merge over budget before reading the body", async () => {
        expect(reserveMergeBytes(SENDER_LOWER, MERGE_BYTES_BURST - 4096)).toBeNull()

        const body = makeLargeMerge(6000)
        const headers = await signedHeaders(body)

        const { res, bodyRead } = await deliver(
            body,
            Buffer.byteLength(body),
            headers,
        )
        expect(res.status).toBe(429)
        expect(bodyRead).toBe(false)
        expect(receivedBatches).toHaveLength(0)
    })

    it("charges merge bytes even when the request body does not match body-hash", async () => {
        expect(reserveMergeBytes(SENDER_LOWER, MERGE_BYTES_BURST - 10_000)).toBeNull()

        const body = makeLargeMerge(6000)
        const mismatched = await signedHeaders(body, { signedBody: body + "!" })
        const first = await deliver(body, Buffer.byteLength(body), mismatched)
        expect(first.res.status).toBe(401)
        expect(mismatched[BODY_HASH_HEADER]).toBeDefined()
        expect(mismatched[RPC_METHOD_HEADER]).toBe("mempool")

        const secondHeaders = await signedHeaders(body)
        const second = await deliver(
            body,
            Buffer.byteLength(body),
            secondHeaders,
        )
        expect(second.res.status).toBe(429)
        expect(second.bodyRead).toBe(false)
    })

    it("charges merge bytes in the HTTP merge handler before shape rejection", async () => {
        __setMempoolLimits({ maxTxs: 5 })
        const body = JSON.stringify({
            method: "mempool",
            params: [
                {
                    txs: Array.from({ length: 6 }, (_, i) => ({ hash: `0x${i}` })),
                    peerlist: [],
                    blockRef: 1,
                },
            ],
        })
        const len = Buffer.byteLength(body)
        expect(len).toBeLessThanOrEqual(PUBLIC_MAX)
        expect(reserveMergeBytes(SENDER_LOWER, MERGE_BYTES_BURST - len)).toBeNull()

        const first = await deliver(body, len, await signedHeaders(body))
        expect(first.res.status).toBe(200)
        expect((await first.res.json()).result).toBe(400)

        const second = await deliver(body, len, await signedHeaders(body))
        expect(second.res.status).toBe(200)
        expect((await second.res.json()).result).toBe(429)
    })

    it("serves normal large and small merges without double-charging the budget", async () => {
        const largeBody = makeLargeMerge(6000)
        const largeLen = Buffer.byteLength(largeBody)
        expect(
            reserveMergeBytes(SENDER_LOWER, MERGE_BYTES_BURST - largeLen * 2),
        ).toBeNull()

        const first = await deliver(largeBody, largeLen, await signedHeaders(largeBody))
        expect(first.res.status).toBe(200)
        expect((await first.res.json()).result).toBe(200)

        const second = await deliver(largeBody, largeLen, await signedHeaders(largeBody))
        expect(second.res.status).toBe(200)
        expect((await second.res.json()).result).toBe(200)
        expect(receivedBatches).toHaveLength(2)

        const third = await deliver(
            largeBody,
            largeLen,
            await signedHeaders(largeBody),
        )
        expect(third.res.status).toBe(429)
        expect(third.bodyRead).toBe(false)

        __resetMergeBudget()
        const smallBody = JSON.stringify({
            method: "mempool",
            params: [{ txs: [{ hash: "0x2" }], peerlist: [], blockRef: 2 }],
        })
        const small = await deliver(
            smallBody,
            Buffer.byteLength(smallBody),
            await signedHeaders(smallBody),
        )
        expect(small.res.status).toBe(200)
        expect((await small.res.json()).result).toBe(200)
        expect(receivedBatches).toHaveLength(3)
    })
})
