/**
 * Under `identityQuorum` a round takes an identity tx whose proof only
 * admission judges when a quorum of the committee vouched for it in the
 * merge, and every member decides that from the same vouchers.
 */

import { beforeEach, describe, expect, it, mock } from "bun:test"

const state = { lastBlockNumber: 100 }
const quietLog = { debug() {}, info() {}, warning() {}, warn() {}, error() {}, only() {}, custom() {} }
mock.module("src/utilities/logger", () => ({ __esModule: true, default: quietLog }))
mock.module("@/utilities/logger", () => ({ __esModule: true, default: quietLog }))
mock.module("src/utilities/sharedState", () => ({ getSharedState: state }))
mock.module("@/utilities/sharedState", () => ({ getSharedState: state }))
mock.module("src/features/metrics/MetricsService", () => ({
    getMetricsService: () => ({
        createCounter: () => undefined,
        incrementCounter: () => undefined,
    }),
}))

const {
    __resetMempoolLimits: resetMempoolLimits,
    __setMempoolLimits: setMempoolLimits,
    txWireBytes,
} = await import("@/libs/blockchain/mempoolLimits")
const {
    __resetIdentityQuorum: resetIdentityQuorum,
    SPARE_BYTES_PER_SENDER,
    keepSpare,
    noteOffer,
    settleIdentityQuorum,
} = await import("./identityQuorum")

const [A, B, C, D] = ["a1", "b2", "c3", "d4"].map(byte => "0x" + byte.repeat(32))
const COMMITTEE = [A, B, C, D]
const QUORUM = 3
const HEIGHT = 101

const identity = (hash: string, method = "xm_identity_assign") =>
    ({
        hash,
        content: { type: "identity", data: ["identity", { method, payload: {} }] },
    }) as never
const hashes = (txs: unknown[]) => (txs as Array<{ hash: string }>).map(tx => tx.hash)

beforeEach(() => {
    state.lastBlockNumber = 100
    resetIdentityQuorum()
    resetMempoolLimits()
})

