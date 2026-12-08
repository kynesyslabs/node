/**
 * Under `secretaryPassOver` (with `committeeBinding`), each attempt at a
 * height has a target: the first member of the bound committee a quorum has
 * not passed over there in the lap. A member whose attempt ends without the
 * block signs that the target is passed over, whoever it followed, and
 * exchanges its statements with the members it drew. The target is passed
 * over once a quorum of distinct committee members signed so, over that
 * height, parent seed and lap: what one member received or sees as live
 * decides nothing. The secretary is the target where the node sees it able
 * to lead, else the next live member not passed over. A secretary replaced
 * inside an attempt is replaced as before the fork, whatever statements the
 * node holds. Once every member of the committee has been passed over at a
 * height the next lap starts from its head. A signature already recorded for
 * a statement is not checked again. A request is read until its first
 * statement that does not verify. Where this key may not sign (signing
 * stopped, or the identity lease lost while it signs), an exchange signs,
 * records and sends nothing, and still settles.
 *
 * The next attempt's draw waits for the last attempt's exchange to settle
 * and a quorum to pass over its secretary, PASS_OVER_WAIT_MS at most, so an
 * attempt ended as consensusRoutine ends it (without awaiting the exchange)
 * still moves the secretary. Of each exchange a node checks at most one
 * statement per member in each lap up to its open one and the next, lowest
 * laps first, so a node behind reaches the higher laps over its following
 * exchanges. A request carries the sender's statements in two laps only, its
 * draw lap and the one before, at any lap; it asks for a reply over HTTP no
 * larger than two laps of statements. A member answers with its statements
 * in the caller's draw lap (counted in the caller's map from its lowest lap,
 * up to the member's open lap) and the next: two laps, within that limit.
 * Activation at H binds from the block made on tip H, block H + 1.
 *
 * Signatures are stand-ins (`signer|message`), checked through the node's
 * own signature count (verifyBlock's verifiedSignersOf): a statement counts
 * only when it names the signer, the height, the seed, the lap and the
 * secretary it is counted for.
 */

import { createHash } from "node:crypto"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { beforeEach, describe, expect, mock, spyOn, test } from "bun:test"
import { hexToUint8Array, uint8ArrayToHex } from "@kynesyslabs/demosdk/encryption"
import { mockSecretaryDeps } from "./secretaryManager.testMocks"

const S = "0x" + "11".repeat(32) // head of the draw
const N = "0x" + "22".repeat(32) // next in the draw
const B = "0x" + "33".repeat(32)
const US = "0x" + "aa".repeat(32)
const OUTSIDER = "0x" + "ee".repeat(32)
const DRAW = [S, N, B, US]
const NOW = 1_794_665_700
const HEIGHT = 101
const SEED = "seed"

const sharedState: Record<string, any> = {
    lastBlockNumber: 100,
    lastBlockHash: "hash-100",
    publicKeyHex: US,
    signingAlgorithm: "ed25519",
    // Quorum 3: one of the four members can be left out.
    shardSize: 4,
    forkConfig: {},
    // No stop marker is ever written there: tests stop signing in the process.
    identityFile: join(tmpdir(), `passover-test-${process.pid}`, ".demos_identity"),
}

const text = new TextEncoder()
const untext = new TextDecoder()
const sameKey = (a: Uint8Array, b: Uint8Array) => Buffer.from(a).equals(Buffer.from(b))

/**
 * Stand-in signatures: the SHA-512 of the signer's key and the message, so any change
 * to either fails. 64 bytes, an ed25519 signature's size: countedSignatures refuses a
 * signature of another length. Without `realSize` they are that text itself.
 */
let realSize = false
const sigOf = (signer: string, message: string): Uint8Array =>
    realSize
        ? new Uint8Array(createHash("sha512").update(`${signer}|${message}`).digest())
        : text.encode(`${signer}|${message}`)
const pool = {
    sign: async (_algorithm: string, message: Uint8Array) => ({
        signature: sigOf(sharedState.publicKeyHex, untext.decode(message)),
    }),
    verify: async (signed: { message: Uint8Array; signature: Uint8Array; publicKey: Uint8Array }) => {
        if (realSize) {
            const expected = sigOf(uint8ArrayToHex(signed.publicKey), untext.decode(signed.message))
            return sameKey(signed.signature, expected)
        }
        const [signer, ...rest] = untext.decode(signed.signature).split("|")
        return (
            rest.join("|") === untext.decode(signed.message) &&
            /^0x[0-9a-f]+$/.test(signer) &&
            sameKey(hexToUint8Array(signer), signed.publicKey)
        )
    },
}
for (const path of [
    "@/libs/blockchain/validation/txValidatorPool",
    "src/libs/blockchain/validation/txValidatorPool",
]) {
    mock.module(path, () => ({ __esModule: true, default: { getInstance: () => pool } }))
}

mockSecretaryDeps(sharedState)
// A secretary checks the parent's interval first; no parent here, no floor.
mock.module("src/libs/blockchain/chain", () => ({
    __esModule: true,
    default: { getBlockByNumber: async () => null },
}))
mock.module("src/libs/utils/calibrateTime", () => ({
    getNetworkTimestamp: () => NOW,
}))
mock.module("../routines/getCommonValidatorSeed", () => ({
    __esModule: true,
    default: async () => ({ commonValidatorSeed: SEED, lastBlockNumber: 100 }),
}))
const realPeerlistMerge = await import("../routines/peerlistMerge")
mock.module("../routines/peerlistMerge", () => ({
    ...realPeerlistMerge,
    freezeLocalSyncObservations: () => {},
}))
/**
 * How many blocks behind our tip this node sees each member. One behind, a
 * member is drawn but cannot lead; two or more, getShard leaves it out.
 */
let behind: Record<string, number> = {}
const realGetShard = await import("../routines/getShard")
mock.module("../routines/getShard", () => ({
    ...realGetShard,
    __esModule: true,
    default: async () => DRAW.filter(id => (behind[id] ?? 0) < 2).map(member),
    getBoundCommittee: async () => [...DRAW],
    getCommitteeFloor: () => 3,
}))

// The exchanges the attempts start, for the tests that settle them before
// they look at the statements held. The draw itself does not use this.
const exchanges: Promise<void>[] = []
/** What each pass-over exchange an attempt started signs, as `<lap>:<target>`. */
const signedFor: string[] = []
const realPassOver = await import("../routines/passOver")
const realExchange = realPassOver.passOverAndExchange
mock.module("../routines/passOver", () => ({
    ...realPassOver,
    passOverAndExchange: (...args: Parameters<typeof realExchange>) => {
        signedFor.push(`${args[1]}:${args[2]}`)
        const exchange = realExchange(...args)
        exchanges.push(exchange)
        return exchange
    },
}))

const secretaryModule = await import("./secretaryManager")
const passOver = await import("../routines/passOver")
const signing = await import("src/libs/identity/signingRecord")
const log = (await import("src/utilities/logger")).default
const managers = secretaryModule.default
const waiter = (await import("src/utilities/waiter")).Waiter
type Manager = InstanceType<typeof managers>
type Statements = Record<string, Record<string, string>>
/** For a test whose draws wait out PASS_OVER_WAIT_MS without a quorum. */
const SLOW = 6 * passOver.PASS_OVER_WAIT_MS

/** Members that take our phase reports and release none of them. */
let silent: Set<string>
/** What a member answers a pass-over exchange with, given the statements we sent. */
let answer: (identity: string, sent: Statements) => Statements | Promise<Statements>
/** The pass-over exchanges this node sent, by member. */
let exchanged: string[]
/** The call options of each pass-over exchange this node sent. */
let exchangeOptions: Record<string, unknown>[]
/** Each answer a member sent: its size in bytes as JSON, the limit the call set, and whether it was taken. */
let replies: { identity: string; bytes: number; limit: number; taken: boolean }[]
/** Members that never answer a pass-over exchange. */
let hang: Set<string>

/** `signer`'s stand-in statement that `secretary` is passed over. */
function statement(
    signer: string,
    secretary: string,
    { lap = 0, height = HEIGHT, seed = SEED } = {},
): Statements {
    const message = passOver.passOverMessage(height, seed, lap, secretary)
    return {
        [`${lap}:${secretary}`]: {
            [signer]: uint8ArrayToHex(sigOf(signer, message)),
        },
    }
}

/** The lap-0 statements of `signers` that `secretary` is passed over. */
function signedBy(secretary: string, signers: string[]): Statements {
    const key = `0:${secretary}`
    return { [key]: Object.assign({}, ...signers.map(s => statement(s, secretary)[key])) }
}

/** Members whose own attempt at `height` drew the same secretary and ended without the block too. */
function cosignAt(height: number) {
    return (identity: string, sent: Statements): Statements => {
        const out: Statements = {}
        for (const key of Object.keys(sent)) {
            const [lap, secretary] = key.split(":")
            Object.assign(out, statement(identity, secretary, { lap: Number(lap), height }))
        }
        return out
    }
}
const cosign = cosignAt(HEIGHT)

/** The laps of a map's keys, lowest first. */
const lapsOf = (map: Statements) =>
    [...new Set(Object.keys(map).map(key => Number(key.split(":")[0])))].sort((a, b) => a - b)

