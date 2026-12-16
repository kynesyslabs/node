/**
 * The pass-over exchange asks each member over HTTP with `maxResponseBytes`
 * (secretaryManager.passOver.test.ts checks the options it sends). Here a
 * real Peer calls a real local HTTP server: an answer over the limit fails
 * the call, whether the server states its length up front or streams it, so
 * the exchange takes nothing from that member; an answer within the limit is
 * taken; without the option nothing changes for any other caller.
 *
 * Then a real exchange, through a real Peer with its reply limit, against a
 * member whose answers are its real managePassOver: a node restarted at lap 0
 * reaches that member's lap 3 in two exchanges, each request carrying its
 * draw lap and the one before, each answer within the same two-lap limit.
 */

import { createHash } from "node:crypto"
import { gzipSync } from "node:zlib"
import { afterAll, beforeAll, describe, expect, it, mock } from "bun:test"
import { uint8ArrayToHex } from "@kynesyslabs/demosdk/encryption"
import { mockCore } from "src/utilities/testSupport/coreMocks"

const sharedState: Record<string, any> = {
    publicKeyHex: "0x" + "aa".repeat(32),
    signingAlgorithm: "ed25519",
    isOmniProtocolEnabled: false,
    omniAdapter: null,
    keypair: { publicKey: new Uint8Array(32) },
    // Quorum 3 of a committee of four.
    shardSize: 4,
    forkConfig: {},
}
mockCore(sharedState)

/**
 * Stand-in signatures of an ed25519 signature's size (64 bytes): the SHA-512
 * of the signer's key and the message, so any change to either fails.
 */
const untext = new TextDecoder()
const sigOf = (signer: string, message: string): Uint8Array =>
    new Uint8Array(createHash("sha512").update(`${signer}|${message}`).digest())
const pool = {
    sign: async (_algorithm: string, message: Uint8Array) => ({
        signature: sigOf(sharedState.publicKeyHex, untext.decode(message)),
    }),
    verify: async (signed: { message: Uint8Array; signature: Uint8Array; publicKey: Uint8Array }) =>
        Buffer.from(signed.signature).equals(
            Buffer.from(sigOf(uint8ArrayToHex(signed.publicKey), untext.decode(signed.message))),
        ),
}
for (const path of [
    "@/libs/blockchain/validation/txValidatorPool",
    "src/libs/blockchain/validation/txValidatorPool",
]) {
    mock.module(path, () => ({ __esModule: true, default: { getInstance: () => pool } }))
}

const peerModule = await import("src/libs/peer/Peer")
// This node, and a second copy of the module as the member's memory.
const passOver = await import("./passOver")
const memberCopy = "./passOver.ts?member"
const atMember = (await import(memberCopy)) as typeof passOver

const MEMBER = "0x" + "ab".repeat(32)
const ANSWER = JSON.stringify({
    result: 200,
    response: "x".repeat(20_000),
    require_reply: false,
    extra: null,
})

const US = sharedState.publicKeyHex as string
const S = "0x" + "11".repeat(32)
const N = "0x" + "22".repeat(32)
const B = "0x" + "33".repeat(32)
const COMMITTEE = [S, N, B, US]
const HEIGHT = 101
const SEED = "seed"
type Statements = Record<string, Record<string, string>>

/** The size in bytes of each answer the member's server sent. */
const answered: number[] = []
/** The laps of the statements in each request the member's server took. */
const requested: number[][] = []

let server: ReturnType<typeof Bun.serve>
beforeAll(() => {
    server = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        async fetch(request) {
            const headers = { "Content-Type": "application/json" }
            const path = new URL(request.url).pathname
            if (path === "/nested" || path === "/compressed") {
                const nested = `{"result":200,"response":${"[".repeat(1000)}0${"]".repeat(1000)}}`
                const body = path === "/compressed" ? gzipSync(nested) : nested
                return new Response(body, {
                    headers: path === "/compressed"
                        ? { ...headers, "Content-Encoding": "gzip" }
                        : headers,
                })
            }
            if (path === "/member") {
                // The member's consensus_routine "passOver", as the RPC server serves it.
                const body = (await request.json()) as { params: { params: [number, Statements] }[] }
                const laps = Object.keys(body.params[0].params[1]).map(key => Number(key.split(":")[0]))
                requested.push([...new Set(laps)].sort((a, b) => a - b))
                const reply = JSON.stringify(
                    await atMember.managePassOver(US, body.params[0].params),
                )
                answered.push(Buffer.byteLength(reply))
                return new Response(reply, { headers })
            }
            if (path !== "/stream") {
                return new Response(ANSWER, { headers })
            }
            // No length up front: the answer comes in chunks.
            const bytes = new TextEncoder().encode(ANSWER)
            let at = 0
            const body = new ReadableStream({
                pull(controller) {
                    if (at >= bytes.length) return controller.close()
                    controller.enqueue(bytes.slice(at, at + 1_000))
                    at += 1_000
                },
            })
            return new Response(body, { headers })
        },
    })
})
afterAll(() => {
    server.stop(true)
})

