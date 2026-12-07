/**
 * A validator's signed gossip height counts up to our own head. Above it, a
 * peer counts only up to the blocks it served that verified with quorum.
 * Once the peer fails to serve, those are ignored until it serves or the
 * window lapses; what other nodes corroborated about it still counts.
 */

import {
    afterEach,
    beforeEach,
    describe,
    expect,
    it,
    jest,
    setSystemTime,
} from "bun:test"

const sharedState = { lastBlockNumber: 100, batchSyncBlockSize: 100 }
let onlinePeers: any[] = []
let staked = new Set<string>(["overclaiming", "honest"])

jest.mock("src/utilities/logger", () => ({
    __esModule: true,
    default: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), warning: jest.fn(), error: jest.fn() },
}))
jest.mock("src/utilities/sharedState", () => ({ getSharedState: sharedState }))
jest.mock("src/libs/peer", () => ({
    PeerManager: { getInstance: () => ({ getOnlinePeers: async () => onlinePeers }) },
}))
jest.mock("src/libs/consensus/stakedSet", () => ({ getStakedSet: async () => staked }))

const {
    CATCH_UP_IDLE_MS,
    DISCREDIT_MS,
    claimedHeight,
    clearDiscreditedHeights,
    creditAdvertisedHeight,
    creditVerifiedHeight,
    credibleHeight,
    discreditAdvertisedHeight,
    endCatchUp,
    getAheadValidatorPeers,
    isNetworkAhead,
    markCatchUp,
    renewCatchUp,
} = await import("./networkAheadVeto")

const peer = (identity: string, sync: number, gossip: number): any => ({
    identity,
    connection: { string: identity },
    sync: { block: sync },
    gossip: { height: gossip },
})

beforeEach(() => {
    clearDiscreditedHeights()
    sharedState.lastBlockNumber = 100
    onlinePeers = []
    staked = new Set(["overclaiming", "honest"])
})

describe("credibleHeight", () => {
    it("counts an advertised height up to our head", () => {
        expect(credibleHeight(peer("p", 90, 95))).toBe(95)
        expect(credibleHeight(peer("p", 90, 100))).toBe(100)
        expect(credibleHeight(peer("p", 100, 0))).toBe(100)
    })

    it("counts an advertised height above our head only once the blocks up to it verify", () => {
        const claimant = peer("p", 100, 100_011)
        expect(credibleHeight(claimant)).toBe(100)
        creditVerifiedHeight(claimant, 101)
        expect(credibleHeight(claimant)).toBe(101)
        // The verified block is adopted: the advertised height counts up to it
        sharedState.lastBlockNumber = 101
        expect(credibleHeight(claimant)).toBe(101)
    })

    it("ignores a verified height after a failed serve, even when the advertised one is bumped", () => {
        const overclaimingPeer = peer("overclaiming", 100, 150)
        creditVerifiedHeight(overclaimingPeer, 120)
        discreditAdvertisedHeight(overclaimingPeer)
        expect(credibleHeight(overclaimingPeer)).toBe(100)
        overclaimingPeer.gossip.height = 10_000
        expect(credibleHeight(overclaimingPeer)).toBe(100)
    })

    it("still counts what was corroborated", () => {
        const overclaimingPeer = peer("overclaiming", 90, 150)
        creditVerifiedHeight(overclaimingPeer, 120)
        discreditAdvertisedHeight(overclaimingPeer)
        expect(credibleHeight(overclaimingPeer)).toBe(90)
        overclaimingPeer.sync.block = 99
        expect(credibleHeight(overclaimingPeer)).toBe(99)
    })

    it("counts the advertised height again when the peer serves or the window lapses, but not the dropped verified one", () => {
        const overclaimingPeer = peer("overclaiming", 90, 150)
        creditVerifiedHeight(overclaimingPeer, 120)
        discreditAdvertisedHeight(overclaimingPeer)
        expect(credibleHeight(overclaimingPeer)).toBe(90)
        expect(credibleHeight(overclaimingPeer, Date.now() + DISCREDIT_MS + 1)).toBe(100)

        creditVerifiedHeight(overclaimingPeer, 120)
        discreditAdvertisedHeight(overclaimingPeer)
        creditAdvertisedHeight(overclaimingPeer)
        expect(credibleHeight(overclaimingPeer)).toBe(100)
    })

    it("does not discredit a peer with nothing verified above our head", () => {
        const claimant = peer("honest", 90, 150)
        discreditAdvertisedHeight(claimant)
        expect(credibleHeight(claimant)).toBe(100)
    })
})

