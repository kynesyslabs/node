/**
 * A connection is bound to an identity only by a verified auth block, and
 * every message that acts on a sender is verified on its own. A forged block
 * must not leave an identity behind for later auth-less messages to inherit.
 */

import { beforeEach, describe, expect, it, jest, spyOn } from "bun:test"
import { EventEmitter } from "events"
import forge from "node-forge"

jest.mock("src/utilities/logger", () => ({
    __esModule: true,
    default: {
        debug: jest.fn(),
        info: jest.fn(),
        warn: jest.fn(),
        warning: jest.fn(),
        error: jest.fn(),
        only: jest.fn(),
        custom: jest.fn(),
    },
}))
const SELF = "0x" + "5e".repeat(32)
jest.mock("src/utilities/sharedState", () => ({
    getSharedState: {
        omniConfig: {
            rateLimit: {
                enabled: true,
                maxRequestsPerDayPerIP: 1,
                maxRequestsPerSecondPerIP: 100,
                maxRequestsPerSecondPerIdentity: 100,
                maxConnectionsPerIP: 100,
                windowMs: 1_000,
                entryTTL: 60_000,
                cleanupInterval: 60_000,
            },
        },
        genesisBlockHash: "d5".repeat(32),
        publicKeyHex: SELF,
        getConnectionString: async () => "",
        version: "test",
        getInfo: async () => ({}),
    },
}))

const consensusCalls: { sender: string; payload: any }[] = []
jest.mock("src/libs/network/manageConsensusRoutines", () => ({
    __esModule: true,
    default: async (sender: string, payload: any) => {
        consensusCalls.push({ sender, payload })
        return { result: 200, response: "ok", require_reply: false, extra: null }
    },
}))
const senderCalls: { kind: string; sender: string; arg: any }[] = []
jest.mock("src/libs/network/endpointHandlers", () => ({
    __esModule: true,
    default: {
        handleMempool: async (arg: any, sender: string) => {
            senderCalls.push({ kind: "mempool", sender, arg })
            return { result: 200, response: "ok", requireReply: false, extra: null }
        },
    },
}))
jest.mock("src/libs/network/manageHelloPeer", () => ({
    manageHelloPeer: async (arg: any, sender: string) => {
        senderCalls.push({ kind: "hello_peer", sender, arg })
        return { result: 200, response: "ok", require_reply: false, extra: null }
    },
}))
jest.mock("src/libs/network/manageGCRRoutines", () => ({
    __esModule: true,
    default: async (sender: string, arg: any) => {
        senderCalls.push({ kind: "gcr_routine", sender, arg })
        return { result: 200, response: "ok", require_reply: false, extra: null }
    },
}))
const nodeCalls: any[] = []
jest.mock("src/libs/network/manageNodeCall", () => ({
    manageNodeCall: async (content: any) => {
        nodeCalls.push(content)
        return { result: 200, response: 1, require_reply: false, extra: null }
    },
}))
const validators = new Set<string>()
jest.mock("src/libs/consensus/mergePeerEligibility", () => ({
    isMergePeerEligible: async (identity: string) => validators.has(identity),
}))

const { RateLimiter } = await import("./ratelimit/RateLimiter")
const { omniAuthFailures } = await import("./transport/authFailures")
const { PeerConnection } = await import("./transport/PeerConnection")
const { InboundConnection } = await import("./server/InboundConnection")
const { MessageFramer } = await import("./transport/MessageFramer")
const { encodeNodeCallRequest, decodeNodeCallResponse } = await import(
    "./serialization/control"
)
const { encodeProposeBlockHashRequest } = await import(
    "./serialization/consensus"
)
const { SignatureAlgorithm, SignatureMode } = await import("./auth/types")
const { SignatureVerifier } = await import("./auth/verifier")
const { timestampedSignedData } = await import("./auth/signedData")
const { OmniOpcode } = await import("./protocol/opcodes")
const { PREAUTH_MAX_PAYLOAD_SIZE, UNSIGNED_NODE_CALL_MAX_PAYLOAD_SIZE } = await import("./constants")
const { nodeCallBudget } = await import("./transport/nodeCallBudget")
PeerConnection.validatorLookup = async identity => validators.has(identity)

