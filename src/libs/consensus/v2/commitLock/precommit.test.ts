/**
 * The node's own precommit, signed by a started TxValidatorPool: it is
 * given only for the block of the open prevote, only under the lock rule,
 * and only after the lock is durable. The precommitBlockHash handler and
 * the precommit exchange use real ed25519 for every other member.
 */

import { afterAll, beforeAll, beforeEach, afterEach, describe, expect, it, jest, spyOn } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import {
    type Signer,
    type StubChain,
    makeSigner,
    mockCommitteeChain,
} from "../../../../../testing/consensus/committeeTestKit"
import { peerIdentityKey } from "src/libs/network/peerHttpAuth"

const sharedState: Record<string, any> = {
    signingAlgorithm: "ed25519",
    shardSize: 4,
    publicKeyHex: "",
    identityFile: "",
    PROD: false,
    lastBlockNumber: 9,
    lastBlockHash: "hash-9",
    genesisBlockHash: "hash-0",
    forkConfig: {
        quorumParity: { activationHeight: 0 },
        committeeBinding: { activationHeight: 0 },
        commitLock: { activationHeight: 0 },
    },
    identity: { masterSeed: new Uint8Array(128).fill(7) },
}

const chain: StubChain = { peerlist: [], staked: null, tip: 9 }
mockCommitteeChain(sharedState, chain)

const peers = new Map<string, any>()
const offlinePeers = new Map<string, any>()
class StubPeerManager {
    static getInstance() {
        return new StubPeerManager()
    }
    getPeer(id: string) {
        return peers.get(id)
    }
    getOfflinePeers() {
        return Object.fromEntries(offlinePeers)
    }
    // As the peer manager: one entry per key, found by any spelling of it
    getOfflinePeer(id: string) {
        return offlinePeers.get(peerIdentityKey(id))
    }
}
jest.mock("src/libs/peer/PeerManager", () => ({ __esModule: true, default: StubPeerManager }))

const metrics = { locks: 0, moves: 0, equivocations: 0 }
jest.mock("@/features/metrics/consensusMetrics", () => ({
    countIncludedTransactions: () => undefined,
    setCommitteeOffline: () => undefined,
    countBlockHashMismatch: () => undefined,
    countConflictingBlock: () => undefined,
    countCommitLock: () => {
        metrics.locks++
    },
    countLockMoved: () => {
        metrics.moves++
    },
    countPrecommitEquivocation: () => {
        metrics.equivocations++
    },
    countMissedSignature: () => undefined,
    countStorageRootSyncMismatch: () => undefined,
    countStorageProofRootMismatch: () => undefined,
    setForkScheduleMismatch: () => undefined,
    setConsensusAbstaining: () => undefined,
}))

const { getBoundCommittee, __resetValidatorCache } = await import("../routines/getShard")
const validatorPool = (
    await import("src/libs/blockchain/validation/txValidatorPool")
).default.getInstance()
const { loadSigningRecord, recordBlockSignature } = await import("src/libs/identity/signingRecord")
const domain = await import("./domain")
const votes = await import("./votes")
const roundState = await import("./roundState")
const lockStore = await import("./lockStore")
const precommit = await import("./precommit")
const forkScheduleWatch = await import("@/libs/peer/routines/forkScheduleWatch")

const H = 10
const R1 = 5000
const R2 = 5010
const X = "a".repeat(64)
const Y = "b".repeat(64)
// A round an hour ahead of every clock, as a faulty secretary could stamp it
const farRound = () => Math.floor(Date.now() / 1000) + 3600
const inputs = {
    previousHash: "hash-9",
    orderedTransactions: ["t1"],
    peerlist: ["p"],
    timestamp: 1500,
}

let node: Signer
let others: Signer[] = []
let committee: string[] = []
let dir: string

async function prevotes(hash: string, round: number, by: Signer[]) {
    const out: Record<string, string> = {}
    for (const s of by) out[s.identity] = await s.sign(domain.prevoteMessage(H, round, hash))
    return out
}

async function precommitsOf(hash: string, round: number, by: Signer[]) {
    const out: Record<string, string> = {}
    for (const s of by) out[s.identity] = await s.sign(domain.precommitMessage(H, round, hash))
    return out
}

function openPrevote(hash: string, round: number) {
    roundState.recordPrevote({ height: H, round, hash, inputs })
}