describe("heights backed by a verified block", () => {
    it("count with gossip off, where nothing else lifts a peer above our head", () => {
        const ahead = peer("honest", 100, 0)
        expect(credibleHeight(ahead)).toBe(100)
        creditVerifiedHeight(ahead, 117)
        expect(credibleHeight(ahead)).toBe(117)
        creditVerifiedHeight(ahead, 110)
        expect(credibleHeight(ahead)).toBe(117)
    })

    it("are dropped when the peer then fails to serve them", () => {
        const overclaimingPeer = peer("overclaiming", 100, 0)
        creditVerifiedHeight(overclaimingPeer, 500)
        discreditAdvertisedHeight(overclaimingPeer)
        expect(credibleHeight(overclaimingPeer)).toBe(100)
        expect(credibleHeight(overclaimingPeer, Date.now() + DISCREDIT_MS + 1)).toBe(100)
    })

    it("make a staked peer count as ahead", async () => {
        const ahead = peer("honest", 100, 0)
        onlinePeers = [ahead]
        expect(await getAheadValidatorPeers()).toEqual([])
        creditVerifiedHeight(ahead, 101)
        expect((await getAheadValidatorPeers()).map(p => p.identity)).toEqual(["honest"])
    })
})

describe("claimedHeight (the tail-child check in fast sync)", () => {
    it("is the height the peer advertises, past our head and past a catch-up's batch", () => {
        const claimant = peer("honest", 100, 250)
        expect(claimedHeight(claimant)).toBe(250)
        markCatchUp(claimant, 250)
        expect(credibleHeight(claimant)).toBe(200)
        expect(claimedHeight(claimant)).toBe(250)
    })

    it("counts the sync record and verified heights too", () => {
        expect(claimedHeight(peer("p", 90, 0))).toBe(90)
        const verified = peer("p", 90, 0)
        creditVerifiedHeight(verified, 101)
        expect(claimedHeight(verified)).toBe(101)
    })

    it("is the sync record alone while the peer is discredited", () => {
        const overclaimingPeer = peer("overclaiming", 90, 150)
        creditVerifiedHeight(overclaimingPeer, 120)
        discreditAdvertisedHeight(overclaimingPeer)
        expect(claimedHeight(overclaimingPeer)).toBe(90)
        expect(claimedHeight(overclaimingPeer, Date.now() + DISCREDIT_MS + 1)).toBe(150)
    })

    it("counts the claim of a live catch-up, with gossip off, until the mark lapses", () => {
        const claimant = peer("honest", 100, 0)
        const t0 = Date.now()
        expect(claimedHeight(claimant, t0)).toBe(100)
        markCatchUp(claimant, 250, t0)
        expect(claimedHeight(claimant, t0)).toBe(250)
        expect(claimedHeight(claimant, t0 + CATCH_UP_IDLE_MS - 1)).toBe(250)
        expect(claimedHeight(claimant, t0 + CATCH_UP_IDLE_MS)).toBe(100)
    })

    it("does not count a catch-up's claim while the peer is discredited", () => {
        const overclaimingPeer = peer("overclaiming", 90, 0)
        creditVerifiedHeight(overclaimingPeer, 120)
        discreditAdvertisedHeight(overclaimingPeer)
        markCatchUp(overclaimingPeer, 250)
        expect(claimedHeight(overclaimingPeer)).toBe(90)
    })

    it("does not move the network-ahead check", async () => {
        const claimant = peer("honest", 100, 100_011)
        onlinePeers = [claimant]
        expect(claimedHeight(claimant)).toBe(100_011)
        expect(await getAheadValidatorPeers()).toEqual([])
    })
})

describe("getAheadValidatorPeers", () => {
    it("does not count a staked peer as ahead on its advertised height alone", async () => {
        onlinePeers = [peer("overclaiming", 100, 100_011)]
        expect(await getAheadValidatorPeers()).toEqual([])
        expect(await isNetworkAhead("test")).toBe(false)
    })

    it("drops a discredited peer and keeps a peer that is really ahead", async () => {
        const overclaimingPeer = peer("overclaiming", 100, 10_000)
        const honest = peer("honest", 100, 101)
        creditVerifiedHeight(overclaimingPeer, 105)
        creditVerifiedHeight(honest, 101)
        onlinePeers = [overclaimingPeer, honest]
        expect((await getAheadValidatorPeers()).map(p => p.identity)).toEqual(["overclaiming", "honest"])

        discreditAdvertisedHeight(overclaimingPeer)
        expect((await getAheadValidatorPeers()).map(p => p.identity)).toEqual(["honest"])
    })

    it("ignores unstaked claims", async () => {
        const stranger = peer("stranger", 100, 500)
        creditVerifiedHeight(stranger, 500)
        onlinePeers = [stranger]
        expect(await getAheadValidatorPeers()).toEqual([])
    })
})