/** A member on our tip (unless `behind`), reachable, releasing each phase reported to it unless silent. */
function member(identity: string) {
    return {
        identity,
        connection: { string: `http://${identity.slice(2, 6)}` },
        isLocalNode: identity === sharedState.publicKeyHex,
        sync: {
            block: sharedState.lastBlockNumber - (behind[identity] ?? 0),
            block_hash: sharedState.lastBlockHash,
        },
        connect: async () => true,
        call: async () => ({ result: 200, response: [1], require_reply: false, extra: null }),
        longCall: async (
            request: { params: { method: string; params: unknown[] }[] },
            _authenticated?: boolean,
            options?: Record<string, unknown>,
        ) => {
            const inner = request.params[0]
            if (inner.method === "passOver") {
                exchanged.push(identity)
                exchangeOptions.push(options ?? {})
                if (hang.has(identity)) return await new Promise<never>(() => {})
                const reply = {
                    result: 200,
                    response: "Pass-over statements taken",
                    require_reply: false,
                    extra: { statements: await answer(identity, inner.params[1] as Statements) },
                }
                // As Peer.httpCall (axios maxContentLength): an answer over the
                // limit fails the call, so nothing of it is taken.
                const bytes = Buffer.byteLength(JSON.stringify(reply))
                const limit = (options?.maxResponseBytes as number | undefined) ?? Infinity
                replies.push({ identity, bytes, limit, taken: bytes <= limit })
                if (bytes > limit) {
                    return { result: 500, response: "maxContentLength exceeded", require_reply: false, extra: null }
                }
                return reply
            }
            if (inner.method === "setValidatorPhase" && !silent.has(identity)) {
                // The secretary's greenlight call, which follows its answer.
                const [reported, , blockRef] = inner.params as [number, string, number]
                // It reaches the attempt that reported, not a later one.
                const reporter = managers.getInstance(blockRef)
                setTimeout(() => {
                    if (!reporter.ended) void reporter.receiveGreenLight(NOW, reported)
                }, 0)
            }
            return {
                result: 200,
                response: "Validator phase set",
                require_reply: false,
                extra: {
                    greenlight: !silent.has(identity),
                    timestamp: NOW,
                    blockRef: sharedState.lastBlockNumber + 1,
                },
            }
        },
    }
}

/** Our tip is `head`; the round makes the block above it. */
function atTip(head: number) {
    sharedState.lastBlockNumber = head
    sharedState.lastBlockHash = `hash-${head}`
}

/**
 * A node's next attempt at the block above our tip, drawn as consensusRoutine
 * draws it, up to the release of its first phase report.
 */
async function attempt(): Promise<Manager> {
    const head = sharedState.lastBlockNumber
    const manager = managers.getInstance(head + 1, true)
    await manager.initializeShard(SEED, head)
    ;(manager as any)._greenlight_timeout = 100
    await manager.setOurValidatorPhase(1, true)
    await manager.sendOurValidatorPhaseToSecretary(1)
    return manager
}

/**
 * Ends the attempt as consensusRoutine's `finally` does, the chain where it
 * is, then settles its pass-over exchange so the test can look at what it
 * brought. consensusRoutine does not wait for it (see `endUnawaited`).
 */
async function end(manager: Manager): Promise<void> {
    await manager.endConsensusRoutine()
    await Promise.all(exchanges.splice(0))
}

/** Ends the attempt exactly as consensusRoutine does: nothing awaited. */
function endUnawaited(manager: Manager): void {
    void manager.endConsensusRoutine()
    exchanges.splice(0)
}

/** The next attempt's draw alone, and how long it took. */
async function draw(): Promise<{ manager: Manager; ms: number }> {
    const head = sharedState.lastBlockNumber
    const manager = managers.getInstance(head + 1, true)
    const started = Date.now()
    await manager.initializeShard(SEED, head)
    return { manager, ms: Date.now() - started }
}

/** Another node: this process keeps one node's statements, so start them empty. */
function asNode(identity: string) {
    sharedState.publicKeyHex = identity
    passOver.__resetPassOver()
}

beforeEach(() => {
    (managers as any).instances.clear()
    waiter.waitList.clear()
    waiter.preHeld.clear()
    silent = new Set()
    answer = () => ({})
    exchanged = []
    exchangeOptions = []
    replies = []
    realSize = true
    hang = new Set()
    behind = {}
    exchanges.length = 0
    signedFor.length = 0
    asNode(US)
    atTip(100)
    sharedState.forkConfig = {
        committeeBinding: { activationHeight: 0 },
        secretaryPassOver: { activationHeight: 0 },
    }
})

describe("secretaryPassOver: the next attempt at a height", () => {
    test("draws past a secretary a quorum of the committee passed over", async () => {
        answer = cosign
        const first = await attempt()
        expect(first.shard.secretaryKey).toBe(S)
        await end(first)
        // The statement went to every other member drawn.
        expect(exchanged.sort()).toEqual([B, N, S].sort())

        const second = await attempt()
        expect(second.shard.secretaryKey).toBe(N)
        // Passed over as secretary, still a member that votes.
        expect(second.shard.members.map(m => m.identity)).toEqual(DRAW)
        await end(second)
    })

    test("draws the same secretary again without a quorum of statements", async () => {
        // Only N answers with its statement: with ours, two of the three.
        answer = (identity, sent) => (identity === N ? cosign(identity, sent) : {})
        const first = await attempt()
        await end(first)

        // The draw waits out PASS_OVER_WAIT_MS for a quorum, then draws as before.
        const second = await attempt()
        expect(second.shard.secretaryKey).toBe(S)
        expect(Object.keys(passOver.heldPassOver(HEIGHT)[`0:${S}`])).toEqual([US, N])
        await end(second)
    }, SLOW)

    test("is drawn the same by the secretary passed over, which does not lead again", async () => {
        answer = cosign
        asNode(S)
        const first = await attempt()
        expect(first.checkIfWeAreSecretary()).toBe(true)
        await end(first)

        const second = await attempt()
        expect(second.shard.secretaryKey).toBe(N)
        expect(second.checkIfWeAreSecretary()).toBe(false)
        await end(second)
    })

    test("split delivery: members released and members not released draw one next secretary once the certificate is seen", async () => {
        // S releases to itself and N; B and US get nothing. Every attempt
        // ends without the block, and each member signs for S, the one it
        // drew, whatever it received.
        const drawn: Record<string, string> = {}
        /** The secretary this node's next attempt draws; that attempt makes no block either. */
        async function next(): Promise<string> {
            answer = () => ({})
            const manager = await attempt()
            await end(manager)
            return manager.shard.secretaryKey
        }

        // N exchanges last: B and US already signed and answer with theirs.
        asNode(N)
        answer = (identity, sent) => (identity === S ? {} : cosign(identity, sent))
        const atN = await attempt()
        expect(atN.shard.secretaryKey).toBe(S)
        await end(atN)
        const certificate = passOver.heldPassOver(HEIGHT)
        drawn[N] = await next()

        // US got no release: S is replaced inside the attempt, and US still
        // signs for S. Its own exchange came first, while no one else had
        // signed: one statement, no rotation yet.
        asNode(US)
        silent = new Set([S])
        const atUs = await attempt()
        expect(atUs.shard.secretaryKey).toBe(N)
        await end(atUs)
        expect(Object.keys(passOver.heldPassOver(HEIGHT)[`0:${S}`])).toEqual([US])
        silent = new Set()
        expect(await next()).toBe(S)

        // N's exchange reaches US with the certificate.
        const reply = await passOver.managePassOver(N, [HEIGHT, certificate])
        expect(reply.result).toBe(200)
        drawn[US] = await next()

        expect(drawn).toEqual({ [N]: N, [US]: N })
    }, SLOW)

    test("a restarted node re-learns the certificate from the exchange of its first attempt", async () => {
        answer = cosign
        await end(await attempt())
        const certificate = passOver.heldPassOver(HEIGHT)
        answer = () => ({})
        const second = await attempt()
        expect(second.shard.secretaryKey).toBe(N)
        await end(second)

        // The process restarts: nothing in memory. Its first attempt draws S
        // again; ending it without the block, its exchange brings back the
        // certificate the members hold.
        ;(managers as any).instances.clear()
        passOver.__resetPassOver()
        answer = () => certificate
        const first = await attempt()
        expect(first.shard.secretaryKey).toBe(S)
        await end(first)
        const after = await attempt()
        expect(after.shard.secretaryKey).toBe(N)
        await end(after)
    })

    test("does not count a statement with a wrong signature, or a replayed one", async () => {
        const byS = `0:${S}`
        answer = identity =>
            identity === N
                ? // N's genuine statement, replayed from the height below.
                  statement(N, S, { height: HEIGHT - 1 })
                : identity === S
                  ? // N's statement over another parent's seed.
                    statement(N, S, { seed: "other-seed" })
                  : // B's key with N's signature, and a key outside the committee.
                    {
                        [byS]: {
                            [B]: statement(N, S)[byS][N],
                            [OUTSIDER]: statement(OUTSIDER, S)[byS][OUTSIDER],
                        },
                    }
        const first = await attempt()
        expect(first.shard.secretaryKey).toBe(S)
        await end(first)
        answer = () => ({})
        const second = await attempt()
        expect(second.shard.secretaryKey).toBe(S)
        expect(Object.keys(passOver.heldPassOver(HEIGHT)[byS])).toEqual([US])
        await end(second)

        // N's genuine statement, delivered by N and again by S: one member.
        await passOver.managePassOver(N, [HEIGHT, statement(N, S)])
        await passOver.managePassOver(S, [HEIGHT, statement(N, S)])
        expect(Object.keys(passOver.heldPassOver(HEIGHT)[byS])).toEqual([US, N])
        // B's statement for another lap does not count in this one, and a
        // sender outside the committee is refused.
        await passOver.managePassOver(B, [HEIGHT, statement(B, S, { lap: 1 })])
        const outside = await passOver.managePassOver(OUTSIDER, [HEIGHT, statement(B, S)])
        expect(outside.result).toBe(400)
        const third = await attempt()
        expect(third.shard.secretaryKey).toBe(S)
        await end(third)

        // B's own statement completes the quorum.
        await passOver.managePassOver(B, [HEIGHT, statement(B, S)])
        const fourth = await attempt()
        expect(fourth.shard.secretaryKey).toBe(N)
        await end(fourth)
    }, SLOW)

    test("answers 400 to a request with no height", async () => {
        const noHeight = [[], {}, null, [null, {}]]
        // No draw is open here: each resolves with 400, from a member or not.
        for (const params of noHeight) {
            for (const sender of [N, OUTSIDER]) {
                expect((await passOver.managePassOver(sender, params)).result).toBe(400)
            }
        }
        // With a draw open, the same, and nothing is recorded.
        passOver.openPassOver(HEIGHT, SEED, [...DRAW])
        for (const params of noHeight) {
            expect((await passOver.managePassOver(N, params)).result).toBe(400)
        }
        expect(passOver.heldPassOver(HEIGHT)).toEqual({})
    })

    test("passes over one more secretary per certificate, then starts again from the head", async () => {
        answer = cosign
        const drawn: string[] = []
        for (let i = 0; i < DRAW.length + 2; i++) {
            const next = await attempt()
            drawn.push(next.shard.secretaryKey)
            await end(next)
        }
        expect(drawn).toEqual([S, N, B, US, S, N])
        // The second pass is signed in its own lap.
        expect(Object.keys(passOver.heldPassOver(HEIGHT))).toContain(`1:${S}`)
    })

    test("replaces a secretary that stops serving as before the fork; the next attempt draws past the one it drew", async () => {
        answer = cosign
        await end(await attempt())
        const second = await attempt()
        expect(second.shard.secretaryKey).toBe(N)

        // N misses the release deadline: inside the attempt the next member
        // on our tip takes over, as before the fork, S included.
        await second.handleSecretaryGoneOffline(true)
        expect(second.shard.secretaryKey).toBe(S)
        await end(second)

        // The attempt drew N: its statements are for N.
        const third = await attempt()
        expect(third.shard.secretaryKey).toBe(B)
        await end(third)
    })

    test("members holding different statements replace a secretary inside an attempt by the same member", async () => {
        const replacement: Record<string, string> = {}
        // Both draw S. During the attempt B takes in a quorum's statements
        // that N is passed over at this height; US takes in none.
        for (const [identity, taken] of [
            [B, signedBy(N, [S, B, US])],
            [US, {}],
        ] as const) {
            asNode(identity)
            const manager = await attempt()
            expect(manager.shard.secretaryKey).toBe(S)
            expect((await passOver.managePassOver(S, [HEIGHT, taken])).result).toBe(200)
            expect(passOver.passedOverAt(HEIGHT, 0).has(N)).toBe(identity === B)

            // S misses the release deadline.
            await manager.handleSecretaryGoneOffline(true)
            replacement[identity] = manager.shard.secretaryKey
            await end(manager)
        }
        expect(replacement).toEqual({ [B]: N, [US]: N })
    })

    test("does not check again a signature it already recorded for the same statement", async () => {
        const first = await attempt()
        const verify = spyOn(pool, "verify")
        const byS = `0:${S}`
        try {
            await passOver.managePassOver(N, [HEIGHT, statement(N, S)])
            expect(verify).toHaveBeenCalledTimes(1)

            // The same map again, from N and from another member.
            await passOver.managePassOver(N, [HEIGHT, statement(N, S)])
            await passOver.managePassOver(B, [HEIGHT, statement(N, S)])
            expect(verify).toHaveBeenCalledTimes(1)

            // N's statement about another secretary is checked.
            await passOver.managePassOver(N, [HEIGHT, statement(N, B)])
            expect(verify).toHaveBeenCalledTimes(2)

            // Of a map with N and B, only B is checked; then US completes the quorum.
            await passOver.managePassOver(B, [HEIGHT, signedBy(S, [N, B])])
            expect(verify).toHaveBeenCalledTimes(3)
            await passOver.managePassOver(US, [HEIGHT, signedBy(S, [N, B, US])])
            expect(verify).toHaveBeenCalledTimes(4)
            expect(Object.keys(passOver.heldPassOver(HEIGHT)[byS])).toEqual([N, B, US])

            // N's statement in another lap is checked.
            await passOver.managePassOver(N, [HEIGHT, statement(N, S, { lap: 1 })])
            expect(verify).toHaveBeenCalledTimes(5)
            expect(Object.keys(passOver.heldPassOver(HEIGHT)[`1:${S}`])).toEqual([N])
        } finally {
            verify.mockRestore()
        }
        await end(first)
    })

    test("starts afresh at the next height", async () => {
        answer = cosign
        await end(await attempt())

        // The block came in from the committee before the next attempt.
        atTip(101)
        const next = await attempt()
        expect(next.shard.blockRef).toBe(102)
        expect(next.shard.secretaryKey).toBe(S)
        await end(next)
    })
})

