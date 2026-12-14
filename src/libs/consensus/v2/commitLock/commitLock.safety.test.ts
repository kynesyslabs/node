/**
 * The safety argument of the commit lock, played out by a committee of four
 * (q = 3, f = 1) with real ed25519 keys, a lock file per member and the
 * real rules: proof-of-lock checks, the per-member precommit decision, the
 * candidate choice, the getLock reply check and verifyBlock on the result.
 *
 * Round 1: everyone prevotes X. Only A gathers the precommits of B and C,
 * certifies X and commits it; then A is cut off, and D never saw a
 * precommit request. The others time out. In round 2 no certificate for a
 * block other than X can form, and the others converge on X.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, jest } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import {
    type Signer,
    type StubChain,
    makeBlock,
    makeSigner,
    mockCommitteeChain,
} from "../../../../../testing/consensus/committeeTestKit"

const sharedState: Record<string, any> = {
    signingAlgorithm: "ed25519",
    shardSize: 4,
    publicKeyHex: "",
    lastBlockNumber: 9,
    lastBlockHash: "hash-9",
    genesisBlockHash: "hash-0",
    forkConfig: {
        quorumParity: { activationHeight: 0 },
        committeeBinding: { activationHeight: 0 },
        commitLock: { activationHeight: 0 },
    },
    identity: { masterSeed: new Uint8Array(128).fill(7) },
    getBlockTimestampMinDelta: () => 1,
    getBlockTimestampTolerance: () => 60,
}

const chain: StubChain = { peerlist: [], staked: null, tip: 9 }
mockCommitteeChain(sharedState, chain)

jest.mock("@/features/metrics/consensusMetrics", () => ({
    countIncludedTransactions: () => undefined,
    setCommitteeOffline: () => undefined,
    countBlockHashMismatch: () => undefined,
    countConflictingBlock: () => undefined,
    countCommitLock: () => undefined,
    countLockMoved: () => undefined,
    countPrecommitEquivocation: () => undefined,
    countMissedSignature: () => undefined,
    countStorageRootSyncMismatch: () => undefined,
    countStorageProofRootMismatch: () => undefined,
    setForkScheduleMismatch: () => undefined,
    setConsensusAbstaining: () => undefined,
}))
jest.mock("src/libs/utils/calibrateTime", () => ({
    getNetworkTimestamp: () => now,
}))
jest.mock("src/libs/blockchain/validation/verifyBlockTxSignatures", () => ({
    verifyBlockTxSignatures: async () => ({ valid: true }),
}))

const { verifyBlock } = await import("src/libs/blockchain/validation/verifyBlock")
const { getBoundCommittee, __resetValidatorCache } = await import("../routines/getShard")
const validatorPool = (
    await import("src/libs/blockchain/validation/txValidatorPool")
).default.getInstance()
const domain = await import("./domain")
const votes = await import("./votes")
const { precommitUnderLock } = await import("./precommit")
const { readLockReply } = await import("./getLock")
const { chooseCandidates } = await import("./candidate")
const lockStore = await import("./lockStore")
const { prevoteRecordPath, recordPrevoteRound } = await import("./prevoteRecord")
type PrevoteState = import("./roundState").PrevoteState

let now = 2000
const H = 10
const R1 = 5000
const R2 = 5010
// Every member's network clock: past each round the scenarios use
const NOW = 6000

interface Member {
    name: string
    signer: Signer
    file: string
    prevote: PrevoteState | null
    /** Votes this member received, by block and round. */
    prevotesSeen: Map<string, Record<string, string>>
}

const blocks = { X: makeBlock("X"), Xp: makeBlock("X'"), Y: makeBlock("Y"), Z: makeBlock("Z") }
const nonceOf = new Map(Object.entries(blocks).map(([k, b]) => [b.hash, k === "Xp" ? "X'" : k]))
const inputsOf = (hash: string) => ({
    previousHash: "hash-9",
    orderedTransactions: [`tx-of-${hash.slice(0, 8)}`],
    peerlist: ["p"],
    timestamp: 1500,
})