type Keys = { publicKey: Buffer; privateKey: Buffer }

const newKeys = (): Keys => {
    const pair = forge.pki.ed25519.generateKeyPair()
    return {
        publicKey: Buffer.from(pair.publicKey),
        privateKey: Buffer.from(pair.privateKey),
    }
}
const idOf = (keys: Keys) => "0x" + keys.publicKey.toString("hex")

let sequence = 100

/** Signs the way PeerConnection.sendAuthenticated does. */
function frame(
    opcode: number,
    payload: Buffer,
    sign?: { claims: Keys; signer: Keys; recipient?: string },
): Buffer {
    const seq = sequence++
    const header = { version: 1, opcode, sequence: seq, payloadLength: payload.length }
    if (!sign) return MessageFramer.encodeMessage(header, payload)

    const timestamp = Date.now()
    const data = timestampedSignedData("d5".repeat(32), sign.recipient ?? SELF, header.opcode, seq, timestamp, payload)
    const signature = forge.pki.ed25519.sign({
        message: data,
        privateKey: sign.signer.privateKey as forge.pki.ed25519.NativeBuffer,
    })
    return MessageFramer.encodeMessage(header, payload, {
        algorithm: SignatureAlgorithm.ED25519,
        signatureMode: SignatureMode.SIGN_TIMESTAMPED_PAYLOAD_HASH,
        timestamp,
        identity: sign.claims.publicKey,
        signature: Buffer.from(signature),
    })
}

class FakeSocket extends EventEmitter {
    remoteAddress = "10.0.0.9"
    remotePort = 40000
    writable = true
    written: Buffer[] = []
    ended = false
    setNoDelay() {}
    setKeepAlive() {}
    write(buf: Buffer, cb?: (e?: Error) => void) {
        this.written.push(buf)
        cb?.()
        return true
    }
    end() {
        this.ended = true
        setImmediate(() => this.emit("close"))
    }
    destroy() {
        this.emit("close")
    }
}

/**
 * Feeds bytes in and returns the decoded nodeCall status of the next
 * response, or null when nothing is answered.
 */
async function exchange(socket: FakeSocket, bytes: Buffer): Promise<number | null> {
    const before = socket.written.length
    socket.emit("data", bytes)
    for (let i = 0; i < 100 && socket.written.length === before; i++) {
        await new Promise(r => setTimeout(r, 5))
    }
    if (socket.written.length === before) return null
    const framer = new MessageFramer()
    framer.addData(socket.written[before])
    const message = framer.extractMessage()!
    return decodeNodeCallResponse(message.payload as Buffer).status
}

const greenlight = (blockRef = 7) =>
    encodeNodeCallRequest({
        method: "consensus_routine",
        params: [{ method: "greenlight", params: [blockRef, Date.now(), 1] }],
    })

beforeEach(() => {
    consensusCalls.length = 0
    senderCalls.length = 0
    nodeCalls.length = 0
    validators.clear()
    nodeCallBudget.reset()
})

const connections: { name: string; make: (s: FakeSocket) => any; identity: (c: any) => string | null; pending: (c: any) => boolean; readsAfterClose: boolean }[] = [
    {
        name: "PeerConnection",
        make: socket => new PeerConnection("pending:test", "", socket as any),
        identity: c => (c.peerIdentity.startsWith("pending:") ? null : c.peerIdentity),
        pending: c => c.getState() === 3,
        readsAfterClose: false,
    },
    {
        name: "InboundConnection",
        make: socket => {
            const c = new InboundConnection(socket as any, "conn-1", {
                authTimeout: 60_000,
                connectionTimeout: 60_000,
            })
            c.start()
            return c
        },
        identity: c => c.getPeerIdentity(),
        pending: c => c.getState() === "PENDING_AUTH",
        readsAfterClose: true,
    },
]