describe("secretaryPassOver: the target, from the bound committee and the statements alone", () => {
    test("members that follow different secretaries all sign the target, and all draw past it", async () => {
        // S is on N's and B's tip and leads there; US sees S one block behind and follows N.
        const views: Record<string, Record<string, number>> = { [N]: {}, [B]: {}, [US]: { [S]: 1 } }
        const led: Record<string, string> = {}
        const signed: Record<string, Statements> = {}
        for (const identity of [N, B, US]) {
            asNode(identity)
            behind = views[identity]
            const manager = await attempt()
            led[identity] = manager.shard.secretaryKey
            await end(manager)
            signed[identity] = passOver.heldPassOver(HEIGHT)
        }
        expect(led).toEqual({ [N]: S, [B]: S, [US]: N })
        for (const identity of [N, B, US]) expect(signed[identity]).toEqual(statement(identity, S))

        // Each one's next exchange brings the other two statements: three of
        // four, a quorum, pass S over, and every one draws N next.
        for (const identity of [N, B, US]) {
            asNode(identity)
            behind = views[identity]
            answer = other => signed[other] ?? {}
            await end(await attempt())
            expect(passOver.passedOverAt(HEIGHT, 0)).toEqual(new Set([S]))
            const next = await attempt()
            expect(next.shard.secretaryKey).toBe(N)
            await end(next)
        }
    }, SLOW)

    test("a member that sees S two blocks behind draws without it, follows N, and still signs S", async () => {
        behind = { [S]: 2 }
        answer = cosign
        const first = await attempt()
        expect(first.shard.members.map(m => m.identity)).toEqual([N, B, US])
        expect(first.shard.secretaryKey).toBe(N)
        await end(first)
        expect(Object.keys(passOver.heldPassOver(HEIGHT))).toEqual([`0:${S}`])

        // N and B signed S as well: N is the target now, and leads.
        const second = await attempt()
        expect(second.shard.secretaryKey).toBe(N)
        await end(second)
        expect(Object.keys(passOver.heldPassOver(HEIGHT))).toEqual([`0:${S}`, `0:${N}`])
    })

    test("a member that followed another member than the target signs the target", async () => {
        const first = await attempt()
        expect((await passOver.managePassOver(N, [HEIGHT, signedBy(S, [N, B, US])])).result).toBe(200)
        await end(first)

        // S is passed over and N is the target, but N is a block behind here: B leads.
        behind = { [N]: 1 }
        const second = await attempt()
        expect(second.shard.secretaryKey).toBe(B)
        await end(second)
        expect(Object.keys(passOver.heldPassOver(HEIGHT))).toEqual([`0:${S}`, `0:${N}`])
        expect(passOver.heldPassOver(HEIGHT)[`0:${B}`]).toBeUndefined()
    }, SLOW)

    test("the lap advances only once every member of the bound committee is passed over", async () => {
        // S is out of our draw; a quorum passes over N, B and US in lap 0.
        behind = { [S]: 2 }
        const first = await attempt()
        for (const passed of [N, B, US]) {
            await passOver.managePassOver(B, [HEIGHT, signedBy(passed, [N, B, US])])
        }
        await end(first)

        // Every member we drew is passed over in lap 0, S is not: the lap
        // stays 0, no live member is left to lead, and the attempt ends
        // before any phase. Its end signs S, the target.
        const second = managers.getInstance(HEIGHT, true)
        await expect(second.initializeShard(SEED, HEIGHT - 1)).rejects.toThrow(secretaryModule.AbortConsensusError)
        await end(second)
        expect(Object.keys(passOver.heldPassOver(HEIGHT)[`0:${S}`])).toEqual([US])

        // A quorum passes S over too: lap 1 starts from S, and N leads here.
        await passOver.managePassOver(N, [HEIGHT, signedBy(S, [N, B])])
        const third = await attempt()
        expect(third.shard.secretaryKey).toBe(N)
        await end(third)
        expect(Object.keys(passOver.heldPassOver(HEIGHT)[`1:${S}`])).toEqual([US])
    }, SLOW)

    /** The lap test's setup: S out of our draw, a quorum passed N, B and US over in lap 0. */
    async function everyLiveMemberPassedOver(): Promise<void> {
        behind = { [S]: 2 }
        const first = await attempt()
        for (const passed of [N, B, US]) {
            await passOver.managePassOver(B, [HEIGHT, signedBy(passed, [N, B, US])])
        }
        await end(first)
        expect(passOver.passedOverAt(HEIGHT, 0)).toEqual(new Set([N, B, US]))
        exchanged = []
        signedFor.length = 0
    }

    test("with every live member passed over, the attempt ends before any phase and takes no member's greenlight", async () => {
        await everyLiveMemberPassedOver()

        const second = managers.getInstance(HEIGHT, true)
        await expect(second.initializeShard(SEED, HEIGHT - 1)).rejects.toThrow(
            new secretaryModule.AbortConsensusError(
                `No live member left to lead block ${HEIGHT} in lap 0: ending the attempt, ${S} is its target`,
            ),
        )
        expect((second as any).drawnSecretary).toBe(S)
        expect((second as any).drawnLap).toBe(0)
        expect(second.shard.members.map(m => m.identity)).toEqual([N, B, US])
        expect(second.shard.members[0].identity).toBe(N)

        // The check manageConsensusRoutines makes before it takes a
        // greenlight: the sender must be the secretary the getter names.
        expect(second.secretary).toBeUndefined()
        const taken = (sender: string) => sender === second.secretary?.identity
        for (const sender of [N, B, US, S]) expect(taken(sender)).toBe(false)
        expect(second.checkIfWeAreSecretary()).toBe(false)
        // No phase was set up, and no member is handed the attempt.
        expect(second.ourValidatorPhase).toBeUndefined()
        expect(await second.receiveGreenLight(NOW, 1)).toBe(false)
        await expect(second.handleSecretaryGoneOffline(true)).rejects.toThrow(secretaryModule.AbortConsensusError)
        expect(second.shard.secretaryKey).toBe(S)
        expect(second.secretary).toBeUndefined()
        await end(second)
    }, SLOW)

    test("the attempt so ended still signs the target's pass-over and exchanges it; the next lap then draws N", async () => {
        await everyLiveMemberPassedOver()
        answer = cosign

        const second = managers.getInstance(HEIGHT, true)
        await expect(second.initializeShard(SEED, HEIGHT - 1)).rejects.toThrow(secretaryModule.AbortConsensusError)
        expect(signedFor).toEqual([])
        await end(second)

        // Its end signed S in lap 0, the target and nothing else, and sent it
        // to the other members we drew. N and B signed it as well: S is
        // passed over, lap 1 starts, and N leads.
        expect(signedFor).toEqual([`0:${S}`])
        expect(passOver.heldPassOver(HEIGHT)[`0:${S}`][US]).toBe(statement(US, S)[`0:${S}`][US])
        expect(exchanged.sort()).toEqual([N, B].sort())
        expect(Object.keys(passOver.heldPassOver(HEIGHT)[`0:${S}`]).sort()).toEqual([N, B, US].sort())
        expect(passOver.passedOverAt(HEIGHT, 0)).toEqual(new Set([S, N, B, US]))
        const third = await attempt()
        expect((third as any).drawnLap).toBe(1)
        expect((third as any).drawnSecretary).toBe(S)
        expect(third.shard.secretaryKey).toBe(N)
        expect(third.secretary.identity).toBe(N)
        await end(third)
    }, SLOW)

    test("a target out of every draw is passed over in one attempt; the committee in as many as it has members", async () => {
        // Every member sees S two blocks behind; N and B sign what we sign.
        behind = { [S]: 2 }
        answer = cosign
        const led: string[] = []
        for (let i = 0; i < DRAW.length + 1; i++) {
            const next = await attempt()
            led.push(next.shard.secretaryKey)
            await end(next)
        }
        expect(led).toEqual([N, N, B, US, N])
        expect(Object.keys(passOver.heldPassOver(HEIGHT))).toEqual([`0:${S}`, `0:${N}`, `0:${B}`, `0:${US}`, `1:${S}`])
    })
})

