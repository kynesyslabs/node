/**
 * Under committeeEvidence a member judges the secretary's peerlist only by
 * the signed reports the release carries, never by the contributions it
 * happened to receive. One member that shows its report to part of the
 * committee can then no longer leave members with different verdicts on
 * the same list.
 */

import { beforeEach, describe, expect, it, mock } from "bun:test"
import { createHash } from "node:crypto"
import { uint8ArrayToHex } from "@kynesyslabs/demosdk/encryption"

const A = "aa".repeat(32) // us
const B = "bb".repeat(32)
const C = "cc".repeat(32)
const Z = "dd".repeat(32) // the member that shows its report to some only
const X = "ee".repeat(32) // a validator outside the committee
const COMMITTEE = [A, B, C, Z]
const STAKED = [A, B, C, Z, X]
const PARENT = "parent-100"

const digest = (signer: string, message: string) =>
    new Uint8Array(createHash("sha256").update(`${signer}|${message}`).digest())
const fakeSig = (signer: string, message: string) => uint8ArrayToHex(digest(signer, message))

let peers: { identity: string; sync: { block: number; block_hash: string } }[] = []
let stakedReadFails = false

mock.module("src/utilities/logger", () => ({
    __esModule: true,
    default: { debug: () => {}, info: () => {}, warning: () => {}, error: () => {}, only: () => {} },
}))
mock.module("src/utilities/sharedState", () => ({
    getSharedState: {
        publicKeyHex: A,
        lastBlockNumber: 100,
        lastBlockHash: PARENT,
        shardSize: 4,
        signingAlgorithm: "ed25519",
        identityFile: "identity",
        forkConfig: {
            committeeBinding: { activationHeight: 0 },
            peerlistFloor: { activationHeight: 0 },
            committeeEvidence: { activationHeight: 0 },
        },
    },
}))
mock.module("src/libs/peer/PeerManager", () => ({
    __esModule: true,
    default: { getInstance: () => ({ getPeers: () => peers }) },
}))
mock.module("src/libs/blockchain/chain", () => ({
    __esModule: true,
    default: { getBlockByNumber: async (n: number) => (n === 100 ? { number: 100, hash: PARENT } : null) },
}))
mock.module("src/libs/blockchain/gcr/gcr", () => ({
    __esModule: true,
    default: {
        getGCRValidatorsAtBlock: async () => STAKED.map(address => ({ address })),
        getGCRValidatorsAtBlockOrThrow: async () => {
            if (stakedReadFails) throw new Error("database unavailable")
            return STAKED.map(address => ({ address }))
        },
    },
}))
mock.module("src/libs/identity/signingRecord", () => ({ assertSigningAllowed: () => {} }))
mock.module("@/libs/blockchain/validation/txValidatorPool", () => ({
    __esModule: true,
    default: {
        getInstance: () => ({
            sign: async (_alg: string, message: Uint8Array) => ({
                signature: digest(A, new TextDecoder().decode(message)),
            }),
        }),
    },
}))
mock.module("@/libs/blockchain/validation/verifyBlock", () => ({
    verifiedSignersOf: async (message: string, signatures: Record<string, string>, eligible: Set<string>) =>
        new Set(Object.keys(signatures).filter(k => eligible.has(k) && signatures[k] === fakeSig(k, message))),
}))

const {
    __resetPeerlistMerge,
    contributePeerlist,
    evidenceRelease,
    ourPeerlistReport,
    freezeLocalSyncObservations,
    localPeerlistContribution,
} = await import("./peerlistMerge")
const { peerlistReportMessage, validateRelease, tallyReports } = await import("./peerlistEvidence")

type Report = { member: string; blockRef: number; parentHash: string; peers: string[]; signature: string }

function report(member: string, seen: string[], over: Partial<Report> = {}): Report {
    const base = { member, blockRef: 101, parentHash: PARENT, peers: [...seen].sort(), ...over }
    return { ...base, signature: fakeSig(member, peerlistReportMessage(base.blockRef, base.parentHash, base.peers)) }
}

const at = (identity: string) => ({ identity, sync: { block: 100, block_hash: PARENT } })

beforeEach(() => {
    stakedReadFails = false
    __resetPeerlistMerge()
    peers = [at(B), at(C), at(Z)]
    freezeLocalSyncObservations(101)
})