describe("identityQuorum round", () => {
    it("leaves out a tx fewer than a quorum vouch for, on a member that holds it and on one that does not", () => {
        // x and y have one voucher each, below the quorum of 3; x is not
        // pooled here and its copy is kept.
        noteOffer(HEIGHT, A, "x")
        keepSpare(HEIGHT, A, identity("x"))
        noteOffer(HEIGHT, B, "y")
        const { adopt, sitsOut } = settleIdentityQuorum(HEIGHT, COMMITTEE, QUORUM)
        expect(adopt).toEqual([])
        expect(sitsOut(identity("x"))).toBe(true)
        expect(sitsOut(identity("y"))).toBe(true)
    })

    it("adopts a quorum-vouched tx its own check refused, and does not leave out one it holds", () => {
        // Seen from D: A, B and C vouch for x, which D did not pool and
        // keeps a copy of; B, C and D vouch for y, which D holds.
        for (const member of [A, B, C]) noteOffer(HEIGHT, member, "x")
        keepSpare(HEIGHT, A, identity("x"))
        for (const member of [B, C, D]) noteOffer(HEIGHT, member, "y")
        const { adopt, sitsOut } = settleIdentityQuorum(HEIGHT, COMMITTEE, QUORUM)
        expect(hashes(adopt)).toEqual(["x"])
        expect(sitsOut(identity("x"))).toBe(false)
        expect(sitsOut(identity("y"))).toBe(false)
    })

    it("counts each committee member once, whatever the case of its key, and nobody else", () => {
        noteOffer(HEIGHT, A, "x")
        noteOffer(HEIGHT, "0x" + "A1".repeat(32), "x")
        noteOffer(HEIGHT, B, "x")
        noteOffer(HEIGHT, "0x" + "ff".repeat(32), "x")
        expect(settleIdentityQuorum(HEIGHT, [...COMMITTEE, A], QUORUM).sitsOut(identity("x"))).toBe(true)
        noteOffer(HEIGHT, C, "x")
        expect(settleIdentityQuorum(HEIGHT, COMMITTEE, QUORUM).sitsOut(identity("x"))).toBe(false)
    })

    it("never holds back a tx whose proof apply checks again, or one that is no identity tx", () => {
        const { sitsOut } = settleIdentityQuorum(HEIGHT, COMMITTEE, QUORUM)
        expect(sitsOut(identity("r", "xm_identity_remove"))).toBe(false)
        expect(sitsOut({ hash: "n", content: { type: "native", data: ["native", {}] } } as never)).toBe(false)
    })

    it("keeps the round this node is about to forge and the one after, and nothing else", () => {
        noteOffer(HEIGHT - 1, A, "old")
        noteOffer(HEIGHT + 2, A, "far")
        noteOffer(String(HEIGHT), A, "text")
        for (const member of [A, B, C]) noteOffer(HEIGHT + 1, member, "next")
        expect(settleIdentityQuorum(HEIGHT - 1, COMMITTEE, 1).sitsOut(identity("old"))).toBe(true)
        expect(settleIdentityQuorum(HEIGHT + 2, COMMITTEE, 1).sitsOut(identity("far"))).toBe(true)
        expect(settleIdentityQuorum(HEIGHT, COMMITTEE, 1).sitsOut(identity("text"))).toBe(true)

        state.lastBlockNumber = 101
        expect(settleIdentityQuorum(HEIGHT + 1, COMMITTEE, QUORUM).sitsOut(identity("next"))).toBe(false)
        state.lastBlockNumber = 102
        expect(settleIdentityQuorum(HEIGHT + 1, COMMITTEE, QUORUM).sitsOut(identity("next"))).toBe(true)
    })

    it("bounds what one member can vouch for and have kept, without using up another member's part", () => {
        setMempoolLimits({ maxTxs: 2 })
        for (const hash of ["j1", "j2", "x"]) noteOffer(HEIGHT, A, hash)
        keepSpare(HEIGHT, A, identity("x"))
        expect(settleIdentityQuorum(HEIGHT, COMMITTEE, 1).adopt).toEqual([])
        for (const member of [B, C, D]) noteOffer(HEIGHT, member, "x")
        keepSpare(HEIGHT, B, identity("x"))
        const { adopt, sitsOut } = settleIdentityQuorum(HEIGHT, COMMITTEE, QUORUM)
        expect(hashes(adopt)).toEqual(["x"])
        expect(sitsOut(identity("x"))).toBe(false)
    })

    describe("the bytes of the copies a round keeps from each sender", () => {
        const SHARE = SPARE_BYTES_PER_SENDER
        const HALF = SHARE / 2
        // A copy that takes exactly `bytes` as a request carries it: the
        // unsigned field it comes with is measured too.
        const sized = (hash: string, bytes: number) => {
            const tx = { ...(identity(hash) as object), pad: "" }
            tx.pad = "0".repeat(bytes - txWireBytes(tx))
            return tx as never
        }
        const vouchAll = (height: number, ...txHashes: string[]) => {
            for (const member of [A, B, C]) {
                for (const hash of txHashes) noteOffer(height, member, hash)
            }
        }
        const adopted = (height: number) =>
            hashes(settleIdentityQuorum(height, COMMITTEE, QUORUM).adopt)

        it("keeps a sender's copies up to its share exactly, and none of them past it", () => {
            expect(txWireBytes(sized("x", HALF))).toBe(HALF)
            vouchAll(HEIGHT, "x", "y", "z")
            keepSpare(HEIGHT, A, sized("x", HALF))
            keepSpare(HEIGHT, A, sized("y", HALF))
            keepSpare(HEIGHT, A, identity("z"))
            // The same quorum vouched for z: it is not left out where it is
            // held, and this node, which kept no copy, does not adopt it.
            expect(adopted(HEIGHT)).toEqual(["x", "y"])
            expect(settleIdentityQuorum(HEIGHT, COMMITTEE, QUORUM).sitsOut(identity("z"))).toBe(false)
        })

        it("does not keep a copy that takes its sender one byte over its share", () => {
            vouchAll(HEIGHT, "x", "y", "v", "w")
            keepSpare(HEIGHT, A, sized("x", HALF))
            keepSpare(HEIGHT, A, sized("y", HALF + 1))
            // One copy is held to the same share: all of it, and no more.
            keepSpare(HEIGHT, B, sized("v", SHARE))
            keepSpare(HEIGHT, C, sized("w", SHARE + 1))
            expect(adopted(HEIGHT)).toEqual(["x", "v"])
        })

        it("keeps and adopts what another sender supplies when one sender has used its whole share", () => {
            // A alone vouches for j, whose copy takes A's whole share.
            noteOffer(HEIGHT, A, "j")
            keepSpare(HEIGHT, A, sized("j", SHARE))
            vouchAll(HEIGHT, "x", "y")
            keepSpare(HEIGHT, A, identity("x"))
            keepSpare(HEIGHT, A, identity("y"))
            expect(adopted(HEIGHT)).toEqual([])

            // B and C each have their whole share, whatever A sent.
            keepSpare(HEIGHT, B, sized("x", SHARE))
            keepSpare(HEIGHT, C, sized("y", SHARE))
            expect(adopted(HEIGHT)).toEqual(["x", "y"])
            expect(settleIdentityQuorum(HEIGHT, COMMITTEE, 1).adopt).toHaveLength(3)
        })

        it("counts a copy once, against the sender that supplied it first, and nothing for one it did not keep", () => {
            vouchAll(HEIGHT, "x", "w", "y", "v")
            for (const member of [A, B, C, A]) keepSpare(HEIGHT, member, sized("x", HALF))
            // w would take A past its share: it is not kept and counts for
            // nothing, so y still fits.
            keepSpare(HEIGHT, A, sized("w", HALF + 1))
            keepSpare(HEIGHT, A, sized("y", HALF))
            // The copy of x that A supplied took nothing from B's share.
            keepSpare(HEIGHT, B, sized("v", SHARE))
            expect(adopted(HEIGHT)).toEqual(["x", "y", "v"])
        })

        it("holds a sender to its share in each round separately", () => {
            vouchAll(HEIGHT, "x", "y")
            vouchAll(HEIGHT + 1, "x", "y")
            keepSpare(HEIGHT, A, sized("x", SHARE))
            keepSpare(HEIGHT, A, identity("y"))
            keepSpare(HEIGHT + 1, A, sized("y", SHARE))
            keepSpare(HEIGHT + 1, A, identity("x"))
            expect(adopted(HEIGHT)).toEqual(["x"])
            expect(adopted(HEIGHT + 1)).toEqual(["y"])
        })

        it("gives every sender its whole share again when the height moves on", () => {
            vouchAll(HEIGHT, "x", "y")
            keepSpare(HEIGHT, A, sized("x", SHARE))
            keepSpare(HEIGHT, A, identity("y"))
            expect(adopted(HEIGHT)).toEqual(["x"])

            // Block 101 is in: its round is over and in the round of 102 A
            // has its whole share, which what 101 kept takes nothing from.
            state.lastBlockNumber = 101
            expect(adopted(HEIGHT)).toEqual([])
            vouchAll(HEIGHT + 1, "x", "y")
            keepSpare(HEIGHT + 1, A, sized("y", SHARE))
            keepSpare(HEIGHT + 1, A, identity("x"))
            expect(adopted(HEIGHT + 1)).toEqual(["y"])

            // Nothing of the round of 101 was kept anywhere: seen from
            // that height again, its record is new.
            state.lastBlockNumber = 100
            vouchAll(HEIGHT, "y")
            keepSpare(HEIGHT, A, sized("y", SHARE))
            expect(adopted(HEIGHT)).toEqual(["y"])
        })
    })
})