describe("secretaryPassOver: the next draw after an attempt ended as consensusRoutine ends it", () => {
    test("waits for the exchange: with our signature 500 ms late, the quorum still moves it to N", async () => {
        answer = cosign
        const sign = pool.sign
        pool.sign = async (algorithm: string, message: Uint8Array) => {
            if (untext.decode(message).startsWith(passOver.PASS_OVER_DOMAIN)) {
                await new Promise(resolve => setTimeout(resolve, 500))
            }
            return await sign(algorithm, message)
        }
        try {
            const first = await attempt()
            expect(first.shard.secretaryKey).toBe(S)
            endUnawaited(first)
            const { manager: second, ms } = await draw()
            // The quorum's statements came in within the bound: no full wait.
            expect(second.shard.secretaryKey).toBe(N)
            expect(ms).toBeGreaterThanOrEqual(450)
            expect(ms).toBeLessThan(passOver.PASS_OVER_WAIT_MS)
            await end(second)
        } finally {
            pool.sign = sign
        }
    })

    test("counts the statements members send while it waits", async () => {
        // No member answers our exchange; their own exchanges reach us during the wait.
        const first = await attempt()
        endUnawaited(first)
        const next = draw()
        await new Promise(resolve => setTimeout(resolve, 200))
        expect((await passOver.managePassOver(N, [HEIGHT, signedBy(S, [N, B])])).result).toBe(200)
        const { manager: second, ms } = await next
        expect(second.shard.secretaryKey).toBe(N)
        expect(ms).toBeLessThan(passOver.PASS_OVER_WAIT_MS)
        await end(second)
    })

    test("a member that never answers delays it by PASS_OVER_WAIT_MS, no longer", async () => {
        answer = cosign
        hang = new Set([B])
        const first = await attempt()
        endUnawaited(first)
        const { manager: second, ms } = await draw()
        // N and S signed with us, a quorum; the exchange with B never settles.
        expect(second.shard.secretaryKey).toBe(N)
        expect(ms).toBeGreaterThanOrEqual(passOver.PASS_OVER_WAIT_MS - 100)
        expect(ms).toBeLessThan(passOver.PASS_OVER_WAIT_MS + 1_500)
        endUnawaited(second)
    }, SLOW)

    test("without a quorum by PASS_OVER_WAIT_MS, it draws as before", async () => {
        answer = (identity, sent) => (identity === N ? cosign(identity, sent) : {})
        hang = new Set([B])
        const first = await attempt()
        endUnawaited(first)
        const { manager: second, ms } = await draw()
        expect(second.shard.secretaryKey).toBe(S)
        expect(ms).toBeGreaterThanOrEqual(passOver.PASS_OVER_WAIT_MS - 100)
        expect(ms).toBeLessThan(passOver.PASS_OVER_WAIT_MS + 1_500)
        endUnawaited(second)
    }, SLOW)

    test("lasts PASS_OVER_WAIT_MS while the wall clock steps forward or back", async () => {
        // No quorum comes and the exchange with B never settles: each draw waits out the bound.
        hang = new Set([B])
        endUnawaited(await attempt())
        const wall = Date.now
        let step = 0
        const clock = spyOn(Date, "now").mockImplementation(() => wall() + step)
        try {
            // 10 s forward, then an hour back, 100 ms into the wait.
            for (const jump of [10_000, -3_600_000]) {
                step = 0
                const timer = setTimeout(() => (step = jump), 100)
                const started = performance.now()
                const { manager } = await draw()
                const ms = performance.now() - started
                clearTimeout(timer)
                expect(manager.shard.secretaryKey).toBe(S)
                expect(ms).toBeGreaterThanOrEqual(passOver.PASS_OVER_WAIT_MS - 100)
                expect(ms).toBeLessThan(passOver.PASS_OVER_WAIT_MS + 1_500)
                endUnawaited(manager)
            }
        } finally {
            clock.mockRestore()
        }
    }, SLOW)

    test("does not wait once the chain holds the height", async () => {
        answer = cosign
        hang = new Set([B])
        const first = await attempt()
        endUnawaited(first)
        atTip(101)
        const { manager: next, ms } = await draw()
        expect(next.shard.blockRef).toBe(102)
        expect(ms).toBeLessThan(500)
        endUnawaited(next)
    })
})

describe("secretaryPassOver: an exchange whose signing fails", () => {
    /** Rejects the pass-over statement's signature; other messages sign as before. */
    async function withPassOverSignFailing(run: () => Promise<void>): Promise<void> {
        const sign = pool.sign
        pool.sign = async (algorithm: string, message: Uint8Array) => {
            if (untext.decode(message).startsWith(passOver.PASS_OVER_DOMAIN)) {
                throw new Error("signer unavailable")
            }
            return await sign(algorithm, message)
        }
        try {
            await run()
        } finally {
            pool.sign = sign
        }
    }

    test("still rejects to its caller, is settled, and the wait ends once a quorum of other members signs the target", async () => {
        passOver.openPassOver(HEIGHT, SEED, DRAW)
        await withPassOverSignFailing(async () => {
            await expect(
                passOver.passOverAndExchange(HEIGHT, 0, S, DRAW.map(member) as any),
            ).rejects.toThrow("signer unavailable")
        })
        exchanges.splice(0)
        // Nothing of ours was recorded or sent.
        expect(exchanged).toEqual([])
        expect(passOver.heldPassOver(HEIGHT)).toEqual({})
        // awaitPassOver returns early only on a settled exchange with the quorum.
        await passOver.admitPassOver(HEIGHT, signedBy(S, [S, N, B]))
        expect(passOver.passedOverAt(HEIGHT, 0).has(S)).toBe(true)
        const started = performance.now()
        await passOver.awaitPassOver(HEIGHT)
        expect(performance.now() - started).toBeLessThan(500)
    })

    test("ended as consensusRoutine ends it, the next draw moves to N without waiting out PASS_OVER_WAIT_MS", async () => {
        await withPassOverSignFailing(async () => {
            const first = await attempt()
            expect(first.shard.secretaryKey).toBe(S)
            endUnawaited(first)
            await new Promise(resolve => setTimeout(resolve, 50))
        })
        expect((await passOver.managePassOver(N, [HEIGHT, signedBy(S, [S, N, B])])).result).toBe(200)
        const { manager: second, ms } = await draw()
        expect(second.shard.secretaryKey).toBe(N)
        expect(ms).toBeLessThan(500)
        await end(second)
    })
})