describe("a catch-up in progress", () => {
    afterEach(() => {
        setSystemTime()
    })

    it("counts the peer one sync batch above our head, never past its claim", () => {
        const ahead = peer("honest", 100, 100_000)
        markCatchUp(ahead, 1_000)
        expect(credibleHeight(ahead)).toBe(200)
        sharedState.lastBlockNumber = 150
        expect(credibleHeight(ahead)).toBe(250)
        sharedState.lastBlockNumber = 950
        expect(credibleHeight(ahead)).toBe(1_000)
        sharedState.lastBlockNumber = 1_000
        expect(credibleHeight(ahead)).toBe(1_000)
    })

    it("moves the fast-sync target of a validator at 36 behind a claim of 1,000,036 a full batch at a time", () => {
        sharedState.lastBlockNumber = 36
        const ahead = peer("honest", 36, 1_000_036)
        markCatchUp(ahead, 1_000_036)
        // Each batch fast sync asks for spans our head to this peer's height
        const batches: number[] = []
        for (let i = 0; i < 4; i++) {
            const target = credibleHeight(ahead)
            batches.push(target - sharedState.lastBlockNumber)
            sharedState.lastBlockNumber = target
        }
        expect(batches).toEqual([100, 100, 100, 100])
        // The last batch below the claim is the gap left
        sharedState.lastBlockNumber = 999_986
        expect(credibleHeight(ahead)).toBe(1_000_036)
    })

    it("keeps a staked peer ahead until the catch-up ends", async () => {
        const ahead = peer("honest", 100, 100)
        onlinePeers = [ahead]
        markCatchUp(ahead, 140)
        expect((await getAheadValidatorPeers()).map(p => p.identity)).toEqual(["honest"])
        endCatchUp(ahead)
        expect(await getAheadValidatorPeers()).toEqual([])
    })

    it("ends once no block of the peer verified for CATCH_UP_IDLE_MS", async () => {
        const ahead = peer("honest", 100, 0)
        onlinePeers = [ahead]
        const t0 = Date.now()
        markCatchUp(ahead, 140, t0)
        expect(credibleHeight(ahead, t0 + CATCH_UP_IDLE_MS - 1)).toBe(140)
        setSystemTime(new Date(t0 + CATCH_UP_IDLE_MS))
        expect(await getAheadValidatorPeers()).toEqual([])
        expect(credibleHeight(ahead, t0)).toBe(100)
    })

    it("is renewed by blocks fast sync applies from the peer, but not once ended", () => {
        const ahead = peer("honest", 100, 0)
        const t0 = Date.now()
        markCatchUp(ahead, 140, t0)
        setSystemTime(new Date(t0 + 20_000))
        creditAdvertisedHeight(ahead)
        expect(credibleHeight(ahead, t0 + 20_000 + CATCH_UP_IDLE_MS - 100)).toBe(140)
        expect(credibleHeight(ahead, t0 + 20_000 + CATCH_UP_IDLE_MS + 100)).toBe(100)

        markCatchUp(ahead, 140, t0)
        setSystemTime(new Date(t0 + CATCH_UP_IDLE_MS + 1_000))
        creditAdvertisedHeight(ahead)
        expect(credibleHeight(ahead, t0 + CATCH_UP_IDLE_MS + 1_000)).toBe(100)
    })

    it("is renewed by each block fast sync applies, so a batch longer than CATCH_UP_IDLE_MS keeps it live", () => {
        const ahead = peer("honest", 100, 0)
        const t0 = Date.now()
        markCatchUp(ahead, 140, t0)
        // Blocks applied 20 s apart, 60 s in all
        for (const at of [20_000, 40_000, 60_000]) {
            renewCatchUp(ahead, t0 + at)
            expect(credibleHeight(ahead, t0 + at + CATCH_UP_IDLE_MS - 1)).toBe(140)
        }
        expect(credibleHeight(ahead, t0 + 60_000 + CATCH_UP_IDLE_MS)).toBe(100)
    })

    it("is not revived by a block applied after it lapsed or ended", () => {
        const ahead = peer("honest", 100, 0)
        const t0 = Date.now()
        markCatchUp(ahead, 140, t0)
        renewCatchUp(ahead, t0 + CATCH_UP_IDLE_MS)
        expect(credibleHeight(ahead, t0 + CATCH_UP_IDLE_MS)).toBe(100)
        expect(claimedHeight(ahead, t0 + CATCH_UP_IDLE_MS)).toBe(100)

        markCatchUp(ahead, 140, t0)
        endCatchUp(ahead)
        renewCatchUp(ahead, t0 + 1)
        expect(credibleHeight(ahead, t0 + 1)).toBe(100)

        // No mark is created for a peer that had none
        const other = peer("overclaiming", 100, 0)
        renewCatchUp(other, t0)
        expect(credibleHeight(other, t0)).toBe(100)
    })

    it("does not clear a discredit when a block is applied", () => {
        const overclaimingPeer = peer("overclaiming", 90, 150)
        creditVerifiedHeight(overclaimingPeer, 120)
        markCatchUp(overclaimingPeer, 150)
        discreditAdvertisedHeight(overclaimingPeer)
        markCatchUp(overclaimingPeer, 150)
        renewCatchUp(overclaimingPeer)
        // Still discredited: only the corroborated sync record counts
        expect(credibleHeight(overclaimingPeer)).toBe(90)
        expect(claimedHeight(overclaimingPeer)).toBe(90)
    })

    it("ends when the peer fails to serve, and on a reset", () => {
        const ahead = peer("honest", 100, 0)
        markCatchUp(ahead, 140)
        discreditAdvertisedHeight(ahead)
        expect(credibleHeight(ahead)).toBe(100)
        markCatchUp(ahead, 140)
        clearDiscreditedHeights()
        expect(credibleHeight(ahead)).toBe(100)
    })
})
