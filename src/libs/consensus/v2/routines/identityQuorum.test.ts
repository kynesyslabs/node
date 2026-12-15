/**
 * Under `identityQuorum` a round takes an identity tx whose proof only
 * admission judges when a quorum of the committee vouched for it in the
 * merge, and every member decides that from the same vouchers. That is the
 * first merge a member begins at a height; a later one takes none of them.
 */

import { beforeEach, describe, expect, it, mock } from "bun:test"
import type { SatOut } from "./identityQuorum"

const state = { lastBlockNumber: 100 }
const quietLog = { debug() {}, info() {}, warning() {}, warn() {}, error() {}, only() {}, custom() {} }
mock.module("src/utilities/logger", () => ({ __esModule: true, default: quietLog }))
mock.module("@/utilities/logger", () => ({ __esModule: true, default: quietLog }))
mock.module("src/utilities/sharedState", () => ({ getSharedState: state }))
mock.module("@/utilities/sharedState", () => ({ getSharedState: state }))
// The presentation size the chain verifies, or null while tlsnVerified is dormant
let tlsnParams: { maxPresentationBytes: number } | null = null
mock.module("@/forks/tlsnVerifiedGate", () => ({ tlsnVerifiedParams: () => tlsnParams }))
mock.module("src/features/metrics/MetricsService", () => ({
    getMetricsService: () => ({
        createCounter: () => undefined,
        incrementCounter: () => undefined,
    }),
}))