it("answers the first signed request when a rerouted reply follows in the same read", async () => {
    const peer = newKeys()
    const socket = new FakeSocket()
    const limiter = new RateLimiter()
    limiter.checkIPRequest(socket.remoteAddress)
    const checkIP = spyOn(limiter, "checkIPRequest")
    const conn = new PeerConnection("pending:test", "", socket as any, limiter)
    const request = frame(OmniOpcode.NODE_CALL, greenlight(), { claims: peer, signer: peer })
    const reply = frame(0xff, Buffer.from("late"))
    let release!: (eligible: boolean) => void
    const eligibility = new Promise<boolean>(resolve => { release = resolve })
    const lookup = spyOn(PeerConnection, "validatorLookup").mockReturnValue(eligibility)
    const failure = spyOn(omniAuthFailures, "note")
    const parse = spyOn(JSON, "parse")
    try {
        const response = exchange(socket, Buffer.concat([request, reply]))
        expect(lookup).toHaveBeenCalledWith(idOf(peer))
        expect(conn.hasPendingWork()).toBe(true)
        expect(parse).not.toHaveBeenCalledWith("late")
        expect(checkIP).toHaveBeenCalledTimes(1)
        expect(failure).not.toHaveBeenCalled()
        expect(socket.ended).toBe(false)
        expect(socket.written).toHaveLength(0)

        release(true)
        expect(await response).toBe(200)
        expect(conn.hasPendingWork()).toBe(false)
        expect(socket.ended).toBe(false)
        expect(conn.isReady()).toBe(true)
        expect(conn["failedAuth"]).toBe(0)
        expect(consensusCalls).toEqual([{ sender: idOf(peer), payload: expect.anything() }])
    } finally {
        release(false)
        parse.mockRestore()
        failure.mockRestore()
        lookup.mockRestore()
        checkIP.mockRestore()
        limiter.stop()
        await conn.close()
    }
})