let dir: string
let committee: string[] = []
let A: Member, B: Member, C: Member, D: Member
let all: Member[] = []
let keys: Signer[] = []

function key(hash: string, round: number) {
    return `${round}:${hash}`
}

/**
 * An honest member's prevote, under the rules createBlock applies before
 * signing one: it throws for a round too far ahead of the clock, or below
 * one the member already prevoted in.
 */
async function prevote(m: Member, round: number, hash: string): Promise<[string, string]> {
    const ahead = domain.roundAheadRefusal(round, NOW)
    if (ahead) throw new lockStore.CommitLockError(ahead)
    recordPrevoteRound(m.file, { genesisHash: "hash-0", height: H, round, hash })
    m.prevote = { height: H, round, hash, inputs: inputsOf(hash), open: true }
    return [m.signer.identity, await signedPrevote(m, round, hash)]
}

/** A prevote signature made with the member's key outside its rules. */
async function signedPrevote(m: Member, round: number, hash: string): Promise<string> {
    return await m.signer.sign(domain.prevoteMessage(H, round, hash))
}

/** Deliver prevotes to a member, as the proposeBlockHash exchange does. */
function deliver(m: Member, round: number, hash: string, ...sigs: [string, string][]) {
    const seen = m.prevotesSeen.get(key(hash, round)) ?? {}
    for (const [id, sig] of sigs) seen[id] = sig
    m.prevotesSeen.set(key(hash, round), seen)
}

/** The next attempt starts: the previous prevote can no longer be precommitted. */
function nextAttempt(m: Member) {
    if (m.prevote) m.prevote.open = false
}

/**
 * A precommit request reaching `m`, checked the way the precommitBlockHash
 * handler checks it, and decided by the member's own lock.
 */
async function askPrecommit(m: Member, round: number, hash: string, pol: unknown): Promise<string | null> {
    const verified = await votes.proofOfLock(H, round, hash, pol, committee)
    if (!verified) return null
    const outcome = await precommitUnderLock(
        { height: H, round, hash, pol: verified },
        {
            identityFile: m.file,
            genesisHash: "hash-0",
            production: false,
            now: NOW,
            prevote: m.prevote?.open ? m.prevote : null,
            sign: message => m.signer.sign(message),
        },
    )
    return "signature" in outcome ? outcome.signature : null
}

/** The lock `m` reports to a getLock query, as the asking member reads it. */
async function lockReport(m: Member) {
    const lock = lockStore.lockAt(m.file, "hash-0", H)
    const response = { result: 200, response: "", require_reply: false, extra: { lock } }
    return await readLockReply(response, H, committee, { identity: m.signer.identity }, NOW)
}

/** Step 1: the block `m` prevotes in its next attempt. */
async function candidateOf(m: Member, reports: Awaited<ReturnType<typeof lockReport>>[], fresh: string) {
    nextAttempt(m)
    const own = lockStore.lockAt(m.file, "hash-0", H)
    const options = chooseCandidates(own, reports.filter(r => r !== null))
    return options[0]?.hash ?? fresh
}

async function certifies(hash: string, round: number, signatures: Record<string, string>) {
    const block = makeBlock(nonceOf.get(hash) as string)
    block.validation_data = { signatures, round }
    return (await verifyBlock(block)).valid
}

beforeAll(async () => {
    keys = await Promise.all(["A", "B", "C", "D"].map((n, i) => makeSigner(`safety-${n}`, 70 + i)))
    await validatorPool.start(1)
})

afterAll(async () => {
    await validatorPool.stop()
})

beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "demos-commitlock-safety-"))
    chain.peerlist = keys.map(k => k.identity)
    __resetValidatorCache()
    committee = await getBoundCommittee(9)
    const member = (name: string, i: number): Member => ({
        name,
        signer: keys[i],
        file: path.join(dir, `${name}.identity`),
        prevote: null,
        prevotesSeen: new Map(),
    })
    ;[A, B, C, D] = ["A", "B", "C", "D"].map(member)
    all = [A, B, C, D]
})

afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true })
})

async function roundOneCommitsXAtAOnly() {
    const X = blocks.X.hash
    const pv = await Promise.all(all.map(m => prevote(m, R1, X)))
    // A hears B and C; the others' proposal replies time out
    deliver(A, R1, X, pv[0], pv[1], pv[2])
    deliver(B, R1, X, pv[1])
    deliver(C, R1, X, pv[2])
    deliver(D, R1, X, pv[3])

    const polA = A.prevotesSeen.get(key(X, R1))
    for (const m of [B, C, D]) {
        expect(await votes.proofOfLock(H, R1, X, m.prevotesSeen.get(key(X, R1)), committee)).toBeNull()
    }

    const certificate: Record<string, string> = {}
    for (const m of [A, B, C]) {
        const sig = await askPrecommit(m, R1, X, polA)
        expect(sig).not.toBeNull()
        certificate[m.signer.identity] = sig as string
    }
    expect(await certifies(X, R1, certificate)).toBe(true)
    return certificate
}

describe("commit lock safety with a committee of four", () => {
    it("draws all four members into the bound committee (q = 3)", () => {
        expect([...committee].sort()).toEqual(keys.map(k => k.identity).sort())
        expect(votes.commitQuorum(committee.length)).toBe(3)
    })

    it("lets no certificate for another block form in round 2", async () => {
        const X = blocks.X.hash
        const Xp = blocks.Xp.hash
        await roundOneCommitsXAtAOnly()

        // A is cut off. B and C are locked on X; D is not, and is the
        // faulty member: it forges X' and signs whatever helps it.
        expect(lockStore.lockAt(B.file, "hash-0", H)?.hash).toBe(X)
        expect(lockStore.lockAt(C.file, "hash-0", H)?.hash).toBe(X)
        expect(lockStore.lockAt(D.file, "hash-0", H)).toBeNull()

        // Without any lock exchange, the locked members still prevote X
        expect(await candidateOf(B, [], blocks.Y.hash)).toBe(X)
        expect(await candidateOf(C, [], blocks.Z.hash)).toBe(X)
        const pvB = await prevote(B, R2, X)
        const pvC = await prevote(C, R2, X)
        nextAttempt(D)
        const pvD = await prevote(D, R2, Xp)

        // Everything the faulty member can assemble for X' in round 2
        const forgedPols: unknown[] = [
            Object.fromEntries([pvD]),
            Object.fromEntries([pvD, pvB, pvC]),
            { ...Object.fromEntries([pvD]), [A.signer.identity]: await A.signer.sign(domain.prevoteMessage(H, R1, Xp)) },
            { ...Object.fromEntries([pvD]), ...(await precommitPairs([B, C], R1, X)) },
        ]
        for (const pol of forgedPols) {
            expect(await votes.proofOfLock(H, R2, Xp, pol, committee)).toBeNull()
            for (const m of [B, C]) expect(await askPrecommit(m, R2, Xp, pol)).toBeNull()
        }

        // Even a proof of lock for X' made of real prevotes would not move
        // B: its open prevote is for X, and a move needs a later round.
        expect(await askPrecommit(B, R2, Xp, Object.fromEntries([pvD, pvB, pvC]))).toBeNull()
        expect(lockStore.lockAt(B.file, "hash-0", H)?.hash).toBe(X)

        // At most D's own precommit exists for X': no certificate
        const dOnly = { [D.signer.identity]: await D.signer.sign(domain.precommitMessage(H, R2, Xp)) }
        expect(await certifies(Xp, R2, dOnly)).toBe(false)
    })

    it("converges on X in round 2 once the locks are exchanged", async () => {
        const X = blocks.X.hash
        const certificateR1 = await roundOneCommitsXAtAOnly()

        // getLock from the reachable members; A is cut off
        const reports = await Promise.all([B, C, D].map(lockReport))
        expect(reports.filter(r => r !== null).map(r => [r?.hash, r?.round])).toEqual([
            [X, R1],
            [X, R1],
        ])

        expect(await candidateOf(B, reports, blocks.Y.hash)).toBe(X)
        expect(await candidateOf(C, reports, blocks.Z.hash)).toBe(X)
        expect(await candidateOf(D, reports, blocks.Xp.hash)).toBe(X)

        const pv = await Promise.all([B, C, D].map(m => prevote(m, R2, X)))
        const pol = Object.fromEntries(pv)
        const certificateR2: Record<string, string> = {}
        for (const m of [B, C, D]) {
            const sig = await askPrecommit(m, R2, X, pol)
            expect(sig).not.toBeNull()
            certificateR2[m.signer.identity] = sig as string
        }
        expect(await certifies(X, R2, certificateR2)).toBe(true)

        // Two certificates, one block: A's and the others' agree on X
        expect(await certifies(X, R1, certificateR1)).toBe(true)
        for (const m of [B, C, D]) {
            expect(lockStore.lockAt(m.file, "hash-0", H)).toMatchObject({ hash: X, round: R2 })
        }
    })

    it("does not let a lock report without a valid proof of lock steer a candidate", async () => {
        const Xp = blocks.Xp.hash
        // D claims a lock on X' in a late round, backed only by its own prevote
        lockStore.writeCommitLock(D.file, {
            genesisHash: "hash-0",
            height: H,
            hash: Xp,
            round: R2 + 100,
            pol: Object.fromEntries([await prevote(D, R2 + 100, Xp)]),
            inputs: inputsOf(Xp),
            lockedAt: 1,
        })
        expect(await lockReport(D)).toBeNull()
    })

    it("locks nobody in a round far ahead of the clock, so honest rounds still certify", async () => {
        // A faulty secretary greenlit a far-future round and gathered a full
        // proof of lock for X in it: a lock there would outrank every honest
        // round until the clocks caught up
        const X = blocks.X.hash
        const FAR = NOW + 3600
        const polFar: Record<string, string> = {}
        for (const m of all) polFar[m.signer.identity] = await signedPrevote(m, FAR, X)
        expect(await votes.proofOfLock(H, FAR, X, polFar, committee)).not.toBeNull()
        for (const m of all) {
            await expect(prevote(m, FAR, X)).rejects.toBeInstanceOf(lockStore.CommitLockError)
            // Even a member whose clock let it prevote there takes no lock
            m.prevote = { height: H, round: FAR, hash: X, inputs: inputsOf(X), open: true }
            expect(await askPrecommit(m, FAR, X, polFar)).toBeNull()
            expect(lockStore.lockAt(m.file, "hash-0", H)).toBeNull()
        }

        // Nor is such a lock followed when a member reports one
        lockStore.writeCommitLock(D.file, {
            genesisHash: "hash-0",
            height: H,
            hash: X,
            round: FAR,
            pol: polFar,
            inputs: inputsOf(X),
            lockedAt: 1,
        })
        expect(await lockReport(D)).toBeNull()

        // The next honest round goes through for any block
        const Y = blocks.Y.hash
        for (const m of all) nextAttempt(m)
        const polY = Object.fromEntries(await Promise.all([A, B, C].map(m => prevote(m, R2, Y))))
        const certificate: Record<string, string> = {}
        for (const m of [A, B, C]) {
            const sig = await askPrecommit(m, R2, Y, polY)
            expect(sig).not.toBeNull()
            certificate[m.signer.identity] = sig as string
        }
        expect(await certifies(Y, R2, certificate)).toBe(true)
    })

    it("never acts in a lower round, so prevotes hidden from it cannot certify a second block", async () => {
        // A faulty secretary gathers B, C and D's prevotes for Y in a round
        // and hides them, then drives a lower round to a certificate for X;
        // on the retry the hidden proof of lock would outrank the lock on X
        const X = blocks.X.hash
        const Y = blocks.Y.hash
        const [low, high, retry] = [R1, R2, R2 + 10]
        const hiddenY = Object.fromEntries(await Promise.all([B, C, D].map(m => prevote(m, high, Y))))
        expect(await votes.proofOfLock(H, high, Y, hiddenY, committee)).not.toBeNull()

        // Having prevoted in the higher round, B, C and D sit the lower out
        for (const m of [B, C, D]) {
            nextAttempt(m)
            await expect(prevote(m, low, X)).rejects.toBeInstanceOf(lockStore.CommitLockError)
        }
        const pvA = await prevote(A, low, X)
        expect(await votes.proofOfLock(H, low, X, Object.fromEntries([pvA]), committee)).toBeNull()

        // Even with their keys' prevotes for X in the lower round and a stale
        // open prevote for it, the durable record refuses the precommit
        const polX: Record<string, string> = Object.fromEntries([pvA])
        for (const m of [B, C, D]) polX[m.signer.identity] = await signedPrevote(m, low, X)
        expect(await votes.proofOfLock(H, low, X, polX, committee)).not.toBeNull()
        const certificateX: Record<string, string> = {}
        for (const m of all) {
            m.prevote = { height: H, round: low, hash: X, inputs: inputsOf(X), open: true }
            const sig = await askPrecommit(m, low, X, polX)
            if (sig) certificateX[m.signer.identity] = sig
        }
        expect(Object.keys(certificateX)).toEqual([A.signer.identity])
        expect(await certifies(X, low, certificateX)).toBe(false)
        for (const m of [B, C, D]) expect(lockStore.lockAt(m.file, "hash-0", H)).toBeNull()

        // The retry follows the only proof of lock there is: Y certifies,
        // and it is the only block that does
        for (const m of all) nextAttempt(m)
        const polY = Object.fromEntries(await Promise.all(all.map(m => prevote(m, retry, Y))))
        const certificateY: Record<string, string> = {}
        for (const m of all) {
            const sig = await askPrecommit(m, retry, Y, polY)
            if (sig) certificateY[m.signer.identity] = sig
        }
        expect(await certifies(Y, retry, certificateY)).toBe(true)
    })

    it("keeps refusing the lower round after a restart, and on a damaged record", async () => {
        const X = blocks.X.hash
        const Y = blocks.Y.hash
        await prevote(B, R2, Y)
        // A restart: nothing in memory, the record on disk
        B.prevote = null
        await expect(prevote(B, R1, X)).rejects.toBeInstanceOf(lockStore.CommitLockError)

        const polX: Record<string, string> = {}
        for (const m of all) polX[m.signer.identity] = await signedPrevote(m, R1, X)
        B.prevote = { height: H, round: R1, hash: X, inputs: inputsOf(X), open: true }
        expect(await askPrecommit(B, R1, X, polX)).toBeNull()
        expect(lockStore.lockAt(B.file, "hash-0", H)).toBeNull()

        // The same block in the same round may be prevoted again; another may not
        B.prevote = null
        await prevote(B, R2, Y)
        await expect(prevote(B, R2, X)).rejects.toBeInstanceOf(lockStore.CommitLockError)

        fs.writeFileSync(prevoteRecordPath(B.file), "{")
        await expect(prevote(B, R2 + 10, Y)).rejects.toBeInstanceOf(lockStore.CommitLockError)
        B.prevote = { height: H, round: R2 + 10, hash: Y, inputs: inputsOf(Y), open: true }
        expect(await askPrecommit(B, R2 + 10, Y, polX)).toBeNull()
    })

    it("keeps the round of its precommit as the prevote floor when the prevote record is lost", async () => {
        const X = blocks.X.hash
        const Y = blocks.Y.hash
        const pol = Object.fromEntries(await Promise.all(all.map(m => prevote(m, R2, X))))
        expect(await askPrecommit(B, R2, X, pol)).not.toBeNull()

        fs.rmSync(prevoteRecordPath(B.file))
        await expect(prevote(B, R1, Y)).rejects.toBeInstanceOf(lockStore.CommitLockError)
        await expect(prevote(B, R2, Y)).rejects.toBeInstanceOf(lockStore.CommitLockError)

        // The signing record keeps it once the lock file is gone too
        fs.rmSync(lockStore.commitLockPath(B.file))
        await expect(prevote(B, R1, Y)).rejects.toBeInstanceOf(lockStore.CommitLockError)
        await expect(prevote(B, R2, Y)).rejects.toBeInstanceOf(lockStore.CommitLockError)
        await prevote(B, R2, X)
        await prevote(B, R2 + 10, X)
    })

    it("locks nobody on a split round, so the retry forges fresh and completes", async () => {
        const X = blocks.X.hash
        const Y = blocks.Y.hash
        const pvX = await Promise.all([A, B].map(m => prevote(m, R1, X)))
        const pvY = await Promise.all([C, D].map(m => prevote(m, R1, Y)))
        expect(await votes.proofOfLock(H, R1, X, Object.fromEntries(pvX), committee)).toBeNull()
        expect(await votes.proofOfLock(H, R1, Y, Object.fromEntries(pvY), committee)).toBeNull()

        const reports = await Promise.all(all.map(lockReport))
        expect(reports.every(r => r === null)).toBe(true)
        const Z = blocks.Z.hash
        for (const m of all) expect(await candidateOf(m, reports, Z)).toBe(Z)

        const pol = Object.fromEntries(await Promise.all(all.map(m => prevote(m, R2, Z))))
        const certificate: Record<string, string> = {}
        for (const m of all) certificate[m.signer.identity] = (await askPrecommit(m, R2, Z, pol)) as string
        expect(await certifies(Z, R2, certificate)).toBe(true)
    })
})