beforeAll(async () => {
    await validatorPool.start(1)
    const nodeKey = await makeSigner("precommit-node", 7)
    node = {
        identity: nodeKey.identity,
        sign: async message => nodeKey.sign(message),
    }
    others = await Promise.all([1, 2, 3].map(i => makeSigner(`precommit-${i}`, 40 + i)))
})

afterAll(async () => {
    await validatorPool.stop()
})

beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "demos-precommit-"))
    sharedState.identityFile = path.join(dir, ".demos_identity")
    sharedState.publicKeyHex = node.identity
    sharedState.lastBlockNumber = 9
    sharedState.forkConfig.commitLock.activationHeight = 0
    metrics.locks = 0
    metrics.moves = 0
    metrics.equivocations = 0
    chain.peerlist = [node, ...others].map(s => s.identity)
    __resetValidatorCache()
    committee = await getBoundCommittee(9)
    roundState.__resetRoundState()
    precommit.__resetPrecommitState()
    votes.precommitBook.reset()
    peers.clear()
    offlinePeers.clear()
})

afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true })
})

describe("lockAndPrecommit", () => {
    it("draws a committee of the node and three others", () => {
        expect([...committee].sort()).toEqual([node, ...others].map(s => s.identity).sort())
    })

    it("refuses without an open prevote for that block and round", async () => {
        const pol = await prevotes(X, R1, others)
        expect("refused" in (await precommit.lockAndPrecommit({ height: H, round: R1, hash: X, pol }))).toBe(true)

        openPrevote(X, R1)
        expect("refused" in (await precommit.lockAndPrecommit({ height: H, round: R2, hash: X, pol }))).toBe(true)
        expect("refused" in (await precommit.lockAndPrecommit({ height: H, round: R1, hash: Y, pol }))).toBe(true)
        expect(lockStore.loadCommitLock(sharedState.identityFile)).toBeNull()
        expect(loadSigningRecord(sharedState.identityFile)).toBeNull()
    })

    it("refuses once the next attempt has closed the prevote", async () => {
        openPrevote(X, R1)
        await roundState.withLockMutex(() => roundState.closePrevotes())
        const pol = await prevotes(X, R1, others)
        expect("refused" in (await precommit.lockAndPrecommit({ height: H, round: R1, hash: X, pol }))).toBe(true)
    })

    it("locks durably, then signs a precommit that verifies, and records its round", async () => {
        openPrevote(X, R1)
        const pol = await prevotes(X, R1, others)
        const outcome = await precommit.lockAndPrecommit({ height: H, round: R1, hash: X, pol })
        if (!("signature" in outcome)) throw new Error(outcome.refused)

        const lock = lockStore.lockAt(sharedState.identityFile, "hash-0", H)
        expect(lock).toMatchObject({ hash: X, round: R1, pol, inputs })
        expect(loadSigningRecord(sharedState.identityFile)).toMatchObject({ height: H, timestamp: R1, hash: X })
        expect(metrics.locks).toBe(1)

        const signers = await votes.verifiedPrecommitters(H, R1, X, { [node.identity]: outcome.signature }, committee)
        expect([...signers]).toEqual([node.identity])

        // Asked again for the same block and round: the same precommit
        const again = await precommit.lockAndPrecommit({ height: H, round: R1, hash: X, pol })
        expect(again).toEqual(outcome)
        expect(metrics.locks).toBe(1)
    })

    it("does not sign when the lock cannot be written", async () => {
        fs.mkdirSync(lockStore.commitLockPath(sharedState.identityFile))
        openPrevote(X, R1)
        const outcome = await precommit.lockAndPrecommit({
            height: H,
            round: R1,
            hash: X,
            pol: await prevotes(X, R1, others),
        })
        expect("refused" in outcome).toBe(true)
        expect(loadSigningRecord(sharedState.identityFile)).toBeNull()
    })

    it("takes no lock and signs nothing in a round far ahead of the clock", async () => {
        const far = farRound()
        openPrevote(X, far)
        const outcome = await precommit.lockAndPrecommit({
            height: H,
            round: far,
            hash: X,
            pol: await prevotes(X, far, others),
        })
        expect("refused" in outcome && outcome.refused).toContain("ahead of our clock")
        expect(lockStore.loadCommitLock(sharedState.identityFile)).toBeNull()
        expect(loadSigningRecord(sharedState.identityFile)).toBeNull()
        expect(metrics.locks).toBe(0)
    })

    describe("after the lock file was lost, the signing record stands in for it", () => {
        // Precommits X in R1, then loses the lock file and restarts
        async function precommitXThenLoseLock() {
            openPrevote(X, R1)
            const first = await precommit.lockAndPrecommit({ height: H, round: R1, hash: X, pol: await prevotes(X, R1, others) })
            expect("signature" in first).toBe(true)
            fs.rmSync(lockStore.commitLockPath(sharedState.identityFile))
            roundState.__resetRoundState()
            precommit.__resetPrecommitState()
            metrics.locks = 0
        }

        it("keeps the recorded block in its round and restores the lock file", async () => {
            await precommitXThenLoseLock()
            openPrevote(X, R1)
            const pol = await prevotes(X, R1, others)
            const outcome = await precommit.lockAndPrecommit({ height: H, round: R1, hash: X, pol })
            expect("signature" in outcome).toBe(true)
            expect(lockStore.lockAt(sharedState.identityFile, "hash-0", H)).toMatchObject({ hash: X, round: R1, pol, inputs })
        })

        it("moves to another block on a proof of lock from a later round", async () => {
            await precommitXThenLoseLock()
            openPrevote(Y, R2)
            const outcome = await precommit.lockAndPrecommit({ height: H, round: R2, hash: Y, pol: await prevotes(Y, R2, others) })
            expect("signature" in outcome).toBe(true)
            expect(lockStore.lockAt(sharedState.identityFile, "hash-0", H)).toMatchObject({ hash: Y, round: R2 })
            expect(loadSigningRecord(sharedState.identityFile)).toMatchObject({ height: H, timestamp: R2, hash: Y })
            expect(metrics.moves).toBe(1)
        })

        it("refuses another block in a round not above the recorded one", async () => {
            await precommitXThenLoseLock()
            openPrevote(Y, R1)
            const outcome = await precommit.lockAndPrecommit({ height: H, round: R1, hash: Y, pol: await prevotes(Y, R1, others) })
            expect("refused" in outcome).toBe(true)
            expect(lockStore.loadCommitLock(sharedState.identityFile)).toBeNull()
            expect(loadSigningRecord(sharedState.identityFile)).toMatchObject({ height: H, timestamp: R1, hash: X })
        })

        it("refuses every block when the record is above the height", async () => {
            recordBlockSignature(sharedState.identityFile, { genesisHash: "hash-0", height: H + 1, timestamp: R1, hash: X })
            for (const hash of [X, Y]) {
                openPrevote(hash, R2)
                const outcome = await precommit.lockAndPrecommit({ height: H, round: R2, hash, pol: await prevotes(hash, R2, others) })
                expect("refused" in outcome).toBe(true)
            }
            expect(lockStore.loadCommitLock(sharedState.identityFile)).toBeNull()
        })

        it("ignores a record of another chain", async () => {
            await precommitXThenLoseLock()
            sharedState.genesisBlockHash = "other-genesis"
            try {
                openPrevote(Y, R1)
                const outcome = await precommit.lockAndPrecommit({ height: H, round: R1, hash: Y, pol: await prevotes(Y, R1, others) })
                expect("signature" in outcome).toBe(true)
                expect(lockStore.lockAt(sharedState.identityFile, "other-genesis", H)).toMatchObject({ hash: Y, round: R1 })
            } finally {
                sharedState.genesisBlockHash = "hash-0"
            }
        })

        it("judges by the record when an older lock file trails it at the height", async () => {
            // Precommits X in R1, then moves to Y in R2; the lock file is then
            // replaced by the older copy that still holds X in R1
            openPrevote(X, R1)
            expect("signature" in (await precommit.lockAndPrecommit({ height: H, round: R1, hash: X, pol: await prevotes(X, R1, others) }))).toBe(true)
            const olderCopy = fs.readFileSync(lockStore.commitLockPath(sharedState.identityFile), "utf8")
            openPrevote(Y, R2)
            expect("signature" in (await precommit.lockAndPrecommit({ height: H, round: R2, hash: Y, pol: await prevotes(Y, R2, others) }))).toBe(true)
            fs.writeFileSync(lockStore.commitLockPath(sharedState.identityFile), olderCopy)
            roundState.__resetRoundState()
            precommit.__resetPrecommitState()
            metrics.locks = 0
            metrics.moves = 0

            // Against the record (Y in R2) a precommit for X needs a later
            // proof of lock and moves the lock; the older copy would call it
            // a relock of X
            openPrevote(X, R2 + 10)
            const outcome = await precommit.lockAndPrecommit({ height: H, round: R2 + 10, hash: X, pol: await prevotes(X, R2 + 10, others) })
            expect("signature" in outcome).toBe(true)
            expect(metrics.moves).toBe(1)
            expect(metrics.locks).toBe(0)
            expect(lockStore.lockAt(sharedState.identityFile, "hash-0", H)).toMatchObject({ hash: X, round: R2 + 10 })
        })

        it("restores the recorded block over a lock for another block in the same round", async () => {
            // A lock for X in R2 that was never signed, beside a signed
            // precommit for Y in R2: the record is what binds us
            recordBlockSignature(sharedState.identityFile, { genesisHash: "hash-0", height: H, timestamp: R2, hash: Y })
            lockStore.writeCommitLock(sharedState.identityFile, {
                genesisHash: "hash-0",
                height: H,
                hash: X,
                round: R2,
                pol: {},
                inputs,
                lockedAt: 1,
            })
            openPrevote(Y, R2)
            const outcome = await precommit.lockAndPrecommit({ height: H, round: R2, hash: Y, pol: await prevotes(Y, R2, others) })
            expect("signature" in outcome).toBe(true)
            expect(lockStore.lockAt(sharedState.identityFile, "hash-0", H)).toMatchObject({ hash: Y, round: R2 })
        })

        it("does not hold back the next height", async () => {
            await precommitXThenLoseLock()
            sharedState.lastBlockNumber = H
            roundState.recordPrevote({ height: H + 1, round: R2, hash: Y, inputs })
            const next = await precommit.lockAndPrecommit({ height: H + 1, round: R2, hash: Y, pol: {} })
            expect("signature" in next).toBe(true)
        })
    })

    it("refuses another block while locked, until a later proof of lock moves it", async () => {
        openPrevote(X, R1)
        await precommit.lockAndPrecommit({ height: H, round: R1, hash: X, pol: await prevotes(X, R1, others) })

        // A restart: nothing in memory, the lock on disk
        roundState.__resetRoundState()
        precommit.__resetPrecommitState()

        // A lock written at a later round than the prevote refuses it
        lockStore.writeCommitLock(sharedState.identityFile, {
            ...(lockStore.loadCommitLock(sharedState.identityFile) as any),
            round: R2,
        })
        openPrevote(Y, R1 + 5)
        const refused = await precommit.lockAndPrecommit({
            height: H,
            round: R1 + 5,
            hash: Y,
            pol: await prevotes(Y, R1 + 5, others),
        })
        expect("refused" in refused && refused.refused).toContain("locked on")

        openPrevote(Y, R2 + 10)
        const moved = await precommit.lockAndPrecommit({
            height: H,
            round: R2 + 10,
            hash: Y,
            pol: await prevotes(Y, R2 + 10, others),
        })
        expect("signature" in moved).toBe(true)
        expect(lockStore.lockAt(sharedState.identityFile, "hash-0", H)).toMatchObject({ hash: Y, round: R2 + 10 })
        expect(metrics.moves).toBe(1)
    })
})