describe("secretaryPassOver: an exchange where this key may not sign", () => {
    /** Pass-over statements the signer was asked to sign in the last `signingPassOver`. */
    let passOverSigns = 0

    /**
     * Counts the pass-over statements signed; `during` runs while one is signed,
     * before its signature returns. Signing is allowed again afterwards.
     */
    async function signingPassOver(run: () => Promise<void>, during = () => {}): Promise<void> {
        const sign = pool.sign
        passOverSigns = 0
        pool.sign = async (algorithm: string, message: Uint8Array) => {
            if (untext.decode(message).startsWith(passOver.PASS_OVER_DOMAIN)) {
                passOverSigns++
                during()
            }
            return await sign(algorithm, message)
        }
        try {
            await run()
        } finally {
            pool.sign = sign
            signing.__resetSigningHalt()
        }
    }

    /** Nothing of ours recorded or sent, and settled: the wait ends once a quorum of other members signs S. */
    async function expectNothingOursAndSettled(): Promise<void> {
        expect(exchanged).toEqual([])
        expect(passOver.heldPassOver(HEIGHT)).toEqual({})
        await passOver.admitPassOver(HEIGHT, signedBy(S, [S, N, B]))
        expect(passOver.passedOverAt(HEIGHT, 0).has(S)).toBe(true)
        const started = performance.now()
        await passOver.awaitPassOver(HEIGHT)
        expect(performance.now() - started).toBeLessThan(500)
    }

    test("signing stopped before it: rejects before the sign, records and sends nothing, and is settled", async () => {
        passOver.openPassOver(HEIGHT, SEED, DRAW)
        await signingPassOver(async () => {
            signing.haltSigning("key seen elsewhere")
            await expect(
                passOver.passOverAndExchange(HEIGHT, 0, S, DRAW.map(member) as any),
            ).rejects.toThrow("refusing to sign: key seen elsewhere")
            expect(passOverSigns).toBe(0)
        })
        exchanges.splice(0)
        await expectNothingOursAndSettled()
    })

    test("the identity lease lost while it signs: rejects after the sign, records and sends nothing, and is settled", async () => {
        passOver.openPassOver(HEIGHT, SEED, DRAW)
        const leaseLost = () => signing.setSigningLeaseCheck(() => "identity lock is held by pid 7 on elsewhere")
        await signingPassOver(async () => {
            await expect(
                passOver.passOverAndExchange(HEIGHT, 0, S, DRAW.map(member) as any),
            ).rejects.toThrow("refusing to sign: identity lock is held by pid 7 on elsewhere")
            expect(passOverSigns).toBe(1)
        }, leaseLost)
        exchanges.splice(0)
        await expectNothingOursAndSettled()
    })

    test("ended as consensusRoutine ends it with signing stopped: the cleanup runs to its end, the refusal is logged once as an error, and the next draw moves to N", async () => {
        const first = await attempt()
        expect(first.shard.secretaryKey).toBe(S)
        expect((managers as any).instances.get(HEIGHT)).toBe(first)
        const errors = (log as any).error
        errors.mockClear()
        await signingPassOver(async () => {
            signing.haltSigning("key seen elsewhere")
            await first.endConsensusRoutine()
            exchanges.splice(0)
            await new Promise(resolve => setTimeout(resolve, 50))
            expect(passOverSigns).toBe(0)
        })
        expect(signedFor).toEqual([`0:${S}`])
        expect(exchanged).toEqual([])
        expect(passOver.heldPassOver(HEIGHT)).toEqual({})
        // The rest of endConsensusRoutine ran: the attempt's instance is gone.
        expect((managers as any).instances.has(HEIGHT)).toBe(false)
        expect(errors.mock.calls.map(([message]: [string]) => message)).toEqual([
            `[SECRETARY] Pass-over at block ${HEIGHT} failed: refusing to sign: key seen elsewhere`,
        ])
        expect((await passOver.managePassOver(N, [HEIGHT, signedBy(S, [S, N, B])])).result).toBe(200)
        const { manager: second, ms } = await draw()
        expect(second.shard.secretaryKey).toBe(N)
        expect(ms).toBeLessThan(500)
        await end(second)
    })
})