async function precommitPairs(members: Member[], round: number, hash: string) {
    const out: Record<string, string> = {}
    for (const m of members) out[m.signer.identity] = await m.signer.sign(domain.precommitMessage(H, round, hash))
    return out
}

describe("phase 4 candidate agreement", () => {
    const attempt = 1900
    const parent = "hash-9"
    const { releasedCandidate } = require("./candidate") as typeof import("./candidate")

    async function proof(group: Signer[], hash: string, round: number) {
        const signatures = await Promise.all(group.slice(0, votes.commitQuorum(group.length)).map(async signer =>
            [signer.identity, await signer.sign(domain.prevoteMessage(H, round, hash))],
        ))
        return { height: H, hash, round, inputs: inputsOf(hash), pol: Object.fromEntries(signatures) }
    }

    beforeEach(() => {
        sharedState.identityFile = A.file
    })
    afterEach(() => {
        now = 2000
        sharedState.shardSize = 4
        delete sharedState.identityFile
    })

    it("releases X at 5020 so all four members can prevote it", async () => {
        now = 5030
        const ids = keys.map(k => k.identity)
        const x = await proof(keys, blocks.X.hash, 5000)
        const y = await proof(keys, blocks.Y.hash, 5010)
        const later = await proof(keys, blocks.X.hash, 5020)
        const locks = [x, y, later, later].map(lock => ({
            ...lock, genesisHash: "hash-0", lockedAt: Date.now(),
        }))
        all.forEach((member, i) => lockStore.writeCommitLock(member.file, locks[i]))
        const reports = locks.slice(1).map((lock, i) => ({ ...lock, source: ids[i + 1] }))
        const [choice] = chooseCandidates(locks[0], reports)
        const lock = {
            height: H, hash: choice.hash, round: choice.round,
            inputs: choice.variants[0], pol: choice.pol,
        }
        expect(lock).toEqual(later)
        const proposal = { height: H, parent, attempt: now, secretary: ids[0], lock }
        const signatures = {}
        for (const member of all) {
            sharedState.identityFile = member.file
            const accepted = await releasedCandidate(proposal, H, now, ids, { identity: ids[0] } as any)
            const [id, signature] = await prevote(member, now, accepted.options[0].hash)
            signatures[id] = signature
        }
        expect(Object.keys(signatures)).toHaveLength(4)
    })

    for (const size of [4, 10]) {
        const title = size === 10
            ? "uses the secretary's choice for three to six recipients"
            : "uses the secretary's choice for every recipient set in a committee of 4"
        it(title, async () => {
            sharedState.shardSize = size
            const group = [...keys]
            while (group.length < size) group.push(await makeSigner("phase4-" + group.length, 80 + group.length))
            const ids = group.map(s => s.identity)
            const secretary = { identity: ids[0] } as any
            const lock = await proof(group, blocks.Y.hash, 1800)
            const report = await readLockReply(
                { result: 200, response: "", require_reply: false, extra: { lock } },
                H, ids, { identity: ids[size - 1] }, 2000,
            )
            expect(report).not.toBeNull()
            let checked = 0
            for (let mask = 0; mask < 1 << (size - 1); mask++) {
                const recipients = ids.slice(0, -1).map((_, i) => mask & (1 << i) ? [report!] : [])
                const count = recipients.filter(r => r.length).length
                if (size === 10 && (count < 3 || count > 6)) continue
                const [choice] = chooseCandidates(null, recipients[0])
                const proposal = { height: H, parent, attempt, secretary: ids[0], lock: choice ?
                    { height: H, hash: choice.hash, round: choice.round, pol: choice.pol, inputs: choice.variants[0] } : null }
                const hashes = new Set([choice?.hash ?? blocks.Z.hash])
                for (let i = 1; i < size - 1; i++) {
                    sharedState.identityFile = path.join(dir, i + ".identity")
                    const accepted = await releasedCandidate(proposal, H, attempt, ids, secretary)
                    hashes.add(accepted.options[0]?.hash ?? blocks.Z.hash)
                    expect(lockStore.lockAt(sharedState.identityFile, "hash-0", H)).toBeNull()
                }
                expect([...hashes]).toEqual([mask & 1 ? blocks.Y.hash : blocks.Z.hash])
                checked++
            }
            expect(checked).toBe(size === 4 ? 8 : 420)
        }, 120000)
    }

    it("requires a matching attempt, parent, secretary and committee proof within the clock bound", async () => {
        const ids = keys.map(k => k.identity)
        const secretary = { identity: ids[0] } as any
        const lock = await proof(keys, blocks.X.hash, 1800)
        const descriptor = { height: H, parent, attempt, secretary: ids[0], lock }
        const check = (d: unknown, committee = ids, round = attempt) =>
            releasedCandidate(d, H, round, committee, secretary)
        for (const bad of [null, { ...descriptor, attempt: attempt - 1 }, { ...descriptor, parent: "other" },
            { ...descriptor, secretary: ids[1] }, { ...descriptor, height: H - 1 },
            ...[{ ...lock, hash: blocks.Y.hash }, { ...lock, pol: [] }, { ...lock, round: 1799 },
                { ...lock, height: H - 1 }, await proof(keys, blocks.X.hash, 9000),
                { ...lock, inputs: { ...lock.inputs, previousHash: "other" } },
            ].map(lock => ({ ...descriptor, lock }))]) {
            await expect(check(bad)).rejects.toThrow()
        }
        await expect(check(descriptor, [ids[0], ids[1], "other", ids[3]])).rejects.toThrow()
        await expect(check({ ...descriptor, attempt: 9000 }, ids, 9000)).rejects.toThrow()
        lockStore.writeCommitLock(A.file, { ...lock, genesisHash: "hash-0", lockedAt: Date.now() })
        await expect(check({ ...descriptor, lock: null })).rejects.toThrow()
        for (const round of [1799, 1800]) {
            await expect(check({ ...descriptor, lock: await proof(keys, blocks.Y.hash, round) })).rejects.toThrow()
        }
        const later = await proof(keys, blocks.Y.hash, 1801)
        const result = await check({ ...descriptor, lock: later })
        expect(result.options[0].hash).toBe(blocks.Y.hash)
        expect(lockStore.lockAt(A.file, "hash-0", H)?.hash).toBe(blocks.X.hash)
    })
})