describe("precommitBlockHash handler", () => {
    const call = (sender: string, params: unknown[]) => precommit.managePrecommitBlockHash(sender, params)

    it("refuses a sender outside the bound committee", async () => {
        const outsider = await makeSigner("precommit-outsider", 60)
        openPrevote(X, R1)
        const res = await call(outsider.identity, [X, R1, H, await prevotes(X, R1, others), {}])
        expect(res.result).toBe(401)
    })

    it("refuses a forged or insufficient proof of lock", async () => {
        openPrevote(X, R1)
        const forged = await prevotes(X, R1, others)
        const id = others[2].identity
        forged[id] = forged[id].slice(0, -2) + (forged[id].slice(-2) === "00" ? "01" : "00")
        expect((await call(others[0].identity, [X, R1, H, forged, {}])).result).toBe(400)
        expect((await call(others[0].identity, [X, R1, H, await prevotes(X, R2, others), {}])).result).toBe(400)
        expect(lockStore.loadCommitLock(sharedState.identityFile)).toBeNull()
    })

    it("refuses malformed, oversized or wrong-height requests", async () => {
        openPrevote(X, R1)
        const pol = await prevotes(X, R1, others)
        expect((await call(others[0].identity, [X, "r", H, pol, {}])).result).toBe(400)
        expect((await call(others[0].identity, [X, R1, H + 1, pol, {}])).result).toBe(409)
        const big = { ...pol }
        for (let i = 0; i < 5; i++) big[`junk-${i}`] = "00"
        expect((await call(others[0].identity, [X, R1, H, big, {}])).result).toBe(400)
    })

    it("precommits the open prevote's block and answers with every precommit it holds", async () => {
        openPrevote(X, R1)
        const pol = await prevotes(X, R1, others)
        const theirs = await precommitsOf(X, R1, [others[0]])
        const res = await call(others[0].identity, [X, R1, H, pol, theirs])
        expect(res.result).toBe(200)
        const answered = (res.extra as any).precommits
        expect(Object.keys(answered).sort()).toEqual([node.identity, others[0].identity].sort())
        const verified = await votes.verifiedPrecommitters(H, R1, X, answered, committee)
        expect(verified.size).toBe(2)
    })

    it("refuses a round far ahead of the clock before locking", async () => {
        const far = farRound()
        openPrevote(X, far)
        const res = await call(others[0].identity, [X, far, H, await prevotes(X, far, others), {}])
        expect(res.result).toBe(409)
        expect((res.extra as any).message).toBe("Round is ahead of our clock")
        expect(lockStore.loadCommitLock(sharedState.identityFile)).toBeNull()
        expect(loadSigningRecord(sharedState.identityFile)).toBeNull()
    })

    it("refuses an oversized block hash", async () => {
        openPrevote(X, R1)
        const res = await call(others[0].identity, ["a".repeat(200), R1, H, {}, {}])
        expect(res.result).toBe(400)
    })

    it("answers 409 when the lock rule refuses", async () => {
        openPrevote(X, R1)
        await call(others[0].identity, [X, R1, H, await prevotes(X, R1, others), {}])
        openPrevote(Y, R1)
        const res = await call(others[1].identity, [Y, R1, H, await prevotes(Y, R1, others), {}])
        expect(res.result).toBe(409)
    })
})