describe("secretaryPassOver: the size of an exchange", () => {
    /** `base`, padded to `count` statements with unsigned ones about N in laps 1 and up. */
    function padded(base: Statements, count: number): Statements {
        const out: Statements = { ...base }
        for (let lap = 1; Object.keys(out).length < count; lap++) out[`${lap}:${N}`] = {}
        return out
    }

    /** The distinct statements (messages) `verify` checked since the last call, then clears it. */
    function statementsChecked(verify: { mock: { calls: unknown[][] }; mockClear: () => void }): number {
        const messages = new Set(
            verify.mock.calls.map(([signed]) => untext.decode((signed as { message: Uint8Array }).message)),
        )
        verify.mockClear()
        return messages.size
    }

    test("takes in an over-long one in lap order up to a statement per member in each lap up to the open one and the next", async () => {
        // A committee of four and open lap 0: eight statements at most.
        const first = await attempt()
        const verify = spyOn(pool, "verify")
        try {
            const over = await passOver.managePassOver(N, [HEIGHT, padded(signedBy(S, [N, B, US]), 9)])
            expect(over.result).toBe(200)
            // The lap-0 statement comes first and is checked; the unsigned padding has nothing to check.
            expect(verify).toHaveBeenCalledTimes(3)
            expect(passOver.passedOverAt(HEIGHT, 0).has(S)).toBe(true)
            expect(Object.keys(passOver.heldPassOver(HEIGHT))).toEqual([`0:${S}`])
        } finally {
            verify.mockRestore()
        }
        await end(first)
    })

    test("a map padded with many entries checks no more statements than the bound", async () => {
        // A committee of four and open lap 0: eight statements at most.
        const first = await attempt()
        const verify = spyOn(pool, "verify")
        try {
            // A hundred spellings of the lap-0 statement about S ("0", "00", ...),
            // each with B's key and N's signature, which does not verify. Only
            // the spelling a node writes, "0", is read: one check.
            const wrong = statement(N, S)[`0:${S}`][N]
            const spellings: Statements = {}
            for (let i = 1; i <= 100; i++) spellings[`${"0".repeat(i)}:${S}`] = { [B]: wrong }
            await passOver.managePassOver(N, [HEIGHT, spellings])
            expect(verify).toHaveBeenCalledTimes(1)
            verify.mockClear()
            expect(passOver.heldPassOver(HEIGHT)).toEqual({})

            // A quorum's statements that S is passed over in each of laps 0 to 49:
            // only the open lap, 0, and the next are read; lap 0 opens lap 1.
            const laps: Statements = {}
            for (let lap = 49; lap >= 0; lap--) {
                const key = `${lap}:${S}`
                laps[key] = Object.assign({}, ...[N, B, S].map(s => statement(s, S, { lap })[key]))
            }
            await passOver.managePassOver(N, [HEIGHT, laps])
            expect(statementsChecked(verify)).toBe(2)
            expect(passOver.passedOverAt(HEIGHT, 1).has(S)).toBe(true)
            expect(passOver.passedOverAt(HEIGHT, 2).size).toBe(0)
        } finally {
            verify.mockRestore()
        }
        await end(first)
    })

    test("a node restarted at lap 0 takes in the requests of a member at lap 3, checking at most its bound per request", async () => {
        // US passes over every member in laps 0, 1 and 2, then S and N in lap 3.
        answer = cosign
        for (let i = 0; i < 3 * DRAW.length + 2; i++) await end(await attempt())
        const ahead = passOver.heldPassOver(HEIGHT)
        expect(Object.keys(ahead)).toHaveLength(14)
        expect((await draw()).manager.shard.secretaryKey).toBe(B)

        // The process restarts: nothing in memory, so its draw is the base one.
        ;(managers as any).instances.clear()
        passOver.__resetPassOver()
        answer = () => ({})
        expect((await draw()).manager.shard.secretaryKey).toBe(S)

        const verify = spyOn(pool, "verify")
        try {
            // A member at lap 3 sends its map. At open lap 0 the bound is
            // 4 x 2 = 8: laps 0 and 1 are taken in, and the draw is in lap 2.
            expect((await passOver.managePassOver(N, [HEIGHT, ahead])).result).toBe(200)
            expect(statementsChecked(verify)).toBe(8)
            expect((await draw()).manager.shard.secretaryKey).toBe(S)
            expect(passOver.passedOverAt(HEIGHT, 1).size).toBe(4)
            expect(passOver.passedOverAt(HEIGHT, 2).size).toBe(0)

            // Its next exchange: open lap 2, bound 4 x 4 = 16. Laps 0 and 1 are
            // already recorded and not checked again; laps 2 and 3 are taken in.
            await passOver.managePassOver(N, [HEIGHT, ahead])
            expect(statementsChecked(verify)).toBe(6)
            expect((await draw()).manager.shard.secretaryKey).toBe(B)
            expect(passOver.heldPassOver(HEIGHT)).toEqual(ahead)
        } finally {
            verify.mockRestore()
        }
    }, SLOW)

    /**
     * N holds every member's statement for each target of laps 0, 1 and 2 and
     * for S and N in lap 3 (14 statements, its draw B in lap 3), with
     * signatures of an ed25519 signature's size, so each answer's size is a
     * real one. A second copy of the module is N's memory. N's own draws leave
     * US out, so US hears from N only in N's answers, which are what N's
     * managePassOver answers; S and B hold nothing. US then restarts empty.
     */
    async function memberAtLap3(): Promise<Statements> {
        realSize = true
        // US passes over every member in laps 0, 1 and 2, then S and N in lap 3.
        answer = cosign
        for (let i = 0; i < 3 * DRAW.length + 2; i++) await end(await attempt())
        const ahead = passOver.heldPassOver(HEIGHT)
        expect(Object.keys(ahead)).toHaveLength(14)
        expect((await draw()).manager.shard.secretaryKey).toBe(B)

        const peerCopy = "../routines/passOver.ts?peer"
        const atN = (await import(peerCopy)) as typeof passOver
        atN.__resetPassOver()
        atN.openPassOver(HEIGHT, SEED, DRAW)
        await atN.admitPassOver(HEIGHT, ahead)
        await atN.admitPassOver(HEIGHT, ahead)
        expect(atN.heldPassOver(HEIGHT)).toEqual(ahead)

        // The process restarts: nothing in memory, so its draw is the base one.
        ;(managers as any).instances.clear()
        passOver.__resetPassOver()
        expect(passOver.heldPassOver(HEIGHT)).toEqual({})
        answer = async (identity, sent) => {
            if (identity !== N) return {}
            const reply = await atN.managePassOver(US, [HEIGHT, sent])
            return (reply.extra as { statements: Statements }).statements
        }
        replies = []
        signedFor.length = 0
        return ahead
    }

    test("a node restarted at lap 0 reaches the draw of a member at lap 3 through its own exchanges, each answer within the reply limit", async () => {
        const ahead = await memberAtLap3()
        // All 14 in one answer are over the reply limit, two laps of
        // statements (8 x 5 x 256 bytes): such an answer fails the call.
        const whole = { result: 200, response: "Pass-over statements taken", require_reply: false, extra: { statements: ahead } }
        expect(Buffer.byteLength(JSON.stringify(whole))).toBeGreaterThan(8 * 5 * 256)
        // The laps of each request US sends N.
        const requested: number[][] = []
        const toN = answer
        answer = (identity, sent) => {
            if (identity === N) requested.push(lapsOf(sent))
            return toN(identity, sent)
        }

        const verify = spyOn(pool, "verify")
        try {
            // Exchange 1: US signs S in lap 0 and sends lap 0. N answers laps
            // 0 and 1, 8 statements, within 8 x 5 x 256 bytes.
            const first = await attempt()
            expect(first.shard.secretaryKey).toBe(S)
            await end(first)
            expect(statementsChecked(verify)).toBe(8)
            expect(passOver.passedOverAt(HEIGHT, 1).size).toBe(4)
            expect(passOver.passedOverAt(HEIGHT, 2).size).toBe(0)

            // Exchange 2: the draw is S in lap 2; US sends laps 1 and 2 only.
            // N counts from lap 1 and answers laps 2 and 3, 6 statements,
            // within the same 8 x 5 x 256 bytes.
            const second = await attempt()
            expect(second.shard.secretaryKey).toBe(S)
            await end(second)
            expect(statementsChecked(verify)).toBe(6)
            expect(passOver.heldPassOver(HEIGHT)).toEqual(ahead)
            // N's draw: B, in lap 3.
            expect((await draw()).manager.shard.secretaryKey).toBe(B)
        } finally {
            verify.mockRestore()
        }
        expect(requested).toEqual([[0], [1, 2]])
        const fromN = replies.filter(r => r.identity === N)
        expect(fromN.map(r => r.limit)).toEqual([8 * 5 * 256, 8 * 5 * 256])
        for (const reply of fromN) {
            expect(reply.bytes).toBeLessThanOrEqual(reply.limit)
            expect(reply.taken).toBe(true)
        }
    }, SLOW)

    test("a node that holds part of a lap gets the rest of that lap in the answer, and reaches the member's draw", async () => {
        const ahead = await memberAtLap3()
        // US restarted and then took in lap 0 and S and N of lap 1 (from a
        // member's request), so its draw is B in lap 1, with lap 2 open.
        const part: Statements = {}
        for (const key of [`0:${S}`, `0:${N}`, `0:${B}`, `0:${US}`, `1:${S}`, `1:${N}`]) part[key] = ahead[key]
        expect((await draw()).manager.shard.secretaryKey).toBe(S)
        await passOver.managePassOver(N, [HEIGHT, part])
        expect(passOver.heldPassOver(HEIGHT)).toEqual(part)

        // Exchange 1: US signs B in lap 1; N answers laps 1 and 2, B and US of
        // lap 1 included. Exchange 2: US signs S in lap 3; N answers lap 3.
        for (let i = 0; i < 2; i++) await end(await attempt())
        expect(signedFor).toEqual([`1:${B}`, `3:${S}`])
        expect(passOver.heldPassOver(HEIGHT)).toEqual(ahead)
        expect((await draw()).manager.shard.secretaryKey).toBe(B)
        expect(passOver.passedOverAt(HEIGHT, 3)).toEqual(new Set([S, N]))
        for (const reply of replies.filter(r => r.identity === N)) expect(reply.taken).toBe(true)
    }, SLOW)

    test("answers with the caller's draw lap and the next, counted in the caller's map, whatever else it holds", async () => {
        // US holds laps 0, 1 and 2 in full and S and N in lap 3.
        answer = cosign
        for (let i = 0; i < 3 * DRAW.length + 2; i++) await end(await attempt())
        const ahead = passOver.heldPassOver(HEIGHT)
        const laps = (map: Statements) => [...new Set(Object.keys(map).map(key => key.split(":")[0]))].sort()
        const answered = async (sent: unknown) =>
            ((await passOver.managePassOver(N, [HEIGHT, sent])).extra as { statements: Statements }).statements

        // A caller that sends nothing, or junk, is at lap 0: laps 0 and 1.
        for (const sent of [undefined, null, {}, 7, "junk", [1, 2]]) {
            expect(laps(await answered(sent))).toEqual(["0", "1"])
        }
        // A caller with lap 0 in full and S and N passed over in lap 1 draws in
        // lap 1: laps 1 and 2, so it gets B and US of lap 1 too.
        const partial: Statements = {}
        for (const key of [`0:${S}`, `0:${N}`, `0:${B}`, `0:${US}`, `1:${S}`, `1:${N}`]) partial[key] = ahead[key]
        const answer1 = await answered(partial)
        expect(laps(answer1)).toEqual(["1", "2"])
        expect(answer1[`1:${B}`]).toEqual(ahead[`1:${B}`])
        // A caller with laps 0 and 1 in full: laps 2 and 3.
        const upTo1 = Object.fromEntries(Object.entries(ahead).filter(([key]) => /^[01]:/.test(key)))
        expect(laps(await answered(upTo1))).toEqual(["2", "3"])
        // With laps 0 to 2 in full it draws in lap 3: lap 3 alone is held.
        const upTo2 = Object.fromEntries(Object.entries(ahead).filter(([key]) => !key.startsWith("3:")))
        expect(laps(await answered(upTo2))).toEqual(["3"])
        // Fewer than a quorum of signers under a key do not count: lap 0.
        const thin = { [`0:${S}`]: { [N]: "x", [B]: "y" } }
        expect(laps(await answered(thin))).toEqual(["0", "1"])
        // Our own record is unchanged by what a caller claims.
        expect(passOver.heldPassOver(HEIGHT)).toEqual(ahead)
    }, SLOW)

    test("counts only signer maps in the caller's map: a string, an array, or a map with a value that is not a string, is no signers", async () => {
        // US holds lap 0 in full and S and N in lap 1.
        answer = cosign
        for (let i = 0; i < DRAW.length + 2; i++) await end(await attempt())
        const ours = passOver.heldPassOver(HEIGHT)
        const laps = (map: Statements) => [...new Set(Object.keys(map).map(key => key.split(":")[0]))].sort()
        // The caller's lap 0 in full, but with `value` under the first member's key.
        const lap0With = (value: unknown) => ({
            [`0:${S}`]: value,
            [`0:${N}`]: ours[`0:${N}`],
            [`0:${B}`]: ours[`0:${B}`],
            [`0:${US}`]: ours[`0:${US}`],
        })
        const answered = async (sent: unknown) => {
            const started = performance.now()
            const reply = await passOver.managePassOver(N, [HEIGHT, sent])
            const statements = (reply.extra as { statements: Statements }).statements
            return { result: reply.result, laps: laps(statements), ms: performance.now() - started }
        }

        // With S's signers as held, lap 0 is full: the caller draws in lap 1.
        expect((await answered(lap0With(ours[`0:${S}`]))).laps).toEqual(["1"])
        const values: unknown[] = [
            "x".repeat(4 * 1024 * 1024),
            new Array(2 * 1024 * 1024).fill(1),
            { ...ours[`0:${S}`], [N]: { signature: ours[`0:${S}`][N] } },
        ]
        for (const value of values) {
            // S's key counts as no signers: the caller draws in lap 0.
            const reply = await answered(lap0With(value))
            expect(reply.result).toBe(200)
            expect(reply.laps).toEqual(["0", "1"])
            expect(reply.ms).toBeLessThan(200)
        }
        expect(passOver.heldPassOver(HEIGHT)).toEqual(ours)
    }, SLOW)

    test("asks each member over HTTP for a reply no larger than such a record, and takes in an over-long one in lap order", async () => {
        answer = (identity, sent) => padded(cosign(identity, sent), 9)
        await end(await attempt())
        // Eight statements, each a key and four signers' signatures, 256 bytes apiece.
        expect(exchangeOptions).toHaveLength(3)
        for (const options of exchangeOptions) {
            expect(options).toMatchObject({ protocol: "http", maxResponseBytes: 8 * 5 * 256 })
        }
        expect(Object.keys(passOver.heldPassOver(HEIGHT))).toEqual([`0:${S}`])
        expect(Object.keys(passOver.heldPassOver(HEIGHT)[`0:${S}`]).sort()).toEqual([...DRAW].sort())
    })

    test("reads no more entries of a padded map than the bound, and takes in the statements within it", async () => {
        const first = await attempt()
        // Fifty thousand entries in laps past the bound, and N's and B's statements about S in lap 0.
        const map: Statements = {}
        for (let lap = 2; lap < 50_002; lap++) map[`${lap}:${N}`] = {}
        Object.assign(map, signedBy(S, [N, B]))
        let reads = 0
        const counted = new Proxy(map, {
            get: (target, key) => {
                if (typeof key === "string") reads++
                return Reflect.get(target, key)
            },
        })
        expect((await passOver.managePassOver(N, [HEIGHT, counted])).result).toBe(200)
        // A committee of four and open lap 0: eight entries at most.
        expect(reads).toBeLessThanOrEqual(8)
        expect(Object.keys(passOver.heldPassOver(HEIGHT)[`0:${S}`])).toEqual([N, B])
        await end(first)
    })

    test("a member slow to answer the exchange is not marked offline for it", async () => {
        answer = cosign
        await end(await attempt())
        expect(exchangeOptions).toHaveLength(3)
        for (const options of exchangeOptions) expect(options.offlineOnTimeout).toBe(false)
    })
})