describe("peerlist release from signed reports", () => {
    it("is accepted when its list is the tally of a quorum of member reports", async () => {
        const reports = [report(A, [A, B, C, Z]), report(B, [A, B, C, Z, X]), report(C, [A, B, C, Z])]
        const list = tallyReports(reports, 2, new Set(STAKED))
        expect(list).toEqual([A, B, C, Z].sort())
        expect(await validateRelease(101, { peers: list, reports }, COMMITTEE)).toEqual(list)
    })

    it("gets the same verdict whatever contributions the judging member holds", async () => {
        // Z vouches for X to the secretary only; with B that puts X at the bar.
        const reports = [report(A, [A, B, C]), report(B, [A, B, C, X]), report(C, [A, B, C]), report(Z, [X, Z])]
        const release = { peers: tallyReports(reports, 2, new Set(STAKED)), reports }
        expect(release.peers).toContain(X)

        const seenByZ = await validateRelease(101, release, COMMITTEE)
        await contributePeerlist(101, C, report(C, [A, B, C]))
        const notSeenByZ = await validateRelease(101, release, COMMITTEE)
        expect(seenByZ).toEqual(release.peers)
        expect(notSeenByZ).toEqual(release.peers)
    })

    it("refuses fewer reports than a quorum of shardSize", async () => {
        const reports = [report(A, [A, B]), report(B, [A, B])]
        expect(await validateRelease(101, { peers: [A, B].sort(), reports }, COMMITTEE)).toBeNull()
    })

    it("refuses a list that adds or drops an identity against its reports", async () => {
        const reports = [report(A, [A, B, C]), report(B, [A, B, C]), report(C, [A, B, C])]
        const tally = [A, B, C].sort()
        expect(await validateRelease(101, { peers: tally, reports }, COMMITTEE)).toEqual(tally)
        expect(await validateRelease(101, { peers: [...tally, X].sort(), reports }, COMMITTEE)).toBeNull()
        expect(await validateRelease(101, { peers: tally.slice(1), reports }, COMMITTEE)).toBeNull()
    })

    it("refuses reports that are not one signed report per member for this round and parent", async () => {
        const good = [report(A, [A, B, C]), report(B, [A, B, C])]
        const list = [A, B, C].sort()
        const cases: Report[] = [
            report(X, [A, B, C]), // not a committee member
            report(B, [A, B, C]), // B twice
            report(C, [A, B, C], { parentHash: "other" }),
            report(C, [A, B, C], { blockRef: 102 }),
            report(C, [A, B, C, "ff".repeat(32)]), // unstaked
            { ...report(C, [A, B, C]), signature: fakeSig(Z, "forged") },
            { ...report(C, [A, B, C]), peers: [C, B, A] }, // unsorted
        ]
        for (const bad of cases) {
            expect(await validateRelease(101, { peers: list, reports: [...good, bad] }, COMMITTEE)).toBeNull()
        }
    })

    it("refuses a bare list", async () => {
        expect(await validateRelease(101, [A, B, C].sort(), COMMITTEE)).toBeNull()
    })
})

describe("signed reports in the merge exchange", () => {
    it("signs our report of the staked identities at the parent", async () => {
        peers = [at(B), at(C), { identity: Z, sync: { block: 99, block_hash: "old" } }, at("ff".repeat(32))]
        freezeLocalSyncObservations(101)
        const own = await ourPeerlistReport(101)
        expect(own).toMatchObject({ member: A, blockRef: 101, parentHash: PARENT, peers: [A, B, C].sort() })
        expect(own?.signature).toBe(fakeSig(A, peerlistReportMessage(101, PARENT, own!.peers)))
    })

    it("holds a contributor's signed report and drops a report it did not sign or a bare table", async () => {
        await contributePeerlist(101, B, report(B, [A, B, C]))
        await contributePeerlist(101, C, report(Z, [A, B, C])) // C passing on Z's report
        await contributePeerlist(101, Z, { ...report(Z, [A, B, Z]), signature: fakeSig(Z, "other") })
        await contributePeerlist(101, Z, [{ identity: X, block: 100, block_hash: PARENT }])
        const release = await evidenceRelease(101, COMMITTEE)
        expect(release.reports.map(r => r.member)).toEqual([A, B])
    })

    it("releases what members accept once a quorum reported", async () => {
        await contributePeerlist(101, B, report(B, [A, B, C, Z]))
        await contributePeerlist(101, C, report(C, [A, B, C]))
        const release = await evidenceRelease(101, COMMITTEE)
        expect(release.reports.map(r => r.member)).toEqual([A, B, C])
        expect(await validateRelease(101, release, COMMITTEE)).toEqual(release.peers)
        expect(release.peers).toEqual([A, B, C, Z].sort())
    })
})

describe("when the chain cannot be read or the height is not ours", () => {
    it("refuses a release instead of judging it unfiltered", async () => {
        const reports = [report(A, [A, B, C]), report(B, [A, B, C]), report(C, [A, B, C])]
        stakedReadFails = true
        expect(await validateRelease(101, { peers: [A, B, C].sort(), reports }, COMMITTEE)).toBeNull()
    })

    it("signs no report, and the secretary releases none", async () => {
        stakedReadFails = true
        expect(await ourPeerlistReport(101)).toBeNull()
        expect(await evidenceRelease(101, COMMITTEE)).toEqual({ peers: [], reports: [] })
    })

    it("signs only for the round we are in, and keeps that report", async () => {
        const own = await localPeerlistContribution(101)
        expect(own).toMatchObject({ member: A, blockRef: 101 })
        expect(await localPeerlistContribution(57)).toBeNull()
        expect(await localPeerlistContribution(5_000)).toBeNull()
        expect(await localPeerlistContribution(101)).toBe(own)
    })
})