const {
    __resetMempoolLimits: resetMempoolLimits,
    __setMempoolLimits: setMempoolLimits,
    splitMergeBatches,
    txWireBytes,
} = await import("@/libs/blockchain/mempoolLimits")
const { mergeRowValues, storedRow } = await import("@/libs/blockchain/mempoolRow")
const { REFERENCE_BLOCK_ROOM } = await import("@/libs/blockchain/referenceBlockWindow")
const { BLOCK_MAX_CONTENT_BYTES, MEMPOOL_MAX_BYTES } = await import("@/utilities/constants")
const { TXS_MAX_BYTES } = await import("@/libs/gossip/topics")
const {
    __resetIdentityQuorum: resetIdentityQuorum,
    IDENTITY_TX_MAX_BYTES,
    TLSN_IDENTITY_CLAIM_SLACK_BYTES,
    SPARE_BYTES_PER_SENDER,
    identitySizeRefusal,
    keepSpare,
    noteOffer,
    noteOffers,
    offerOrder,
    settleIdentityQuorum,
    sittingOutSince,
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
// A copy that takes exactly `bytes` as a request carries it: the unsigned
// field it comes with is measured too.
const sized = (hash: string, bytes: number, method?: string) => {
    const tx = { ...(identity(hash, method) as object), pad: "" }
    tx.pad = "0".repeat(bytes - txWireBytes(tx))
    return tx as never
}
// One tx is held to the size limit, so a share takes several: `count` txs
// at the limit, `name.0`, `name.1` and so on.
const MOST = IDENTITY_TX_MAX_BYTES
const PER_SHARE = SPARE_BYTES_PER_SENDER / MOST
const atLimit = (name: string, count: number) =>
    Array.from({ length: count }, (_, i) => sized(`${name}.${i}`, MOST)) as never[]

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

    describe("the bytes of the txs a member vouches for in a round", () => {
        const SHARE = SPARE_BYTES_PER_SENDER
        const HALF = SHARE / 2
        // The txs of `among` that `member` vouched for in the round of `height`.
        const vouchedBy = (member: string, among: string[], height = HEIGHT) => {
            const { sitsOut } = settleIdentityQuorum(height, [member], 1)
            return among.filter(hash => !sitsOut(identity(hash)))
        }

        it("takes several txs at the size limit to fill a share", () => {
            // A whole number of them, and an even one: the tests halve it.
            expect(PER_SHARE % 2).toBe(0)
            expect(PER_SHARE).toBeGreaterThanOrEqual(2)
            expect(atLimit("u", PER_SHARE).reduce((sum, tx) => sum + txWireBytes(tx), 0)).toBe(SHARE)
        })

        it("vouches for the txs a member's requests carry, in their order, up to its share exactly", () => {
            const full = atLimit("u", PER_SHARE)
            const all = [...hashes(full), "z"]
            noteOffers(HEIGHT, A, [...full, identity("z")])
            expect(vouchedBy(A, all)).toEqual(hashes(full))
            // B's record is its own: z leads its request, and the last of
            // the others would take B past its share.
            noteOffers(HEIGHT, B, [identity("z"), ...full])
            expect(vouchedBy(B, all)).toEqual([...hashes(full).slice(0, -1), "z"])
        })

        it("vouches for nothing more in the round once a tx would take the member past its share", () => {
            // x and y are a tx at the limit together, and one byte more.
            const most = atLimit("u", PER_SHARE - 1)
            noteOffers(HEIGHT, A, [...most, sized("x", MOST / 2), sized("y", MOST / 2 + 1), identity("z")])
            noteOffers(HEIGHT, A, [identity("w")])
            expect(vouchedBy(A, [...hashes(most), "x", "y", "z", "w"])).toEqual([...hashes(most), "x"])
        })

        it("counts a tx once, however many of the member's requests carry it", () => {
            const [x, y] = [atLimit("x", PER_SHARE / 2), atLimit("y", PER_SHARE / 2)]
            for (let attempt = 0; attempt < 3; attempt++) noteOffers(HEIGHT, A, x)
            noteOffers(HEIGHT, A, [...x, ...y])
            expect(vouchedBy(A, hashes([...x, ...y]))).toEqual(hashes([...x, ...y]))
        })

        it("counts nothing for a tx that vouches for nothing: another kind, or one over the size limit", () => {
            const other = { hash: "n", content: { type: "native", data: ["native", {}] }, pad: "0".repeat(SHARE) }
            const full = atLimit("u", PER_SHARE)
            noteOffers(HEIGHT, A, [
                sized("r", SHARE, "xm_identity_remove"),
                other as never,
                sized("o", MOST + 1),
                ...full,
            ])
            expect(vouchedBy(A, ["o", ...hashes(full)])).toEqual(hashes(full))
        })

        it("records the same vouches from a member's pool and from the requests that carry it to a peer", () => {
            const [x, y] = [atLimit("x", PER_SHARE / 2), atLimit("y", PER_SHARE / 2 - 1)]
            const pool = [
                ...x,
                identity("r", "xm_identity_remove"),
                ...y,
                sized("y.last", MOST - 1024),
                identity("z"),
                sized("v", 2048),
                identity("w"),
            ] as never[]
            const covered = hashes(pool).filter(hash => hash !== "r")
            // The member itself: its pool, whole.
            noteOffers(HEIGHT, A, pool)
            const atSender = vouchedBy(A, covered)
            expect(atSender).toEqual([...hashes(x), ...hashes(y), "y.last", "z"])

            // A peer: the requests the pool goes out in, as they arrive.
            for (const mergeMaxBytes of [SHARE * 4, HALF, 1024]) {
                resetIdentityQuorum()
                setMempoolLimits({ mergeMaxBytes })
                const requests = splitMergeBatches(pool)
                expect(requests.flat()).toEqual(pool)
                for (const request of requests) {
                    noteOffers(HEIGHT, A, JSON.parse(JSON.stringify(request)))
                }
                expect(vouchedBy(A, covered)).toEqual(atSender)
            }
            expect(splitMergeBatches(pool).length).toBe(pool.length)
        })

        it("gives a member its whole share in each round, and again when the height moves on", () => {
            const full = atLimit("u", PER_SHARE)
            const all = [...hashes(full), "y"]
            // With y ahead of them the last of the others is past the share.
            const behindY = [...hashes(full).slice(0, -1), "y"]
            noteOffers(HEIGHT, A, [...full, identity("y")])
            noteOffers(HEIGHT + 1, A, [identity("y"), ...full])
            expect(vouchedBy(A, all)).toEqual(hashes(full))
            expect(vouchedBy(A, all, HEIGHT + 1)).toEqual(behindY)

            state.lastBlockNumber = 101
            noteOffers(HEIGHT + 1, A, [identity("z")])
            expect(vouchedBy(A, [...all, "z"], HEIGHT + 1)).toEqual(behindY)
            noteOffers(HEIGHT + 2, A, [...full, identity("y")])
            expect(vouchedBy(A, all, HEIGHT + 2)).toEqual(hashes(full))
        })

        it("always has room for the copy of a tx its sender vouched for", () => {
            // Every tx A's requests carry, kept as this node refuses it.
            const full = atLimit("u", PER_SHARE)
            const carried = [...full, identity("z"), ...atLimit("w", PER_SHARE)] as never[]
            noteOffers(HEIGHT, A, carried)
            for (const tx of carried) keepSpare(HEIGHT, A, tx)
            expect(hashes(settleIdentityQuorum(HEIGHT, [A], 1).adopt)).toEqual(hashes(full))
        })

        // The round as each member of the committee sees it, in `attempts`
        // merges at one height: its own pool vouches, in the order given,
        // each other member's request vouches and leaves a copy of what this
        // member's own check refused (here: what it does not hold), and the
        // merge is settled. Gives, for the last of the merges, the identity
        // txs each member forges with and the copies it is given to pool.
        const merges = (pools: Record<string, unknown[]>, attempts: number) =>
            COMMITTEE.map(self => {
                resetIdentityQuorum()
                const own = pools[self] as never[]
                let last = { forged: [] as string[], adopted: [] as string[] }
                for (let attempt = 0; attempt < attempts; attempt++) {
                    noteOffers(HEIGHT, self, offerOrder(HEIGHT, own, new Map()))
                    for (const peer of COMMITTEE.filter(member => member !== self)) {
                        const request = JSON.parse(JSON.stringify(pools[peer])) as never[]
                        noteOffers(HEIGHT, peer, request)
                        for (const tx of request) {
                            if (!hashes(own).includes(hashes([tx])[0])) keepSpare(HEIGHT, peer, tx)
                        }
                    }
                    const { adopt, sitsOut } = settleIdentityQuorum(HEIGHT, COMMITTEE, QUORUM)
                    last = {
                        forged: hashes([...own, ...adopt].filter(tx => !sitsOut(tx))).sort(),
                        adopted: hashes(adopt).sort(),
                    }
                }
                return last
            })
        const forgeSets = (pools: Record<string, unknown[]>, attempts: number) =>
            merges(pools, attempts).map(member => member.forged)
        const adoptSets = (pools: Record<string, unknown[]>, attempts: number) =>
            merges(pools, attempts).map(member => member.adopted)

        it("has every member forge with the same txs when a quorum holds two txs and a different member refuses each", () => {
            const [x, y] = [identity("x"), identity("y")]
            const pools = { [A]: [x, y], [B]: [x, y], [C]: [x], [D]: [y] }
            expect(forgeSets(pools, 1)).toEqual([["x", "y"], ["x", "y"], ["x", "y"], ["x", "y"]])
        })

        it("has every member forge with the same txs in each merge at a height when shares of txs come ahead of those two", () => {
            // A, B and C hold f1 to f3, a share of txs each, and x, which D
            // refuses; A, B and D hold g1 to g3, a share each, and y, which
            // C refuses. Each pool is in its order: the large txs first.
            const [x, y] = [identity("x"), identity("y")]
            const f = ["f1", "f2", "f3"].map(name => atLimit(name, PER_SHARE))
            const g = ["g1", "g2", "g3"].map(name => atLimit(name, PER_SHARE))
            const pools = {
                [A]: [...f.flat(), ...g.flat(), x, y],
                [B]: [...f.flat(), ...g.flat(), x, y],
                [C]: [...f.flat(), x],
                [D]: [...g.flat(), y],
            }
            const f1 = hashes(f[0]).sort()
            // A, B and C vouch for f1 and for no more, D for g1: f1 has
            // its quorum, and D pools it from copies.
            expect(forgeSets(pools, 1)).toEqual([f1, f1, f1, f1])
            // A second merge at the height counts the same vouchers, so D
            // is given the same copies, and every member forges with none.
            expect(forgeSets(pools, 2)).toEqual([[], [], [], []])
            for (const attempts of [1, 2]) {
                expect(adoptSets(pools, attempts)).toEqual([[], [], [], f1])
            }
        })

        describe("in the order a member offers them", () => {
            const KIB = 1024
            const MINUTE = 60_000
            // The clock when the round of `height` starts: a block every 10 s.
            const clock = (height: number) => 1_700_000_000_000 + height * 10_000
            type Pooled = { hash: string; timestamp: number }
            // A tx of `bytes` as a request carries it, signed at `timestamp`.
            const signedAt = (hash: string, bytes: number, timestamp: number) => {
                const tx = { ...(identity(hash) as object), timestamp, pad: "" }
                tx.pad = "0".repeat(bytes - txWireBytes(tx))
                return tx as unknown as Pooled
            }
            // The pool's order: the signed timestamp, then the hash.
            const inPoolOrder = (txs: Pooled[]) =>
                [...txs].sort((a, b) => a.timestamp - b.timestamp || (a.hash < b.hash ? -1 : 1))

            // The rounds from HEIGHT to `last` of a committee whose members
            // all hold the same pool. At each height `arrivals` join the
            // pool; every member offers it as offerOrder gives it and
            // vouches as noteOffers counts; what a quorum vouched for is
            // forged and leaves the pool, and the rest sits the round out
            // (sittingOutSince). Gives the height each tx was forged at.
            const forgedAt = (arrivals: (height: number) => Pooled[], last: number) => {
                const forged: Record<string, number> = {}
                let pool: Pooled[] = []
                let sittingOut: ReadonlyMap<string, SatOut> = new Map()
                for (let height = HEIGHT; height <= last; height++) {
                    state.lastBlockNumber = height - 1
                    pool = inPoolOrder([...pool, ...arrivals(height)])
                    const offered = offerOrder(height, pool, sittingOut) as never[]
                    for (const member of COMMITTEE) noteOffers(height, member, offered)
                    const { sitsOut } = settleIdentityQuorum(height, COMMITTEE, QUORUM)
                    const out = pool.filter(tx => sitsOut(tx as never))
                    for (const tx of pool) if (!out.includes(tx)) forged[tx.hash] = height
                    sittingOut = sittingOutSince(hashes(out), sittingOut, height, A)
                    pool = out
                }
                return forged
            }

            // A committee of ten with a quorum of 7, each member with a
            // pool and a record of its own, from HEIGHT to `last`. Before
            // the round of a height each of `arrivals` reaches the members
            // `at`; the check of the members `takes` accepts it, and every
            // request is delivered, so after the merge each of those holds
            // it. `restarts` names the members that start a height with no
            // record. Gives the height each tx was forged at.
            const TEN = Array.from({ length: 10 }, (_, i) => "0x" + (0xa0 + i).toString(16).repeat(32))
            const EVERY = TEN.map((_, i) => i)
            type Arrival = { tx: Pooled; at: number[]; takes: number[] }
            const forgedByTen = (
                arrivals: (height: number) => Arrival[],
                last: number,
                restarts: (height: number) => number[] = () => [],
            ) => {
                const forged: Record<string, number> = {}
                const takes = new Map<string, number[]>()
                let pools = EVERY.map(() => new Map<string, Pooled>())
                const records: ReadonlyMap<string, SatOut>[] = EVERY.map(() => new Map())
                for (let height = HEIGHT; height <= last; height++) {
                    state.lastBlockNumber = height - 1
                    for (const arrival of arrivals(height)) {
                        takes.set(arrival.tx.hash, arrival.takes)
                        for (const i of arrival.at) pools[i].set(arrival.tx.hash, arrival.tx)
                    }
                    for (const i of restarts(height)) records[i] = new Map()
                    // A member is a process of its own: each reads its
                    // own record at its first merge of the height.
                    const requests = EVERY.map(i => {
                        resetIdentityQuorum()
                        return offerOrder(height, inPoolOrder([...pools[i].values()]), records[i])
                    })
                    resetIdentityQuorum()
                    EVERY.forEach(i => noteOffers(height, TEN[i], requests[i] as never[]))
                    const { sitsOut } = settleIdentityQuorum(height, TEN, 7)
                    const carried = requests.flat()
                    pools = EVERY.map(i => {
                        const merged = carried.filter(tx => takes.get(tx.hash)?.includes(i))
                        const pool = [...pools[i].values(), ...merged]
                        const out = pool.filter(tx => sitsOut(tx as never))
                        for (const tx of pool) if (!out.includes(tx)) forged[tx.hash] ??= height
                        records[i] = sittingOutSince(hashes(out), records[i], height, TEN[i])
                        return new Map(out.map(tx => [tx.hash, tx]))
                    })
                }
                return forged
            }
            // Txs of 24 KiB, one more than a share has room for, signed at
            // `timestamp`; the pool's order is the order given here.
            const LOAD = Math.floor(SHARE / (24 * KIB)) + 1
            const LAST = LOAD - 1
            const nth = (height: number, i: number) => `load${height}-${String(i).padStart(3, "0")}`
            const load = (height: number, timestamp: number) =>
                Array.from({ length: LOAD }, (_, i) => signedAt(nth(height, i), 24 * KIB, timestamp))
            const t = signedAt("t", 2 * KIB, clock(HEIGHT))
            // Txs at the size limit under `name`, signed at `timestamp`.
            const limitSized = (name: string, count: number, timestamp: number) =>
                Array.from({ length: count }, (_, i) => signedAt(`${name}.${i}`, MOST, timestamp))
            // Each of `txs` with the height it first sat out at, the last
            // height the member vouched for it at while it sat out, and at
            // how many heights it did.
            const since = (txs: unknown[], height: number, vouched = 0, turns = vouched ? 1 : 0) =>
                hashes(txs).map(hash => [hash, { since: height, vouched, turns }] as [string, SatOut])
            const sat = (entries: Array<[string, number, number?, number?]>) =>
                new Map(entries.map(([hash, height, vouched, turns]) => since([{ hash }], height, vouched, turns)[0]))

            it("offers first the txs that sat a round out, the one that first did so longest ago first, and the rest as given", () => {
                const pool = ["a", "b", "c", "d", "e"].map(hash => identity(hash)) as never[]
                const sittingOut = sat([["d", 100], ["b", 99], ["e", 99], ["gone", 90]])
                expect(hashes(offerOrder(HEIGHT, pool, sittingOut))).toEqual(["b", "e", "d", "a", "c"])
                expect(hashes(pool)).toEqual(["a", "b", "c", "d", "e"])

                // Nothing sat out: the order given.
                expect(hashes(offerOrder(HEIGHT + 1, pool, new Map()))).toEqual(["a", "b", "c", "d", "e"])
            })

            it("offers the txs the member vouched for in two or more rounds they sat out after the rest, the one it vouched for longest ago first, and leaves one it vouched for once in its place", () => {
                const pool = ["a", "b", "c", "d", "e", "f", "g", "h"].map(hash => identity(hash)) as never[]
                // The member vouched for none of d and g, which sat out
                // since 98 and 100; once for e and h, which sat out since
                // 99 and 96; and more often for a, last at 100, and for c
                // and f, last at 99.
                const sittingOut = sat([
                    ["a", 97, 100, 3],
                    ["c", 99, 99, 2],
                    ["e", 99, 100, 1],
                    ["f", 98, 99, 2],
                    ["g", 100],
                    ["d", 98],
                    ["h", 96, 98, 1],
                ])
                expect(hashes(offerOrder(HEIGHT, pool, sittingOut))).toEqual(["h", "d", "e", "g", "b", "f", "c", "a"])
                expect(hashes(pool)).toEqual(["a", "b", "c", "d", "e", "f", "g", "h"])
            })

            it("records the height a tx first sat out at, for as long as it sits out", () => {
                const first = sittingOutSince(["x", "y"], new Map(), 101, A)
                expect([...first]).toEqual([...since([identity("x"), identity("y")], 101)])
                // y was forged at 102; z sat out for the first time.
                expect([...sittingOutSince(["x", "z"], first, 102, A)]).toEqual([
                    ...since([identity("x")], 101),
                    ...since([identity("z")], 102),
                ])
            })

            it("records the last height the member vouched for a tx at that sat the round out, and at how many heights it did", () => {
                // A's requests vouch for x and the txs of `full`, and
                // `past` is past its share; B's vouch for x alone.
                const [x, past] = [identity("x"), sized("past", MOST)]
                const full = atLimit("full", PER_SHARE - 1)
                noteOffers(HEIGHT, A, [x, ...full, past])
                noteOffers(HEIGHT, B, [x])
                const out = hashes([x, ...full, past])
                const first = sittingOutSince(out, new Map(), HEIGHT, A)
                expect([...first]).toEqual([...since([x, ...full], HEIGHT, HEIGHT), ...since([past], HEIGHT)])
                // Each member records its own vouches.
                expect([...sittingOutSince(out, new Map(), HEIGHT, B)]).toEqual([
                    ...since([x], HEIGHT, HEIGHT),
                    ...since([...full, past], HEIGHT),
                ])
                // The same after another merge at the height.
                expect([...sittingOutSince(out, first, HEIGHT, A)]).toEqual([...first])

                // At 102 A vouches for `past` and x, and for no more.
                state.lastBlockNumber = HEIGHT
                noteOffers(HEIGHT + 1, A, [past, x, ...atLimit("more", PER_SHARE), ...full])
                const second = sittingOutSince(out, first, HEIGHT + 1, A)
                expect([...second]).toEqual([
                    ...since([x], HEIGHT, HEIGHT + 1, 2),
                    ...since(full, HEIGHT, HEIGHT),
                    ...since([past], HEIGHT, HEIGHT + 1),
                ])
                expect([...sittingOutSince(out, second, HEIGHT + 1, A)]).toEqual([...second])
            })

            it("forges a tx that sat a round out at the next height when more than a share of txs with earlier timestamps arrives at every height", () => {
                // At each height a share of txs and one more, signed 9
                // minutes before it, arrive. At 101 they are ahead of t in
                // the pool's order and t sits out with the last of them; at
                // 102 the two are offered first.
                const forged = forgedAt(
                    height => [...load(height, clock(height) - 9 * MINUTE), ...(height === HEIGHT ? [t] : [])],
                    HEIGHT + 49,
                )
                expect(forged.t).toBe(HEIGHT + 1)
                expect(forged[nth(101, LAST)]).toBe(HEIGHT + 1)
                // The rest is forged as it arrived, a share a height.
                expect(forged[nth(101, 0)]).toBe(HEIGHT)
                expect(forged[nth(102, 0)]).toBe(HEIGHT + 1)
                expect(forged[nth(102, LAST)]).toBe(HEIGHT + 2)
            })

            it("forges a tx that sat a round out at the next height when more than a share of later txs arrives at every height after it", () => {
                const forged = forgedAt(
                    height =>
                        height === HEIGHT
                            ? [...load(height, clock(height) - 1000), t]
                            : load(height, clock(height)),
                    HEIGHT + 59,
                )
                expect(forged.t).toBe(HEIGHT + 1)
            })

            it("forges a tx one height after the last of the txs that sat out ahead of it, whatever arrives later", () => {
                // Ten shares of txs are ahead of t in the pool at 101: a
                // member vouches for one share of them a height, and for t
                // at the height after the tenth. One more share arrives at
                // every height and stays behind t.
                const ahead = (height: number) =>
                    height === HEIGHT
                        ? Array.from({ length: 10 }, (_, i) =>
                              limitSized(`ahead${i}`, PER_SHARE, clock(height) - 1000 + i),
                          ).flat()
                        : limitSized(`later${height}`, PER_SHARE, clock(height) - 9 * MINUTE)
                const forged = forgedAt(height => [...ahead(height), ...(height === HEIGHT ? [t] : [])], HEIGHT + 20)
                const last = PER_SHARE - 1
                expect(forged["ahead0.0"]).toBe(HEIGHT)
                expect(forged[`ahead0.${last}`]).toBe(HEIGHT)
                expect(forged["ahead9.0"]).toBe(HEIGHT + 9)
                expect(forged[`ahead9.${last}`]).toBe(HEIGHT + 9)
                expect(forged.t).toBe(HEIGHT + 10)
                // What arrived later fills the share behind t, and no more.
                expect(forged["later102.0"]).toBe(HEIGHT + 10)
                expect(forged[`later102.${last}`]).toBe(HEIGHT + 11)
            })

            it("forges a tx behind a pool's byte cap of txs at the size limit while its reference block is still in the window", () => {
                expect(SHARE * REFERENCE_BLOCK_ROOM).toBeGreaterThanOrEqual(MEMPOOL_MAX_BYTES)
                // A pool's byte cap of txs at the size limit is ahead of t
                // at 101, and a share more arrives at every height.
                const full = MEMPOOL_MAX_BYTES / MOST
                const forged = forgedAt(
                    height =>
                        height === HEIGHT
                            ? [...limitSized("ahead", full, clock(height) - 1000), t]
                            : limitSized(`later${height}`, PER_SHARE, clock(height)),
                    HEIGHT + REFERENCE_BLOCK_ROOM,
                )
                expect(forged.t).toBe(HEIGHT + full / PER_SHARE)
                expect(forged.t).toBeLessThanOrEqual(HEIGHT + REFERENCE_BLOCK_ROOM)
            })

            it("offers in the same order at every merge of a height, so a peer that missed a request counts the same vouches from the next", () => {
                // A's pool at 101, half a share of txs under each name: w1
                // and w2 sat earlier rounds out past A's share, u since 99
                // with A's vouch at 100, and v with its vouches at 99 and 100.
                const [v, u, f1, f2, w1, w2] = ["v", "u", "f1", "f2", "w1", "w2"].map(name =>
                    atLimit(name, PER_SHARE / 2),
                )
                const pool = [...v, ...u, ...f1, ...f2, ...w1, ...w2]
                const record = new Map([
                    ...since(w2, 98),
                    ...since(w1, 100),
                    ...since(u, 99, 100),
                    ...since(v, 98, 100, 2),
                ])
                const first = offerOrder(HEIGHT, pool, record)
                expect(hashes(first)).toEqual(hashes([...w2, ...u, ...w1, ...f1, ...f2, ...v]))
                noteOffers(HEIGHT, A, first)
                expect(vouchedBy(A, hashes(pool))).toEqual(hashes([...u, ...w2]))

                // The round is run again at 101, after all but w2 sat the
                // first merge out on A: its request carries the same order.
                const satOut = sittingOutSince(hashes([...v, ...u, ...f1, ...f2, ...w1]), record, HEIGHT, A)
                const again = offerOrder(HEIGHT, pool, satOut)
                expect(hashes(again)).toEqual(hashes(first))
                // At the next height A offers w1 and what sat out at 101
                // first, ahead of a tx that leads the pool's order, and
                // after that one v and u, which it vouched for twice.
                const later = [identity("n"), ...v, ...u, ...f1, ...f2, ...w1] as never[]
                const next = offerOrder(HEIGHT + 1, later, satOut)
                expect(hashes(next)).toEqual([...hashes([...w1, ...f1, ...f2]), "n", ...hashes([...v, ...u])])

                // A peer that only A's second request at 101 reached.
                resetIdentityQuorum()
                noteOffers(HEIGHT, A, JSON.parse(JSON.stringify(again)))
                expect(vouchedBy(A, hashes(pool))).toEqual(hashes([...u, ...w2]))
            })

            it("counts a member's vouches by its requests alone, whatever sat out on the node that counts", () => {
                // Half a share of txs under each name. A offers y first,
                // which sat out on it; the pool's order has it last.
                const [f1, f2, y] = ["f1", "f2", "y"].map(name => atLimit(name, PER_SHARE / 2))
                const pool = [...f1, ...f2, ...y]
                const request = JSON.stringify(offerOrder(HEIGHT, pool, new Map(since(y, 100))))
                const counted = [
                    new Map<string, SatOut>(),
                    new Map([...since(f1, 99), ...since(f2, 99)]),
                    new Map(since(y, 90)),
                    new Map([...since(f1, 95, 100, 2), ...since(y, 95, 99)]),
                ].map(own => {
                    // A node that has `own` sitting out, and offers so.
                    resetIdentityQuorum()
                    noteOffers(HEIGHT, B, offerOrder(HEIGHT, pool, own))
                    noteOffers(HEIGHT, A, JSON.parse(request))
                    return vouchedBy(A, hashes(pool))
                })
                const f1AndY = hashes([...f1, ...y])
                expect(counted).toEqual([f1AndY, f1AndY, f1AndY, f1AndY])
            })

            it("has every member forge with the same txs in each merge at a height when each member offers in an order of its own", () => {
                // The pools of the test above. x sat out on A, B and C,
                // which offer it ahead of the shares of large txs; y on D.
                const [x, y] = [identity("x"), identity("y")]
                const f = ["f1", "f2", "f3"].map(name => atLimit(name, PER_SHARE))
                const g = ["g1", "g2", "g3"].map(name => atLimit(name, PER_SHARE))
                const pools: Record<string, never[]> = {
                    [A]: [...f.flat(), ...g.flat(), x, y],
                    [B]: [...f.flat(), ...g.flat(), x, y],
                    [C]: [...f.flat(), x],
                    [D]: [...g.flat(), y],
                }
                const satOut: Record<string, Map<string, SatOut>> = {
                    [A]: sat([["x", 99]]),
                    [B]: sat([["x", 100], ["y", 100]]),
                    [C]: sat([["x", 98]]),
                    [D]: sat([["y", 99]]),
                }
                const offered: Record<string, never[]> = {}
                for (const member of COMMITTEE) {
                    resetIdentityQuorum()
                    offered[member] = offerOrder(HEIGHT, pools[member], satOut[member])
                }
                expect(COMMITTEE.map(member => hashes(offered[member])[0])).toEqual(["x", "x", "x", "y"])
                // A, B and C vouch for x and for as many of f1 as their
                // share has room for after it, which is all but the last;
                // D, whose check refuses these, pools them from copies.
                const withX = [...hashes(f[0]).slice(0, -1), "x"].sort()
                expect(forgeSets(offered, 1)).toEqual([withX, withX, withX, withX])
                // In a second merge at the height D is given the same
                // copies, and every member forges with none of them.
                expect(forgeSets(offered, 2)).toEqual([[], [], [], []])
                for (const attempts of [1, 2]) {
                    expect(adoptSets(offered, attempts)).toEqual([[], [], [], withX])
                }
            })

            describe("when four of ten members hold txs that no other member's check accepts", () => {
                const FOUR = [0, 1, 2, 3]
                const early = clock(HEIGHT) - 9 * MINUTE
                // `count` txs at the size limit, signed before any other,
                // that reach member `i` alone and that only its check accepts.
                const own = (name: string, i: number, count: number): Arrival[] =>
                    limitSized(`${name}-${i}`, count, early).map(tx => ({ tx, at: [i], takes: [i] }))
                // t, as it reaches the members `at` before the round of `height`.
                const tAt = (height: number, at = EVERY): Arrival => ({
                    tx: signedAt("t", 2 * KIB, clock(height)),
                    at,
                    takes: EVERY,
                })

                it("forges a tx every member holds in the round it arrives, when the four each vouched for their txs in two earlier rounds", () => {
                    const forged = forgedByTen(
                        height => [
                            ...(height === HEIGHT ? FOUR.flatMap(i => own("held", i, PER_SHARE + 1)) : []),
                            ...(height === HEIGHT + 3 ? [tAt(height)] : []),
                        ],
                        HEIGHT + 12,
                    )
                    expect(forged).toEqual({ t: HEIGHT + 3 })
                })

                it("forges it in the round after it arrives, when it arrives the round after the four's txs did", () => {
                    const forged = forgedByTen(
                        height => [
                            ...(height === HEIGHT ? FOUR.flatMap(i => own("held", i, PER_SHARE + 1)) : []),
                            ...(height === HEIGHT + 1 ? [tAt(height)] : []),
                        ],
                        HEIGHT + 12,
                    )
                    expect(forged).toEqual({ t: HEIGHT + 2 })
                })

                it("forges it two rounds after the one it arrives in, when the four's txs arrive with it and are ahead of it in the pool's order", () => {
                    const forged = forgedByTen(
                        height => (height === HEIGHT ? [...FOUR.flatMap(i => own("held", i, PER_SHARE + 1)), tAt(height)] : []),
                        HEIGHT + 12,
                    )
                    expect(forged).toEqual({ t: HEIGHT + 2 })
                })

                it("vouches for each share of such txs in two rounds, and then for the tx behind them: four rounds after it arrives behind two shares on the four", () => {
                    // A share reaches each of the four before every round.
                    const forged = forgedByTen(
                        height => [
                            ...FOUR.flatMap(i => own(`new${height}`, i, PER_SHARE)),
                            ...(height === HEIGHT + 2 ? [tAt(height)] : []),
                        ],
                        HEIGHT + 12,
                    )
                    expect(forged).toEqual({ t: HEIGHT + 6 })
                })

                it("forges a tx in the round after it reaches one member alone, when that member and the four hold more than a share of their txs", () => {
                    const forged = forgedByTen(
                        height => [
                            ...(height === HEIGHT ? [...FOUR, 4].flatMap(i => own("held", i, 2 * PER_SHARE)) : []),
                            ...(height === HEIGHT + 4 ? [tAt(height, [4])] : []),
                        ],
                        HEIGHT + 12,
                    )
                    expect(forged).toEqual({ t: HEIGHT + 5 })
                })

                it("forges it two rounds after the one it arrives in, when the four start that round with no record and offer in the pool's order", () => {
                    // Restarted, or seated in the committee for the first time.
                    const forged = forgedByTen(
                        height => [
                            ...(height === HEIGHT ? FOUR.flatMap(i => own("held", i, PER_SHARE + 1)) : []),
                            ...(height === HEIGHT + 3 ? [tAt(height)] : []),
                        ],
                        HEIGHT + 12,
                        height => (height === HEIGHT + 3 ? FOUR : []),
                    )
                    expect(forged).toEqual({ t: HEIGHT + 5 })
                })
            })

            describe("when a tx reaches five of ten members before a round and the rest in its merge", () => {
                // t is signed before the txs of its round, so the five that
                // hold it vouch for it, and it sits that round out. Before
                // every round `count` txs at the size limit reach every member.
                const withLoad = (count: number, arrives: number) =>
                    forgedByTen(
                        height => [
                            ...limitSized(`load${height}`, count, clock(height)).map(tx => ({ tx, at: EVERY, takes: EVERY })),
                            ...(height === arrives
                                ? [{ tx: signedAt("t", 2 * KIB, clock(HEIGHT) - 1000), at: [0, 1, 2, 3, 4], takes: EVERY }]
                                : []),
                        ],
                        HEIGHT + 12,
                    )

                it("forges it in the next round, when a share of txs and one more reach every member before every round", () => {
                    expect(withLoad(PER_SHARE + 1, HEIGHT + 3).t).toBe(HEIGHT + 4)
                })

                it("forges it in the next round, when two shares of txs reach every member before every round", () => {
                    expect(withLoad(2 * PER_SHARE, HEIGHT).t).toBe(HEIGHT + 1)
                })
            })
        })
    })

    describe("in a later merge at a height", () => {
        // A merge begins when the member reads what it offers (offerOrder).
        const begin = (height: number, pool: unknown[] = []) =>
            offerOrder(height, pool as never[], new Map())
        const again = identity("z", "zk_attestationadd")
        const native = { hash: "n", content: { type: "native" } } as never

        it("decides by the vouchers in the first merge, and leaves every tx of the kind out in each merge after it", () => {
            // x is held here; this node's own check refused `kept`.
            const [x, kept] = [identity("x"), identity("kept")]
            begin(HEIGHT, [x])
            for (const member of [A, B, C]) noteOffers(HEIGHT, member, [x, kept] as never[])
            keepSpare(HEIGHT, B, kept)
            const first = settleIdentityQuorum(HEIGHT, COMMITTEE, QUORUM)
            expect([x, kept].map(first.sitsOut)).toEqual([false, false])
            expect(hashes(first.adopt)).toEqual(["kept"])

            for (const merge of [2, 3]) {
                begin(HEIGHT, [x, kept])
                const later = settleIdentityQuorum(HEIGHT, COMMITTEE, QUORUM)
                expect([merge, ...[x, kept].map(later.sitsOut)]).toEqual([merge, true, true])
                // The copy a quorum vouched for is still given to be pooled.
                expect(hashes(later.adopt)).toEqual(["kept"])
                // A tx whose proof apply checks again, and one that is no
                // identity tx, are not held back.
                expect([again, native].map(later.sitsOut)).toEqual([false, false])
            }
        })

        it("decides by the vouchers again in the first merge of the next height", () => {
            const x = identity("x")
            for (const merge of [1, 2]) {
                begin(HEIGHT, [x])
                for (const member of [A, B, C]) noteOffers(HEIGHT, member, [x] as never[])
                expect([merge, settleIdentityQuorum(HEIGHT, COMMITTEE, QUORUM).sitsOut(x)]).toEqual([merge, merge > 1])
            }
            state.lastBlockNumber = HEIGHT
            begin(HEIGHT + 1, [x])
            // Two vouch for it: it sits out. A third: it does not.
            for (const member of [A, B]) noteOffers(HEIGHT + 1, member, [x] as never[])
            expect(settleIdentityQuorum(HEIGHT + 1, COMMITTEE, QUORUM).sitsOut(x)).toBe(true)
            noteOffers(HEIGHT + 1, C, [x] as never[])
            expect(settleIdentityQuorum(HEIGHT + 1, COMMITTEE, QUORUM).sitsOut(x)).toBe(false)
        })

        it("counts a merge from its start: one that began and was not settled was the first", () => {
            const x = identity("x")
            begin(HEIGHT, [x])
            begin(HEIGHT, [x])
            for (const member of [A, B, C]) noteOffers(HEIGHT, member, [x] as never[])
            expect(settleIdentityQuorum(HEIGHT, COMMITTEE, QUORUM).sitsOut(x)).toBe(true)
        })

        it("takes a merge for the first when the node recorded none at the height: after a restart, or when it joins late", () => {
            const x = identity("x")
            begin(HEIGHT, [x])
            begin(HEIGHT, [x])
            resetIdentityQuorum()
            begin(HEIGHT, [x])
            for (const member of [A, B, C]) noteOffers(HEIGHT, member, [x] as never[])
            expect(settleIdentityQuorum(HEIGHT, COMMITTEE, QUORUM).sitsOut(x)).toBe(false)
        })

        it("records a tx a later merge leaves out as sitting the height out, so the next height offers it first", () => {
            const [n, x] = [identity("n"), identity("x")]
            begin(HEIGHT, [n, x])
            for (const member of [A, B, C]) noteOffers(HEIGHT, member, [x] as never[])
            expect(settleIdentityQuorum(HEIGHT, COMMITTEE, QUORUM).sitsOut(x)).toBe(false)
            const first = sittingOutSince([], new Map(), HEIGHT, A)
            begin(HEIGHT, [n, x])
            expect(settleIdentityQuorum(HEIGHT, COMMITTEE, QUORUM).sitsOut(x)).toBe(true)
            const record = sittingOutSince(["x"], first, HEIGHT, A)
            expect([...record]).toEqual([["x", { since: HEIGHT, vouched: HEIGHT, turns: 1 }]])
            state.lastBlockNumber = HEIGHT
            expect(hashes(offerOrder(HEIGHT + 1, [n, x] as never[], record))).toEqual(["x", "n"])
        })

        describe("on a committee of ten with a quorum of 7", () => {
            const TEN = Array.from({ length: 10 }, (_, i) => "0x" + (0xa0 + i).toString(16).repeat(32))
            const NINE = [0, 1, 2, 3, 4, 5, 6, 7, 8]
            const ALL = [...NINE, 9]
            type Tx = { hash: string }
            // The request `from` sends `to`, given what `from` offers.
            type Sends = (from: number, to: number, offered: Tx[]) => Tx[]
            const everyOffer: Sends = (_from, _to, offered) => offered

            // Ten members, each a process of its own: before a member takes
            // a step, the module is put back as that member's own steps so
            // far left it. `accepts` tells whether a member's own check
            // accepts a tx.
            const committee = (accepts: (member: number, hash: string) => boolean) => {
                const pools = TEN.map(() => new Map<string, Tx>())
                const records: ReadonlyMap<string, SatOut>[] = TEN.map(() => new Map())
                const ran: Array<Array<() => unknown>> = TEN.map(() => [])
                const as = <T>(member: number, height: number, step: () => T): T => {
                    const atHeight = () => {
                        state.lastBlockNumber = height - 1
                        return step()
                    }
                    resetIdentityQuorum()
                    for (const earlier of ran[member]) earlier()
                    ran[member].push(atHeight)
                    return atHeight()
                }
                // One attempt at `height` by `members`, each taking the
                // steps of a merge: it offers its pool and vouches for it,
                // takes the request each of `senders` sends it, pooling
                // what its check accepts and keeping a copy of the rest,
                // and settles. Gives the txs each of `members` forges with.
                const attempt = (height: number, members: number[], sends: Sends = everyOffer, senders = members) => {
                    const offered = new Map<number, Tx[]>()
                    for (const member of members) {
                        const pool = [...pools[member].values()]
                        const record = records[member]
                        offered.set(
                            member,
                            as(member, height, () => {
                                const own = offerOrder(height, pool, record)
                                noteOffers(height, TEN[member], own as never[])
                                return own
                            }),
                        )
                    }
                    for (const to of members) {
                        for (const from of senders.filter(sender => sender !== to)) {
                            const request: Tx[] = JSON.parse(JSON.stringify(sends(from, to, offered.get(from) ?? [])))
                            const refused = request.filter(tx => !pools[to].has(tx.hash) && !accepts(to, tx.hash))
                            as(to, height, () => {
                                noteOffers(height, TEN[from], request as never[])
                                for (const tx of refused) keepSpare(height, TEN[from], tx as never)
                            })
                            for (const tx of request) if (accepts(to, tx.hash)) pools[to].set(tx.hash, tx)
                        }
                    }
                    return members.map(member => {
                        const held = [...pools[member].values()]
                        const before = records[member]
                        const settled = as(member, height, () => {
                            const { adopt, sitsOut } = settleIdentityQuorum(height, TEN, 7)
                            const pool = [...held, ...adopt.filter(tx => !hashes(held).includes(tx.hash))] as Tx[]
                            const out = pool.filter(tx => sitsOut(tx as never))
                            return { pool, out, record: sittingOutSince(hashes(out), before, height, TEN[member]) }
                        })
                        for (const tx of settled.pool) pools[member].set(tx.hash, tx)
                        records[member] = settled.record
                        return hashes(settled.pool.filter(tx => !settled.out.includes(tx))).sort()
                    })
                }
                // A member that starts again holds its pool and no record.
                const restart = (member: number) => {
                    ran[member] = []
                    records[member] = new Map()
                }
                const holders = (hash: string) => ALL.filter(member => pools[member].has(hash))
                return { pools, records, attempt, restart, holders }
            }
            // How many of the members forge with the same txs, at most.
            const agreeing = (forged: string[][]) => {
                const count = new Map<string, number>()
                for (const txs of forged) count.set(txs.join(), (count.get(txs.join()) ?? 0) + 1)
                return Math.max(...count.values())
            }

            // x, a tx of the kind, and z, one whose proof apply checks again
            // and which every member holds.
            const x = identity("x") as Tx
            const z = identity("z", "zk_attestationadd") as Tx
            const seeded = (accepts: (member: number) => boolean, holdX: number[]) => {
                const ten = committee((member, hash) => hash !== "x" || accepts(member))
                for (const member of ALL) ten.pools[member].set("z", z)
                for (const member of holdX) ten.pools[member].set("x", x)
                return ten
            }
            const SIX = [0, 1, 2, 3, 4, 5]
            // Every member's request arrives as it was offered. The tenth
            // member's, which has x, reaches the members `to` with it.
            const xOfTenthReaches =
                (to: number[]): Sends =>
                (from, receiver, offered) =>
                    from === 9 ? (to.includes(receiver) ? [x] : []) : offered
            const withX = (members: number[]) => NINE.map(member => (members.includes(member) ? ["x", "z"] : ["z"]))
            const WITHOUT = NINE.map(() => ["z"])

            it("has every member forge with the same txs from the second merge at a height on, when six of nine counted a quorum for a tx in the first and three did not", () => {
                // The check of the first six accepts x; the other three
                // refuse it and keep the copies the six send.
                const ten = seeded(member => SIX.includes(member), SIX)
                const toTheSix = xOfTenthReaches(SIX)
                // First merge: the six count seven vouchers, the three six.
                const first = ten.attempt(HEIGHT, NINE, toTheSix, ALL)
                expect(first).toEqual(withX(SIX))
                expect(agreeing(first)).toBe(6)
                for (const merge of [2, 3]) {
                    const later = ten.attempt(HEIGHT, NINE, toTheSix, ALL)
                    expect([merge, later]).toEqual([merge, WITHOUT])
                    expect(agreeing(later)).toBe(9)
                }
                // x stays pooled where it was held, and nowhere else.
                expect(ten.holders("x")).toEqual(SIX)

                // The next height decides again: its first merge by the
                // vouchers, the one after it without x.
                expect(ten.attempt(HEIGHT + 1, NINE, toTheSix, ALL)).toEqual(withX(SIX))
                expect(ten.attempt(HEIGHT + 1, NINE, toTheSix, ALL)).toEqual(WITHOUT)
                expect(ten.holders("x")).toEqual(SIX)
            })

            it("forges with a tx a quorum vouched for in the first merge, without it in a second at that height, and with it at the next height", () => {
                // Seven hold x; the check of the other three refuses it.
                const SEVEN = [...SIX, 6]
                const ten = seeded(member => SEVEN.includes(member), SEVEN)
                const everyone = ALL.map(() => ["x", "z"])
                expect(ten.attempt(HEIGHT, ALL)).toEqual(everyone)
                // The three pooled it from the copies they kept.
                expect(ten.holders("x")).toEqual(ALL)
                expect(ten.attempt(HEIGHT, ALL)).toEqual(ALL.map(() => ["z"]))
                expect(ten.holders("x")).toEqual(ALL)
                // Each member vouched for it at the height it sat out, once.
                expect(ALL.map(member => ten.records[member].get("x"))).toEqual(
                    ALL.map(() => ({ since: HEIGHT, vouched: HEIGHT, turns: 1 })),
                )
                expect(ten.attempt(HEIGHT + 1, ALL)).toEqual(everyone)
                expect(ALL.map(member => ten.records[member].size)).toEqual(ALL.map(() => 0))
            })

            it("has a member whose first merge at a height is a later attempt decide by the vouchers, and every member leave the txs out in the attempt after", () => {
                // Every member's check accepts x, and all nine hold it. The
                // first `started` of them start again after the first
                // attempt, so the second attempt is their first merge.
                for (const [started, agree] of [[1, 8], [2, 7], [3, 6]]) {
                    const ten = seeded(() => true, NINE)
                    expect(ten.attempt(HEIGHT, NINE)).toEqual(withX(NINE))
                    const again = NINE.slice(0, started)
                    for (const member of again) ten.restart(member)
                    const second = ten.attempt(HEIGHT, NINE)
                    expect([started, second]).toEqual([started, withX(again)])
                    expect([started, agreeing(second)]).toEqual([started, agree])
                    expect([started, ten.attempt(HEIGHT, NINE)]).toEqual([started, WITHOUT])
                }
            })

            it("has a member that joins at a later attempt forge with what a quorum vouches for there, alone, and all forge with it at the next height", () => {
                // Six hold x. The seventh member's check refuses it; it
                // takes no part in the first attempt, and in the second the
                // tenth member's request with x reaches it alone.
                const ten = seeded(member => SIX.includes(member), SIX)
                const others = NINE.filter(member => member !== 6)
                expect(ten.attempt(HEIGHT, others, xOfTenthReaches([]), [...others, 9])).toEqual(others.map(() => ["z"]))
                const second = ten.attempt(HEIGHT, NINE, xOfTenthReaches([6]), ALL)
                expect(second).toEqual(withX([6]))
                expect(agreeing(second)).toBe(8)
                // It pooled x from a copy. In its second merge it leaves x
                // out as the others do.
                expect(ten.holders("x")).toEqual([...SIX, 6])
                expect(ten.attempt(HEIGHT, NINE, xOfTenthReaches([6]), ALL)).toEqual(WITHOUT)
                // Seven of the nine now vouch for x: at the next height
                // every member counts a quorum without the tenth's vouch.
                expect(ten.attempt(HEIGHT + 1, NINE, xOfTenthReaches([]), ALL)).toEqual(withX(NINE))
            })
        })
    })

    describe("the size of one identity tx whose proof only admission judges", () => {
        const native = (hash: string, bytes: number) =>
            ({ hash, content: { type: "native", data: ["native", {}] }, pad: "0".repeat(bytes) }) as never

        it("takes one that is at the limit exactly, and refuses one a byte over, naming the limit", () => {
            expect(MOST).toBe(128 * 1024)
            expect(txWireBytes(sized("x", MOST))).toBe(MOST)
            expect(identitySizeRefusal(sized("x", MOST))).toBeNull()
            expect(txWireBytes(sized("y", MOST + 1))).toBe(MOST + 1)
            expect(identitySizeRefusal(sized("y", MOST + 1))).toBe(
                `Identity transaction is ${MOST + 1} bytes as sent, over the limit of ${MOST}`,
            )
        })

        it("refuses one that would fit a sender's share when it is over the limit", () => {
            expect(SPARE_BYTES_PER_SENDER).toBeGreaterThan(MOST)
            expect(identitySizeRefusal(sized("x", SPARE_BYTES_PER_SENDER))).toBe(
                `Identity transaction is ${SPARE_BYTES_PER_SENDER} bytes as sent, over the limit of ${MOST}`,
            )
        })

        it("holds a tx whose proof apply checks again to its kind's limit, and no tx that is no identity tx", () => {
            expect(identitySizeRefusal(sized("r", MOST, "xm_identity_remove"))).toBeNull()
            expect(identitySizeRefusal(sized("r", MOST + 1, "xm_identity_remove"))).toMatch(/over the limit of 131072$/)
            expect(identitySizeRefusal(native("n", MOST + 1))).toBeNull()
            expect(identitySizeRefusal(undefined as never)).toBeNull()
        })

        it("holds a TLSN link to the presentation the chain verifies, or to what gossip carries while that fork is dormant", () => {
            const tlsn = (hash: string, bytes: number) => sized(hash, bytes, "tlsn_identity_assign")
            try {
                tlsnParams = null
                expect(identitySizeRefusal(tlsn("t", TXS_MAX_BYTES))).toBeNull()
                expect(identitySizeRefusal(tlsn("t", TXS_MAX_BYTES + 1))).toMatch(`over the limit of ${TXS_MAX_BYTES}`)

                tlsnParams = { maxPresentationBytes: 64 * 1024 }
                const limit = 6 * 64 * 1024 + TLSN_IDENTITY_CLAIM_SLACK_BYTES
                expect(identitySizeRefusal(tlsn("t", limit))).toBeNull()
                expect(identitySizeRefusal(tlsn("t", limit + 1))).toMatch(`over the limit of ${limit}`)
                // A block of 4 MiB holds many of the largest
                expect(limit).toBeLessThan(BLOCK_MAX_CONTENT_BYTES / 8)
            } finally {
                tlsnParams = null
            }
        })

        it("records a vouch for each tx of the kind a pool or request carries, and for no other", () => {
            const carried = [
                identity("x"),
                identity("r", "xm_identity_remove"),
                native("n", 1),
                { hash: 7, content: { type: "identity", data: ["identity", { method: "xm_identity_assign" }] } },
                null,
            ] as never[]
            for (const member of [A, B, C]) noteOffers(HEIGHT, member, carried)
            keepSpare(HEIGHT, A, identity("x"))
            // Kept only where it was vouched for: r and n were not.
            keepSpare(HEIGHT, A, identity("r"))
            keepSpare(HEIGHT, A, identity("n"))
            expect(hashes(settleIdentityQuorum(HEIGHT, COMMITTEE, QUORUM).adopt)).toEqual(["x"])
        })

        it("records no vouch for a copy over the limit, whoever carries it, and one for a copy at the limit", () => {
            for (const member of COMMITTEE) {
                noteOffers(HEIGHT, member, [sized("x", MOST), sized("y", MOST + 1)])
            }
            const { sitsOut } = settleIdentityQuorum(HEIGHT, COMMITTEE, 1)
            expect(sitsOut(identity("x"))).toBe(false)
            expect(sitsOut(identity("y"))).toBe(true)
        })

        it("keeps a tx at the limit from a voucher whose share is free, and adopts it", () => {
            const tx = sized("x", MOST)
            for (const member of [A, B, C]) noteOffers(HEIGHT, member, [tx])
            keepSpare(HEIGHT, B, tx)
            expect(settleIdentityQuorum(HEIGHT, COMMITTEE, QUORUM).adopt).toEqual([tx])
        })

        // A copy of `bytes` whose row is larger: it comes without the
        // ed25519_signature, status, extra and nonce its row reads back with.
        const grows = (hash: string, bytes: number) => {
            const tx = { hash, content: { ...(identity(hash) as any).content, pad: "" } }
            tx.content.pad = "0".repeat(bytes - txWireBytes(tx))
            return tx as never
        }
        const FILLED_IN = 69

        it("measures the row the merge stores too, and refuses a tx that is over the limit only there", () => {
            expect(txWireBytes(grows("x", MOST))).toBe(MOST)
            expect(txWireBytes(storedRow(mergeRowValues(grows("x", MOST))))).toBe(MOST + FILLED_IN)
            expect(identitySizeRefusal(grows("x", MOST))).toBe(
                `Identity transaction is ${MOST + FILLED_IN} bytes as stored, over the limit of ${MOST}`,
            )
            expect(identitySizeRefusal(grows("y", MOST - FILLED_IN + 1))).not.toBeNull()
            expect(identitySizeRefusal(grows("z", MOST - FILLED_IN))).toBeNull()
        })

        it("measures each row it is told the tx is stored as", () => {
            const tx = grows("x", 1024)
            expect(identitySizeRefusal(tx, [tx, { ...(tx as object), status: "p".repeat(MOST) }])).toMatch(
                / bytes as stored, over the limit of /,
            )
            expect(identitySizeRefusal(tx, [tx, { ...(tx as object), status: "pending" }])).toBeNull()
        })

        it("refuses, and does not throw on, a tx nested too deep to be written out", () => {
            let nested: unknown[] = []
            for (let i = 0; i < 200_000; i++) nested = [nested]
            const tx = { ...(identity("x") as object), ed25519_signature: nested } as never
            expect(identitySizeRefusal(tx)).toMatch(/over the limit of/)
            noteOffers(HEIGHT, A, [tx])
            expect(settleIdentityQuorum(HEIGHT, COMMITTEE, 1).sitsOut(tx)).toBe(true)
        })

        it("records no vouch for a tx whose row is over the limit, and one for a tx whose row is at the limit", () => {
            for (const member of COMMITTEE) {
                noteOffers(HEIGHT, member, [grows("x", MOST), grows("z", MOST - FILLED_IN)])
            }
            const { sitsOut } = settleIdentityQuorum(HEIGHT, COMMITTEE, QUORUM)
            expect(sitsOut(identity("x"))).toBe(true)
            expect(sitsOut(identity("z"))).toBe(false)
        })
    })

    describe("the row a pooled tx reads back as", () => {
        it("has the columns of the pool's table, in its order, and nothing else of the tx", async () => {
            const { getMetadataArgsStorage } = await import("typeorm")
            const table = (await import("@/model/entities/Mempool")).MempoolTx
            const columns = getMetadataArgsStorage()
                .columns.filter(column => column.target === table)
                .map(column => column.propertyName)
            expect(columns.length).toBe(10)
            expect(Object.keys(storedRow({ pad: "x" }))).toEqual(columns)
        })

        it("reads a bigint column as the decimal text of what Postgres read, and a missing nonce as its default", () => {
            const read = (value: unknown) => storedRow({ timestamp: value, nonce: value })
            expect(read(1_800_000_000_000)).toMatchObject({ timestamp: "1800000000000", nonce: "1800000000000" })
            expect(read(12n).timestamp).toBe("12")
            expect(read(" 0x7fffffffffffffff ").timestamp).toBe("9223372036854775807")
            expect(read("-1_000").nonce).toBe("-1000")
            expect(storedRow({}).nonce).toBe("0")
            expect(storedRow({ nonce: null }).nonce).toBeNull()
            // No int8: the insert fails on it, and it is left as it is.
            expect(read(1.5).timestamp).toBe(1.5)
            expect(read("soon").timestamp).toBe("soon")
        })

        it("reads a text column as the string the driver sends for the value", () => {
            const { prepareValue } = require("pg/lib/utils") as { prepareValue(value: unknown): unknown }
            const values = ["pending", "", 5, true, { a: "b\"c" }, [], ["a", null, ["b\"c\\d", 1.5, false], { k: [1] }]]
            for (const value of values) {
                const row = storedRow({ status: value, ed25519_signature: value })
                expect(row.status).toBe(prepareValue(value))
                expect(row.ed25519_signature).toBe(prepareValue(value))
            }
            expect(storedRow({ status: ["a", null, ["b\"c"]] }).status).toBe("{\"a\",NULL,{\"b\\\"c\"}}")
            expect(storedRow({})).toMatchObject({ ed25519_signature: null, status: null, extra: null })
        })

        it("is the row the merge stores, and the same row when a member stores it from that copy", () => {
            const content = { type: "identity", timestamp: "0x10", nonce: 3 }
            const signature = { type: "ed25519", data: "ab" }
            const row = storedRow(
                mergeRowValues({
                    hash: "x",
                    timestamp: "unsigned",
                    nonce: "unsigned",
                    status: "confirmed",
                    content,
                    signature,
                    ed25519_signature: 7,
                    blockNumber: 100,
                    reference_block: 99,
                    extra: { b: 1 },
                    pad: "x",
                }),
            )
            expect(row).toEqual({
                hash: "x",
                timestamp: "16",
                content,
                signature,
                ed25519_signature: "7",
                status: "pending",
                blockNumber: 100,
                // A peer's unsigned extra is not stored
                extra: null,
                nonce: "3",
                reference_block: 99,
            })
            expect(storedRow(mergeRowValues(row))).toEqual(row)
        })
    })
})