describe("secretaryPassOver: a request carries the sender's draw lap and the one before", () => {
    // Signatures of an ed25519 signature's size, so each answer's size is a real one.
    beforeEach(() => {
        realSize = true
    })

    /** S's, N's and B's statements (a quorum) that each member is passed over in laps `from` to `to - 1`. */
    function fullLaps(from: number, to: number): Statements {
        const out: Statements = {}
        for (let lap = from; lap < to; lap++) {
            for (const target of DRAW) {
                const key = `${lap}:${target}`
                out[key] = Object.assign({}, ...[S, N, B].map(s => statement(s, target, { lap })[key]))
            }
        }
        return out
    }

    /** `map` taken into `node`'s record over as many requests as its bound needs. */
    async function holdAll(node: typeof passOver, map: Statements): Promise<void> {
        const count = () => Object.keys(node.heldPassOver(HEIGHT)).length
        for (let i = 0; i < 1_000 && count() < Object.keys(map).length; i++) {
            await node.admitPassOver(HEIGHT, map)
        }
        expect(node.heldPassOver(HEIGHT)).toEqual(map)
    }

    /** N's memory, a second copy of the module, holding `map`; N answers US's exchanges with its real managePassOver. */
    let requests: number[][]
    let answers: number[][]
    async function nHolding(map: Statements): Promise<typeof passOver> {
        const peerCopy = "../routines/passOver.ts?peer"
        const atN = (await import(peerCopy)) as typeof passOver
        atN.__resetPassOver()
        atN.openPassOver(HEIGHT, SEED, DRAW)
        await holdAll(atN, map)
        requests = []
        answers = []
        answer = async (identity, sent) => {
            if (identity !== N) return {}
            requests.push(lapsOf(sent))
            const reply = await atN.managePassOver(US, [HEIGHT, sent])
            const statements = (reply.extra as { statements: Statements }).statements
            answers.push(lapsOf(statements))
            return statements
        }
        return atN
    }

    test("the same request at lap 300 as at lap 3 but for the digits of the laps, and the same reply limit", async () => {
        const sent: Statements[] = []
        answer = (_identity, statements) => {
            sent.push(statements)
            return {}
        }
        // US holds `laps` laps in full: its draw is S in the next.
        const requestAt = async (laps: number): Promise<Statements> => {
            asNode(US)
            passOver.openPassOver(HEIGHT, SEED, DRAW)
            await holdAll(passOver, fullLaps(0, laps))
            sent.length = 0
            exchangeOptions = []
            await end(await attempt())
            expect(signedFor.at(-1)).toBe(`${laps}:${S}`)
            expect(sent).toHaveLength(3)
            for (const options of exchangeOptions) expect(options.maxResponseBytes).toBe(8 * 5 * 256)
            return sent[0]
        }
        const bytes = (map: Statements) => Buffer.byteLength(JSON.stringify(map))

        const at3 = await requestAt(3)
        const at300 = await requestAt(300)
        expect(lapsOf(at3)).toEqual([2, 3])
        expect(lapsOf(at300)).toEqual([299, 300])
        // Five statements each: four of the lap before (S, N and B signed),
        // and US's own in the draw lap. Each key's lap has two digits more.
        for (const request of [at3, at300]) {
            expect(Object.values(request).map(signers => Object.keys(signers).length)).toEqual([3, 3, 3, 3, 1])
        }
        expect(bytes(at300) - bytes(at3)).toBe(5 * 2)
        // Every statement held at lap 300, as a request carried before, is 240 times as many.
        expect(Object.keys(passOver.heldPassOver(HEIGHT))).toHaveLength(300 * 4 + 1)
        expect(bytes(passOver.heldPassOver(HEIGHT))).toBeGreaterThan(200 * bytes(at300))
    }, SLOW)

    test("a two-lap request at lap 1,000 is taken in at once: the open lap is counted again only past it", async () => {
        // US holds laps 0 to 999 in full (taken in two laps per request): its open lap is 1,000.
        passOver.openPassOver(HEIGHT, SEED, DRAW)
        await holdAll(passOver, fullLaps(0, 1_000))
        // N's request: lap 999, and S and N passed over in lap 1,000.
        const lap1000 = fullLaps(1_000, 1_001)
        const sent = { ...fullLaps(999, 1_000), [`1000:${S}`]: lap1000[`1000:${S}`], [`1000:${N}`]: lap1000[`1000:${N}`] }
        const started = performance.now()
        const reply = await passOver.managePassOver(N, [HEIGHT, sent])
        const ms = performance.now() - started
        expect(lapsOf((reply.extra as { statements: Statements }).statements)).toEqual([1_000])
        expect(passOver.passedOverAt(HEIGHT, 1_000)).toEqual(new Set([S, N]))
        // Counting the open lap again at each of the 1,000 laps before (a million counts) takes seconds.
        expect(ms).toBeLessThan(200)
    }, SLOW)

    test("a node several laps behind catches up two laps per exchange, each request carrying two laps", async () => {
        // N holds laps 0 to 6 in full and S and N passed over in lap 7: its draw is B in lap 7.
        const lap7 = fullLaps(7, 8)
        delete lap7[`7:${B}`]
        delete lap7[`7:${US}`]
        await nHolding({ ...fullLaps(0, 7), ...lap7 })
        // US holds laps 0 and 1 in full: its draw is S in lap 2.
        passOver.openPassOver(HEIGHT, SEED, DRAW)
        await holdAll(passOver, fullLaps(0, 2))

        for (let i = 0; i < 3; i++) await end(await attempt())
        expect(signedFor).toEqual([`2:${S}`, `4:${S}`, `6:${S}`])
        // Each request: the draw lap and the one before. N counts from that
        // lap and answers the draw lap and the next.
        expect(requests).toEqual([[1, 2], [3, 4], [5, 6]])
        expect(answers).toEqual([[2, 3], [4, 5], [6, 7]])
        expect(passOver.passedOverAt(HEIGHT, 7)).toEqual(new Set([S, N]))
        expect((await draw()).manager.shard.secretaryKey).toBe(B)
        for (const reply of replies.filter(r => r.identity === N)) expect(reply.taken).toBe(true)
    }, SLOW)

    test("a node ahead of the member it asks still learns that member's statements in its draw lap", async () => {
        // N holds laps 0 and 1 in full, S, N and B passed over in lap 2 (its
        // draw: US in lap 2), and N passed over in lap 3.
        const lap2 = fullLaps(2, 3)
        delete lap2[`2:${US}`]
        const atN = await nHolding({ ...fullLaps(0, 2), ...lap2, [`3:${N}`]: fullLaps(3, 4)[`3:${N}`] })
        // US holds laps 0 to 2 in full and S passed over in lap 3: its draw is N in lap 3.
        passOver.openPassOver(HEIGHT, SEED, DRAW)
        await holdAll(passOver, { ...fullLaps(0, 3), [`3:${S}`]: fullLaps(3, 4)[`3:${S}`] })

        const first = await attempt()
        expect(first.shard.secretaryKey).toBe(N)
        await end(first)
        expect(signedFor).toEqual([`3:${N}`])
        // US sends laps 2 and 3; N counts from lap 2, so US's draw is lap 3,
        // and answers with its lap 3: the quorum for N in it.
        expect(requests).toEqual([[2, 3]])
        expect(answers).toEqual([[3]])
        expect(passOver.passedOverAt(HEIGHT, 3)).toEqual(new Set([S, N]))
        expect((await draw()).manager.shard.secretaryKey).toBe(B)
        // N took in lap 2 in full from the request.
        expect(atN.passedOverAt(HEIGHT, 2).size).toBe(4)
    })

    test("a forged lowest lap only chooses which two of our laps come back, at once, and records nothing", async () => {
        // US holds laps 0 to 2 in full and S passed over in lap 3: its open lap is 4.
        passOver.openPassOver(HEIGHT, SEED, DRAW)
        const ours = { ...fullLaps(0, 3), [`3:${S}`]: fullLaps(3, 4)[`3:${S}`] }
        await holdAll(passOver, ours)
        // Every member passed over in `lap`, by signatures that do not verify (US's is not held).
        const forged = (lap: number, members = DRAW) =>
            Object.fromEntries(members.map(m => [`${lap}:${m}`, { [US]: "0x00", [S]: "0x00", [N]: "0x00" }]))
        const answered = async (sent: unknown) => {
            const started = performance.now()
            const reply = await passOver.managePassOver(N, [HEIGHT, sent])
            const statements = (reply.extra as { statements: Statements }).statements
            return { result: reply.result, laps: lapsOf(statements), ms: performance.now() - started }
        }

        // Laps above any we hold, 2^53 among them (where lap + 1 is lap), and
        // keys a node does not write, are not counted from: laps 0 and 1 come
        // back, as to a node that sends nothing.
        const high = { ...forged(2 ** 53 - 1), ...forged(2 ** 53), ...forged(5) }
        const unwritten = {
            ...Object.fromEntries([`-1:${S}`, `01:${S}`, `1e0:${S}`, `1.0:${S}`, ` 1:${S}`, `1:${S} `].map(k => [k, {}])),
            ...forged(1, [OUTSIDER]),
            ...forged(2, [OUTSIDER]),
        }
        for (const sent of [high, unwritten]) {
            const reply = await answered(sent)
            expect(reply.result).toBe(200)
            expect(reply.laps).toEqual([0, 1])
            expect(reply.ms).toBeLessThan(200)
        }
        // Forged laps 1 and 2 in full: counted from lap 1, lap 3 comes back,
        // what any member drawing in lap 3 is answered.
        const reply = await answered({ ...forged(1), ...forged(2) })
        expect(reply.laps).toEqual([3])
        expect(passOver.heldPassOver(HEIGHT)).toEqual(ours)
    })
})