for (const kind of connections) {
    describe(`${kind.name} identity binding`, () => {
        it("closes on an unsigned NODE_CALL frame above its cap", () => {
            const socket = new FakeSocket()
            kind.make(socket)
            socket.emit("data", frame(OmniOpcode.NODE_CALL, Buffer.alloc(UNSIGNED_NODE_CALL_MAX_PAYLOAD_SIZE + 1)))
            expect(socket.ended).toBe(true)
        })

        for (const eligible of [true, false]) it(`accepts a base-style 1 MiB signed mempool merge with local eligibility ${eligible}`, async () => {
            const keys = newKeys()
            if (eligible) validators.add(idOf(keys))
            const socket = new FakeSocket()
            const conn = kind.make(socket)
            const payload = encodeNodeCallRequest({
                method: "mempool",
                params: [{ data: { blob: "x".repeat(1024 * 1024) } }],
            })
            const status = await exchange(socket, frame(OmniOpcode.NODE_CALL, payload, { claims: keys, signer: keys }))
            expect(status).toBe(200)
            expect(kind.identity(conn)).toBe(idOf(keys))
            expect(senderCalls).toEqual([{ kind: "mempool", sender: idOf(keys), arg: expect.anything() }])
            expect(socket.ended).toBe(false)
        })

        it("budgets 4 MiB auth-flagged frames at the header and replies busy without verifying a later frame", async () => {
            const keys = newKeys()
            const payload = Buffer.alloc(PREAUTH_MAX_PAYLOAD_SIZE)
            const bytes = MessageFramer.encodeMessage(
                { version: 1, opcode: OmniOpcode.NODE_CALL, sequence: sequence++, payloadLength: payload.length },
                payload,
                {
                    algorithm: SignatureAlgorithm.ED25519,
                    signatureMode: SignatureMode.SIGN_TIMESTAMPED_PAYLOAD_HASH,
                    timestamp: Date.now(),
                    identity: keys.publicKey,
                    signature: Buffer.alloc(64),
                },
            )
            const admission = jest.spyOn(nodeCallBudget, "accept")
            const verify = jest.spyOn(SignatureVerifier, "verify")
            try {
                const first = new FakeSocket()
                kind.make(first)
                first.emit("data", bytes.subarray(0, 16))
                expect(admission).toHaveBeenCalledWith(first.remoteAddress, expect.anything(), PREAUTH_MAX_PAYLOAD_SIZE)
                expect(verify).not.toHaveBeenCalled()
                expect(await exchange(first, bytes.subarray(16))).not.toBe(200)

                const second = new FakeSocket()
                kind.make(second)
                expect(await exchange(second, bytes)).not.toBe(200)
                expect(verify).toHaveBeenCalledTimes(2)

                const rejected = new FakeSocket()
                kind.make(rejected)
                await exchange(rejected, bytes)
                const reply = new MessageFramer()
                reply.addData(rejected.written.at(-1)!)
                const refusal = JSON.parse(reply.extractMessage()!.payload.toString())
                expect(refusal.code).toBe(0xf429)
                expect(refusal.retryAfterMs).toBeGreaterThan(4_000)
                expect(refusal.retryAfterMs).toBeLessThan(6_000)
                expect(verify).toHaveBeenCalledTimes(2)
                expect(admission).toHaveBeenCalledTimes(3)
            } finally {
                admission.mockRestore()
                verify.mockRestore()
            }
        })

        for (const signature of ["garbage", "throwaway"] as const) {
            it(`handles a large auth-flagged NODE_CALL with a ${signature} signature`, async () => {
                const keys = newKeys()
                const other = newKeys()
                const socket = new FakeSocket()
                const conn = kind.make(socket)
                const authenticated = jest.fn()
                const admission = jest.spyOn(nodeCallBudget, "accept")
                conn.on("authenticated", authenticated)
                const payload = encodeNodeCallRequest({
                    method: "mempool",
                    params: [{ data: { blob: "x".repeat(1024 * 1024) } }],
                })
                const bytes = frame(OmniOpcode.NODE_CALL, payload, {
                    claims: keys,
                    signer: signature === "garbage" ? other : keys,
                })
                socket.emit("data", bytes.subarray(0, 16))
                expect(socket.ended).toBe(false)
                socket.emit("data", bytes.subarray(16))
                for (let i = 0; i < 100 && socket.written.length === 0; i++) await new Promise(r => setTimeout(r, 5))
                expect(socket.written).toHaveLength(1)
                expect(nodeCalls).toHaveLength(0)
                expect(senderCalls).toHaveLength(signature === "garbage" ? 0 : 1)
                if (signature === "garbage") expect(authenticated).not.toHaveBeenCalled()
                expect(admission).toHaveBeenCalledWith(socket.remoteAddress, expect.anything(), payload.length)
                admission.mockRestore()
            })
        }

        it("keeps a forged auth block from naming X, and X is not adopted", async () => {
            const victim = newKeys()
            const attacker = newKeys()
            const socket = new FakeSocket()
            const conn = kind.make(socket)
            const authenticated = jest.fn()
            conn.on("authenticated", authenticated)

            // Claims to be the victim, signed with another key.
            await exchange(
                socket,
                frame(OmniOpcode.NODE_CALL, greenlight(), {
                    claims: victim,
                    signer: attacker,
                }),
            ).catch(() => undefined)

            expect(authenticated).not.toHaveBeenCalled()
            expect(kind.identity(conn)).not.toBe(idOf(victim))
            expect(socket.ended).toBe(true)

            // The follow-up without auth must not arrive as the victim: it is
            // either dropped with the closed connection or refused.
            const status = await exchange(socket, frame(OmniOpcode.NODE_CALL, greenlight()))
            expect(status).toBe(kind.readsAfterClose ? 401 : null)
            expect(consensusCalls).toHaveLength(0)
            expect(kind.identity(conn)).not.toBe(idOf(victim))
        })

        it("adopts the identity once the signature verifies", async () => {
            const peer = newKeys()
            const socket = new FakeSocket()
            const conn = kind.make(socket)
            const authenticated = jest.fn()
            conn.on("authenticated", authenticated)

            const status = await exchange(
                socket,
                frame(OmniOpcode.NODE_CALL, greenlight(), { claims: peer, signer: peer }),
            )

            expect(status).toBe(200)
            expect(authenticated).toHaveBeenCalledWith(idOf(peer))
            expect(consensusCalls).toEqual([
                { sender: idOf(peer), payload: expect.anything() },
            ])
        })

        it("does not adopt a sender's identity from a frame it signed for another node", async () => {
            // The node the sender talked to replays the frame to us.
            const validator = newKeys()
            const socket = new FakeSocket()
            const conn = kind.make(socket)
            const authenticated = jest.fn()
            conn.on("authenticated", authenticated)

            const status = await exchange(
                socket,
                frame(OmniOpcode.NODE_CALL, greenlight(), {
                    claims: validator,
                    signer: validator,
                    recipient: "0x" + "0f".repeat(32),
                }),
            ).catch(() => undefined)

            expect(status).not.toBe(200)
            expect(authenticated).not.toHaveBeenCalled()
            expect(kind.identity(conn)).not.toBe(idOf(validator))
            expect(consensusCalls).toHaveLength(0)
        })

        it("still verifies each sender-bound message on its own after authentication", async () => {
            const peer = newKeys()
            const socket = new FakeSocket()
            const conn = kind.make(socket)
            await exchange(
                socket,
                frame(OmniOpcode.NODE_CALL, greenlight(), { claims: peer, signer: peer }),
            )
            consensusCalls.length = 0

            const status = await exchange(socket, frame(OmniOpcode.NODE_CALL, greenlight()))

            expect(status).toBe(401)
            expect(consensusCalls).toHaveLength(0)
            expect(kind.pending(conn)).toBe(false)
        })

        it("answers an auth-required opcode sent without a block with an error, and keeps the connection", async () => {
            const socket = new FakeSocket()
            const conn = kind.make(socket)

            const before = socket.written.length
            socket.emit(
                "data",
                frame(
                    OmniOpcode.PROPOSE_BLOCK_HASH,
                    encodeProposeBlockHashRequest({
                        blockHash: "ab".repeat(32),
                        validationData: {},
                        proposer: "",
                    }),
                ),
            )
            for (let i = 0; i < 100 && socket.written.length === before; i++) {
                await new Promise(r => setTimeout(r, 5))
            }

            expect(socket.written).toHaveLength(before + 1)
            expect(socket.written[before].toString("utf8")).toContain("Authentication required")
            // The code tells the caller no handler ran, so it may resend
            const framer = new MessageFramer()
            framer.addData(socket.written[before])
            const body = JSON.parse(Buffer.from(framer.extractMessage()!.payload as Uint8Array).toString("utf8"))
            expect(body.code).toBe(0xf401)
            expect(socket.ended).toBe(false)
            expect(kind.pending(conn)).toBe(true)
            expect(consensusCalls).toHaveLength(0)
        })

        const gated: [string, string, unknown[]][] = [
            ["mempool", "mempool", [{ txs: [] }]],
            ["hello_peer", "hello_peer", [{ url: "http://x" }]],
            ["gcr_routine", "gcr_routine", [{ method: "syncNewBlock", params: [] }]],
            ["gcr_routine", "gcr_routine", [{ method: "updateSyncData", params: ["1:1:h"] }]],
            ["gcr_routine", "gcr_routine", [{ method: "identity_assign_from_write", params: [{}] }]],
            ["gcr_routine", "gcr_routine", [{ method: "getNomisIdentities", params: [] }]],
            ["gcr_routine", "gcr_routine", [{ method: "somethingNew", params: [] }]],
        ]
        for (const [name, kindName, params] of gated) {
            const label = name === "gcr_routine" ? `${name}.${(params[0] as any).method}` : name
            it(`requires a verified block on each ${label} message`, async () => {
                const peer = newKeys()
                const socket = new FakeSocket()
                kind.make(socket)
                const call = encodeNodeCallRequest({ method: name, params })

                expect(await exchange(socket, frame(OmniOpcode.NODE_CALL, call))).toBe(401)
                expect(senderCalls).toHaveLength(0)

                expect(
                    await exchange(
                        socket,
                        frame(OmniOpcode.NODE_CALL, call, { claims: peer, signer: peer }),
                    ),
                ).toBe(200)
                expect(senderCalls).toEqual([
                    { kind: kindName, sender: idOf(peer), arg: expect.anything() },
                ])

                senderCalls.length = 0
                expect(await exchange(socket, frame(OmniOpcode.NODE_CALL, call))).toBe(401)
                expect(senderCalls).toHaveLength(0)
            })
        }

        it("leaves a gcr_routine read open without auth", async () => {
            const socket = new FakeSocket()
            kind.make(socket)

            const status = await exchange(
                socket,
                frame(
                    OmniOpcode.NODE_CALL,
                    encodeNodeCallRequest({
                        method: "gcr_routine",
                        params: [{ method: "getPoints", params: ["0xabc"] }],
                    }),
                ),
            )

            expect(status).toBe(200)
            expect(senderCalls).toHaveLength(1)
            expect(senderCalls[0].sender).toBe("")
        })

        it("leaves read-only nodeCall queries open without auth", async () => {
            const socket = new FakeSocket()
            kind.make(socket)

            const status = await exchange(
                socket,
                frame(
                    OmniOpcode.NODE_CALL,
                    encodeNodeCallRequest({
                        method: "nodeCall",
                        params: [{ message: "getLastBlockNumber", data: {}, muid: "" }],
                    }),
                ),
            )

            expect(status).toBe(200)
            expect(nodeCalls).toHaveLength(1)
        })

        it("hands the verified sender, not the body's proposer, to proposeBlockHash", async () => {
            const sender = newKeys()
            const named = newKeys()
            const socket = new FakeSocket()
            kind.make(socket)

            socket.emit(
                "data",
                frame(
                    OmniOpcode.PROPOSE_BLOCK_HASH,
                    encodeProposeBlockHashRequest({
                        blockHash: "ab".repeat(32),
                        validationData: {},
                        proposer: idOf(named),
                    }),
                    { claims: sender, signer: sender },
                ),
            )
            for (let i = 0; i < 100 && consensusCalls.length === 0; i++) {
                await new Promise(r => setTimeout(r, 5))
            }

            expect(consensusCalls).toHaveLength(1)
            expect(consensusCalls[0].payload.params[2]).toBe(idOf(sender))
        })
    })
}

describe("dispatcher identity", () => {
    it("blanks the connection's identity for a message without a verified block", async () => {
        const { dispatchOmniMessage } = await import("./protocol/dispatcher")
        const { handlerRegistry } = await import("./protocol/registry")
        const descriptor = handlerRegistry.get(OmniOpcode.GET_PEER_INFO)!
        const original = descriptor.handler
        const seen: any[] = []
        descriptor.handler = async ({ context }) => {
            seen.push({ ...context })
            return Buffer.alloc(0)
        }

        try {
            await dispatchOmniMessage({
                message: {
                    header: { version: 1, opcode: OmniOpcode.GET_PEER_INFO, sequence: 1, payloadLength: 0 },
                    payload: Buffer.alloc(0),
                    auth: null,
                    checksum: 0,
                } as any,
                context: { peerIdentity: "0xvictim", isAuthenticated: true },
                fallbackToHttp: async () => Buffer.alloc(0),
            })
        } finally {
            descriptor.handler = original
        }

        expect(seen).toHaveLength(1)
        expect(seen[0].peerIdentity).toBe("")
        expect(seen[0].isAuthenticated).toBe(false)
    })
})