async function call(path: string, maxResponseBytes?: number) {
    const peer = new peerModule.default(
        `http://127.0.0.1:${server.port}${path}`,
        MEMBER,
    )
    // A small call without a cap of its own (a ping's is 4 KiB)
    const request = { method: "consensus_routine", params: [{ method: "getValidatorTimestamp" }] }
    return await peer.longCall(request, false, {
        retries: 1,
        protocol: "http",
        ...(maxResponseBytes === undefined ? {} : { maxResponseBytes }),
    })
}

describe("an HTTP call with maxResponseBytes", () => {
    it("bounds nested and encoded replies", async () => {
        expect((await call("/nested")).result).not.toBe(200)
        expect((await call("/compressed")).result).not.toBe(200)
    })
    for (const path of ["/", "/stream"]) {
        it(`fails on an answer over the limit (${path})`, async () => {
            const response = await call(path, 10_000)
            expect(response.result).not.toBe(200)
        })

        it(`takes an answer within the limit (${path})`, async () => {
            const response = await call(path, ANSWER.length + 1_000)
            expect(response.result).toBe(200)
            expect(response.response).toHaveLength(20_000)
        })

        it(`takes any answer without it (${path})`, async () => {
            const response = await call(path)
            expect(response.result).toBe(200)
        })
    }
})

it("bounds peer info replies", async () => {
    const peer = new peerModule.default(`http://127.0.0.1:${server.port}`, MEMBER)
    expect((await peer.fetch("info")).result).toBe(200)
    expect((await peer.fetch("nested")).status).toBe(0)
    expect((await peer.fetch("compressed")).status).toBe(0)
})

describe("the pass-over exchange through a real Peer and its reply limit", () => {
    it("a node restarted at lap 0 reaches a member's lap 3 in two exchanges, each answer within the limit", async () => {
        // The member holds every member's statement for each target of laps
        // 0, 1 and 2 and for S and N in lap 3: 14 statements, its draw B in lap 3.
        const held: Statements = {}
        for (let lap = 0; lap < 4; lap++) {
            for (const target of lap < 3 ? COMMITTEE : [S, N]) {
                const message = passOver.passOverMessage(HEIGHT, SEED, lap, target)
                held[`${lap}:${target}`] = Object.fromEntries(
                    COMMITTEE.map(signer => [signer, uint8ArrayToHex(sigOf(signer, message))]),
                )
            }
        }
        atMember.openPassOver(HEIGHT, SEED, COMMITTEE)
        await atMember.admitPassOver(HEIGHT, held)
        await atMember.admitPassOver(HEIGHT, held)
        expect(atMember.heldPassOver(HEIGHT)).toEqual(held)

        // All 14 in one answer: over the limit of a node at open lap 0
        // (8 statements x 5 x 256 = 10,240 bytes), so that answer would fail.
        const whole = { result: 200, response: "Pass-over statements taken", require_reply: false, extra: { statements: held } }
        expect(Buffer.byteLength(JSON.stringify(whole))).toBeGreaterThan(8 * 5 * 256)

        // This node, restarted: nothing held. It calls the member over HTTP
        // with the exchange's options; the call is sent unsigned (no node keys
        // here), the reply limit is the real one.
        passOver.openPassOver(HEIGHT, SEED, COMMITTEE)
        expect(passOver.heldPassOver(HEIGHT)).toEqual({})
        const member = new peerModule.default(`http://127.0.0.1:${server.port}/member`, N)
        const longCall = member.longCall.bind(member)
        const limits: (number | undefined)[] = []
        member.longCall = async (request, _authenticated, options) => {
            limits.push(options?.maxResponseBytes)
            return await longCall(request, false, options)
        }

        // Exchange 1: it signs S in lap 0; the member answers laps 0 and 1.
        await passOver.passOverAndExchange(HEIGHT, 0, S, [member])
        expect(passOver.passedOverAt(HEIGHT, 1).size).toBe(4)
        expect(passOver.passedOverAt(HEIGHT, 2).size).toBe(0)
        // Exchange 2: its draw is S in lap 2; it sends laps 1 and 2 only, and
        // the member, counting from lap 1, answers laps 2 and 3.
        await passOver.passOverAndExchange(HEIGHT, 2, S, [member])
        expect(passOver.heldPassOver(HEIGHT)).toEqual(held)
        expect([...passOver.passedOverAt(HEIGHT, 3)]).toEqual([S, N])
        expect(requested).toEqual([[0], [1, 2]])

        // One call each, with the limit of two laps of statements at either
        // lap, each answer within it.
        expect(limits).toEqual([8 * 5 * 256, 8 * 5 * 256])
        expect(answered).toHaveLength(2)
        for (let i = 0; i < 2; i++) expect(answered[i]).toBeLessThanOrEqual(limits[i] ?? 0)
    })
})