describe("secretaryPassOver: a request is read until its first statement that does not verify", () => {
    /** 64 bytes that are no member's signature of anything. */
    const unsigned = "0x" + "ab".repeat(64)

    test("a request whose every statement, by every member under every key, does not verify: one key's signers checked, nothing recorded", async () => {
        const first = await attempt()
        const verify = spyOn(pool, "verify")
        try {
            // Every member's key with bytes that do not verify, about every member, in laps 0 and 1.
            const map: Statements = {}
            for (const lap of [0, 1]) {
                for (const secretary of DRAW) {
                    map[`${lap}:${secretary}`] = Object.fromEntries(DRAW.map(signer => [signer, unsigned]))
                }
            }
            expect((await passOver.managePassOver(N, [HEIGHT, map])).result).toBe(200)
            // The first key's signers: at most one check per committee member.
            expect(verify).toHaveBeenCalledTimes(DRAW.length)
            expect(passOver.heldPassOver(HEIGHT)).toEqual({})

            // Sent again, it costs no more than that again; nothing is recorded.
            verify.mockClear()
            await passOver.managePassOver(N, [HEIGHT, map])
            expect(verify).toHaveBeenCalledTimes(DRAW.length)
            expect(passOver.heldPassOver(HEIGHT)).toEqual({})
        } finally {
            verify.mockRestore()
        }
        await end(first)
    })

    test("takes in what verified under that key and reads no later key; sent alone, a later key is taken in", async () => {
        const first = await attempt()
        // N's statement about S beside B's key with bytes that do not verify; after it, a quorum's statements about N.
        const map: Statements = {
            [`0:${S}`]: { ...statement(N, S)[`0:${S}`], [B]: unsigned },
            ...signedBy(N, [S, N, B]),
        }
        expect((await passOver.managePassOver(N, [HEIGHT, map])).result).toBe(200)
        expect(passOver.heldPassOver(HEIGHT)).toEqual(statement(N, S))
        expect(passOver.passedOverAt(HEIGHT, 0).has(N)).toBe(false)

        await passOver.managePassOver(N, [HEIGHT, signedBy(N, [S, N, B])])
        expect(passOver.passedOverAt(HEIGHT, 0).has(N)).toBe(true)
        await end(first)
    })

    test("a member's map, every statement of it verifying, is taken in full across laps from one request", async () => {
        // US passes over every member in lap 0, then S and N in lap 1.
        answer = cosign
        for (let i = 0; i < DRAW.length + 2; i++) await end(await attempt())
        const relayed = passOver.heldPassOver(HEIGHT)
        expect(Object.keys(relayed)).toHaveLength(6)

        // B, starting empty, takes in all of it from one request by US.
        asNode(B)
        ;(managers as any).instances.clear()
        answer = () => ({})
        expect((await draw()).manager.shard.secretaryKey).toBe(S)
        const verify = spyOn(pool, "verify")
        try {
            expect((await passOver.managePassOver(US, [HEIGHT, relayed])).result).toBe(200)
            // Six statements, each signed by the four members: every signature checked once.
            expect(verify).toHaveBeenCalledTimes(6 * DRAW.length)
        } finally {
            verify.mockRestore()
        }
        expect(passOver.heldPassOver(HEIGHT)).toEqual(relayed)
        expect((await draw()).manager.shard.secretaryKey).toBe(B)
    })
})

describe("secretaryPassOver at its activation height H", () => {
    test("making block H on tip H - 1 draws as before without a wait; block H + 1 on tip H draws past", async () => {
        // Activation at H binds from the block made on tip H.
        sharedState.forkConfig = {
            committeeBinding: { activationHeight: 0 },
            secretaryPassOver: { activationHeight: HEIGHT },
        }
        answer = cosign
        // Under the fork the exchange with B would never settle and the next draw would wait.
        hang = new Set([B])
        const first = await attempt()
        expect(first.shard.blockRef).toBe(HEIGHT)
        expect(first.shard.secretaryKey).toBe(S)
        endUnawaited(first)
        const { manager: second, ms } = await draw()
        expect(second.shard.secretaryKey).toBe(S)
        expect(ms).toBeLessThan(500)
        expect(exchanged).toEqual([])
        endUnawaited(second)

        hang = new Set()
        answer = cosignAt(HEIGHT + 1)
        atTip(HEIGHT)
        const third = await attempt()
        expect(third.shard.blockRef).toBe(HEIGHT + 1)
        expect(third.shard.secretaryKey).toBe(S)
        await end(third)
        expect(exchanged.sort()).toEqual([B, N, S].sort())
        const fourth = await attempt()
        expect(fourth.shard.secretaryKey).toBe(N)
        await end(fourth)
    }, SLOW)
})

describe("before secretaryPassOver", () => {
    for (const [name, forks] of [
        ["absent", { committeeBinding: { activationHeight: 0 } }],
        [
            "unscheduled",
            {
                committeeBinding: { activationHeight: 0 },
                secretaryPassOver: { activationHeight: null },
            },
        ],
        [
            "scheduled above the height",
            {
                committeeBinding: { activationHeight: 0 },
                secretaryPassOver: { activationHeight: 102 },
            },
        ],
        ["without committeeBinding", { secretaryPassOver: { activationHeight: 0 } }],
    ] as const) {
        test(`keeps the draw from before the fork (fork ${name})`, async () => {
            sharedState.forkConfig = forks
            answer = cosign
            const drawn: string[] = []
            for (let i = 0; i < 3; i++) {
                const next = await attempt()
                drawn.push(next.shard.secretaryKey)
                await end(next)
            }
            expect(drawn).toEqual([S, S, S])
            expect(exchanged).toEqual([])

            // A secretary that stops serving is replaced by the next member that holds our tip.
            const last = await attempt()
            await last.handleSecretaryGoneOffline(true)
            expect(last.shard.secretaryKey).toBe(N)
            await end(last)
        })

        test(`with S out of our draw and a quorum's statements for N, B and US held, N leads every attempt as before (fork ${name})`, async () => {
            sharedState.forkConfig = forks
            behind = { [S]: 2 }
            passOver.openPassOver(HEIGHT, SEED, [...DRAW])
            for (const passed of [N, B, US]) {
                await passOver.managePassOver(B, [HEIGHT, signedBy(passed, [N, B, US])])
            }
            expect(passOver.passedOverAt(HEIGHT, 0)).toEqual(new Set([N, B, US]))

            // As before the fork: the head of our draw on our tip, N, leads
            // every attempt, and takes its phases; nothing is signed.
            for (let i = 0; i < 2; i++) {
                const next = await attempt()
                expect(next.shard.members.map(m => m.identity)).toEqual([N, B, US])
                expect(next.shard.secretaryKey).toBe(N)
                expect(next.secretary.identity).toBe(N)
                expect(next.ourValidatorPhase).toBeDefined()
                await end(next)
            }
            expect(signedFor).toEqual([])
            expect(exchanged).toEqual([])
        })
    }

    test("a member that sees the head a block behind follows the next member on its tip and signs nothing", async () => {
        sharedState.forkConfig = { committeeBinding: { activationHeight: 0 } }
        behind = { [S]: 1 }
        answer = cosign
        const first = await attempt()
        expect(first.shard.secretaryKey).toBe(N)
        await end(first)
        expect(exchanged).toEqual([])
        expect(passOver.heldPassOver(HEIGHT)).toEqual({})
    })
})

describe("committeeEvidence: the target leads, with no substitute from a member's own view", () => {
    beforeEach(() => {
        sharedState.forkConfig = {
            committeeBinding: { activationHeight: 0 },
            secretaryPassOver: { activationHeight: 0 },
            committeeEvidence: { activationHeight: 0 },
        }
    })

    test("members that see the target's tip differently all follow it", async () => {
        // Before the fork US, seeing S a block behind, followed N.
        const views: Record<string, Record<string, number>> = { [N]: {}, [B]: {}, [US]: { [S]: 1 } }
        const led: Record<string, string> = {}
        for (const identity of [N, B, US]) {
            asNode(identity)
            behind = views[identity]
            const manager = await attempt()
            led[identity] = manager.shard.secretaryKey
            await end(manager)
        }
        expect(led).toEqual({ [N]: S, [B]: S, [US]: S })
    }, SLOW)

    test("a target out of our draw ends the attempt at once, which signs its pass-over", async () => {
        behind = { [S]: 2 }
        const manager = managers.getInstance(HEIGHT, true)
        await expect(manager.initializeShard(SEED, 100)).rejects.toThrow("not a member we can reach")
        expect(manager.shard.secretaryKey).toBe(S)
        await end(manager)
        expect(Object.keys(passOver.heldPassOver(HEIGHT))).toEqual([`0:${S}`])
    })

    test("a secretary that stops serving ends the attempt instead of being replaced", async () => {
        const manager = await attempt()
        expect(manager.shard.secretaryKey).toBe(S)
        await expect(manager.handleSecretaryGoneOffline(true)).rejects.toThrow("ending the attempt for its pass-over")
        expect(manager.shard.secretaryKey).toBe(S)
        await end(manager)
        expect(Object.keys(passOver.heldPassOver(HEIGHT))).toEqual([`0:${S}`])
    })

    test("a secretary that fails our report ends our wait at once, not at the greenlight timeout", async () => {
        const head = sharedState.lastBlockNumber
        const manager = managers.getInstance(head + 1, true)
        await manager.initializeShard(SEED, head)
        ;(manager as any)._greenlight_timeout = 10_000
        await manager.setOurValidatorPhase(1, true)
        const secretary = manager.shard.members.find(m => m.identity === S) as any
        secretary.longCall = async () => ({ result: 500, response: "Max retries reached", require_reply: false, extra: null })

        const started = Date.now()
        expect(await manager.sendOurValidatorPhaseToSecretary(1)).toBe("abortConsensus" as any)
        expect(Date.now() - started).toBeLessThan(2_000)
        await end(manager)
        expect(Object.keys(passOver.heldPassOver(HEIGHT))).toEqual([`0:${S}`])
    })
})