describe("precommit exchange", () => {
    it("gathers verified precommits into a one-round certificate and reports committed members", async () => {
        openPrevote(X, R1)
        const pol = await prevotes(X, R1, others)
        const own = await precommit.lockAndPrecommit({ height: H, round: R1, hash: X, pol })
        if (!("signature" in own)) throw new Error(own.refused)

        const [a, b, c] = others
        const sent: unknown[][] = []
        const reply = (extra: unknown, result = 200) => ({ result, response: "", require_reply: false, extra })
        peers.set(a.identity, {
            identity: a.identity,
            longCall: async (req: any) => {
                sent.push(req.params[0].params)
                return reply({ precommits: await precommitsOf(X, R1, [a]) })
            },
        })
        // A precommit for another round is not part of this certificate
        peers.set(b.identity, {
            identity: b.identity,
            longCall: async () => reply({ precommits: await precommitsOf(X, R2, [b]) }),
        })
        peers.set(c.identity, {
            identity: c.identity,
            longCall: async () =>
                reply(
                    { message: "Height already committed", committedBlock: { number: H, hash: X } },
                    410,
                ),
        })

        const tally = await precommit.broadcastPrecommit(
            { height: H, round: R1, hash: X, pol },
            own.signature,
            committee,
        )
        expect(Object.keys(tally.certificate).sort()).toEqual([node.identity, a.identity].sort())
        expect(tally.quorum).toBe(3)
        expect(tally.committed.map(r => r.peer.identity)).toEqual([c.identity])
        expect(sent[0]).toEqual([X, R1, H, pol, { [node.identity]: own.signature }])
    })

    it("returns on a quorum without waiting for a member that never answers", async () => {
        openPrevote(X, R1)
        const pol = await prevotes(X, R1, others)
        const own = await precommit.lockAndPrecommit({ height: H, round: R1, hash: X, pol })
        if (!("signature" in own)) throw new Error(own.refused)

        const [a, b, c] = others
        const reply = (extra: unknown) => ({ result: 200, response: "", require_reply: false, extra })
        for (const s of [a, b]) {
            peers.set(s.identity, {
                identity: s.identity,
                longCall: async () => reply({ precommits: await precommitsOf(X, R1, [s]) }),
            })
        }
        peers.set(c.identity, { identity: c.identity, longCall: () => new Promise(() => undefined) })

        const tally = await Promise.race([
            precommit.broadcastPrecommit({ height: H, round: R1, hash: X, pol }, own.signature, committee),
            new Promise<null>(resolve => setTimeout(() => resolve(null), 2000)),
        ])
        if (!tally) throw new Error("the exchange waited on the silent member")
        expect(Object.keys(tally.certificate).sort()).toEqual([node.identity, a.identity, b.identity].sort())
    })

    it("keeps a member that precommits just after the quorum in the certificate", async () => {
        openPrevote(X, R1)
        const pol = await prevotes(X, R1, others)
        const own = await precommit.lockAndPrecommit({ height: H, round: R1, hash: X, pol })
        if (!("signature" in own)) throw new Error(own.refused)

        const [a, b, c] = others
        const reply = (extra: unknown) => ({ result: 200, response: "", require_reply: false, extra })
        for (const s of [a, b]) {
            peers.set(s.identity, {
                identity: s.identity,
                longCall: async () => reply({ precommits: await precommitsOf(X, R1, [s]) }),
            })
        }
        // Answers after the quorum of three is in, well inside the grace
        peers.set(c.identity, {
            identity: c.identity,
            longCall: async () => {
                await Bun.sleep(60)
                return reply({ precommits: await precommitsOf(X, R1, [c]) })
            },
        })

        const tally = await precommit.broadcastPrecommit({ height: H, round: R1, hash: X, pol }, own.signature, committee)
        expect(tally.quorum).toBe(3)
        expect(Object.keys(tally.certificate).sort()).toEqual(committee.slice().sort())
    })

    it("waits for a silent member no longer than the grace after the quorum", async () => {
        openPrevote(X, R1)
        const pol = await prevotes(X, R1, others)
        const own = await precommit.lockAndPrecommit({ height: H, round: R1, hash: X, pol })
        if (!("signature" in own)) throw new Error(own.refused)

        const [a, b, c] = others
        const reply = (extra: unknown) => ({ result: 200, response: "", require_reply: false, extra })
        for (const s of [a, b]) {
            peers.set(s.identity, {
                identity: s.identity,
                longCall: async () => reply({ precommits: await precommitsOf(X, R1, [s]) }),
            })
        }
        peers.set(c.identity, { identity: c.identity, longCall: () => new Promise(() => undefined) })

        const started = Date.now()
        await precommit.broadcastPrecommit({ height: H, round: R1, hash: X, pol }, own.signature, committee)
        const took = Date.now() - started
        expect(took).toBeGreaterThanOrEqual(precommit.PRECOMMIT_GRACE_MIN_MS - 5)
        expect(took).toBeLessThan(precommit.PRECOMMIT_GRACE_MAX_MS + 500)
    })

    it("sizes the grace as long again as the quorum took, within its bounds", () => {
        expect(precommit.precommitGraceMs(0)).toBe(precommit.PRECOMMIT_GRACE_MIN_MS)
        expect(precommit.precommitGraceMs(400)).toBe(400)
        expect(precommit.precommitGraceMs(60_000)).toBe(precommit.PRECOMMIT_GRACE_MAX_MS)
    })

    it("returns when incoming precommits complete the certificate while every send hangs", async () => {
        openPrevote(X, R1)
        const pol = await prevotes(X, R1, others)
        const own = await precommit.lockAndPrecommit({ height: H, round: R1, hash: X, pol })
        if (!("signature" in own)) throw new Error(own.refused)
        for (const s of others) {
            peers.set(s.identity, { identity: s.identity, longCall: () => new Promise(() => undefined) })
        }

        const exchange = precommit.broadcastPrecommit({ height: H, round: R1, hash: X, pol }, own.signature, committee)
        // Two members' own precommit requests reach us meanwhile
        const [a, b] = others
        await votes.admitPrecommits(H, R1, X, await precommitsOf(X, R1, [a]), committee, votes.precommitBook)
        await votes.admitPrecommits(H, R1, X, await precommitsOf(X, R1, [b]), committee, votes.precommitBook)

        const tally = await Promise.race([
            exchange,
            new Promise<null>(resolve => setTimeout(() => resolve(null), 2000)),
        ])
        if (!tally) throw new Error("the exchange waited on its own hanging sends")
        expect(Object.keys(tally.certificate).sort()).toEqual([node.identity, a.identity, b.identity].sort())
    })

    it("returns within the grace when the book already holds a quorum, still sending its precommit", async () => {
        openPrevote(X, R1)
        const pol = await prevotes(X, R1, others)
        const own = await precommit.lockAndPrecommit({ height: H, round: R1, hash: X, pol })
        if (!("signature" in own)) throw new Error(own.refused)
        await votes.admitPrecommits(H, R1, X, await precommitsOf(X, R1, others.slice(0, 2)), committee, votes.precommitBook)

        const asked: string[] = []
        for (const s of others) {
            peers.set(s.identity, {
                identity: s.identity,
                longCall: () => {
                    asked.push(s.identity)
                    return new Promise(() => undefined)
                },
            })
        }
        const tally = await Promise.race([
            precommit.broadcastPrecommit({ height: H, round: R1, hash: X, pol }, own.signature, committee),
            new Promise<null>(resolve => setTimeout(() => resolve(null), 2000)),
        ])
        if (!tally) throw new Error("the exchange waited with a quorum in hand")
        expect(Object.keys(tally.certificate)).toHaveLength(3)
        expect(asked.sort()).toEqual(others.map(s => s.identity).sort())
    })

    it("makes a single attempt at a member marked offline", async () => {
        openPrevote(X, R1)
        const pol = await prevotes(X, R1, others)
        const own = await precommit.lockAndPrecommit({ height: H, round: R1, hash: X, pol })
        if (!("signature" in own)) throw new Error(own.refused)

        const retries = new Map<string, number>()
        const [a, b, c] = others
        for (const s of [a, b, c]) {
            const peer = {
                identity: s.identity,
                longCall: async (_req: unknown, _auth: boolean, options: { retries: number }) => {
                    retries.set(s.identity, options.retries)
                    return { result: 409, response: "", require_reply: false, extra: null }
                },
            }
            if (s === c) offlinePeers.set(s.identity, peer)
            else peers.set(s.identity, peer)
        }
        await precommit.broadcastPrecommit({ height: H, round: R1, hash: X, pol }, own.signature, committee)
        expect(retries.get(c.identity)).toBe(1)
        expect(retries.get(a.identity)).toBe(2)
        expect(retries.get(b.identity)).toBe(2)
    })

    it("reaches a member marked offline that the committee spells in another case", () => {
        const [a, b, c] = others
        for (const s of [a, b]) peers.set(s.identity, { identity: s.identity })
        offlinePeers.set(c.identity, { identity: c.identity })
        const upper = "0x" + c.identity.slice(2).toUpperCase()

        const reached = precommit.committeePeers([node.identity, a.identity, b.identity, upper])
        expect(reached.map(p => p.identity)).toEqual([a.identity, b.identity, c.identity])
    })

    it("asks for a fork schedule comparison when a member refuses or fails the precommit", async () => {
        openPrevote(X, R1)
        const pol = await prevotes(X, R1, others)
        const own = await precommit.lockAndPrecommit({ height: H, round: R1, hash: X, pol })
        if (!("signature" in own)) throw new Error(own.refused)

        const [a, b, c] = others
        const refusing = (s: Signer) => ({
            identity: s.identity,
            longCall: async () => ({ result: 409, response: "", require_reply: false, extra: { reason: "no open prevote" } }),
        })
        peers.set(a.identity, refusing(a))
        peers.set(b.identity, refusing(b))
        peers.set(c.identity, {
            identity: c.identity,
            longCall: async () => {
                throw new Error("timeout")
            },
        })
        const spy = spyOn(forkScheduleWatch, "onShardMemberUnresponsive").mockResolvedValue(undefined)
        try {
            await precommit.broadcastPrecommit({ height: H, round: R1, hash: X, pol }, own.signature, committee)
            expect(spy).toHaveBeenCalledTimes(3)
        } finally {
            spy.mockRestore()
        }
    })
})
