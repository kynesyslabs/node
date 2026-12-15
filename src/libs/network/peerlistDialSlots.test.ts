/**
 * Peerlist announcements are gated by per-sender cooldown and per-window caps,
 * and PeerManager.setPeers routes non-validator dials through the peer table
 * room check and the shared hello-back slots.
 */

import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from "bun:test"

const OUR_KEY = "0x" + "aa".repeat(32)
const VALIDATOR_A = "0x" + "b1".repeat(32)
const VALIDATOR_B = "0x" + "b2".repeat(32)
const VALIDATOR_C = "0x" + "b3".repeat(32)
const UNSEEN_VALIDATOR = "0x" + "d1".repeat(32)

const sharedState: Record<string, unknown> = {
    publicKeyHex: OUR_KEY,
    exposedUrl: "http://us.example:53550",
    lastBlockNumber: 100,
    lastBlockHash: "h100",
    syncStatus: true,
    getConsensusTime: () => 10,
}

mock.module("src/utilities/logger", () => ({
    __esModule: true,
    default: {
        debug: () => undefined,
        info: () => undefined,
        warn: () => undefined,
        warning: () => undefined,
        error: () => undefined,
        only: () => undefined,
        custom: () => undefined,
    },
}))
mock.module("src/utilities/sharedState", () => ({
    __esModule: true,
    default: sharedState,
    getSharedState: sharedState,
}))

const staked = new Set<string>([VALIDATOR_A, VALIDATOR_B, VALIDATOR_C])
mock.module("src/libs/consensus/stakedSet", () => ({
    getStakedSet: async () => staked,
    getStakedSetHeight: () => 0,
    isStaked: async (key: string) => staked.has(key.toLowerCase()),
    isSelfStaked: async () => false,
    onSelfStakeChange: () => () => undefined,
    invalidateStakedSet: () => undefined,
    __resetStakedSet: () => undefined,
}))

const validators: { address: string; connection_url: string | null }[] = []
mock.module("src/libs/blockchain/gcr/gcr", () => ({
    __esModule: true,
    default: { getGCRValidatorsAtBlockOrThrow: async () => validators },
}))

const { default: PeerManager } = await import("src/libs/peer/PeerManager")
const { Peer } = await import("src/libs/peer")
const {
    default: ServerHandlers,
    PEERLIST_MAX_PEERS_PER_WINDOW,
    PEERLIST_SENDER_COOLDOWN_MS,
    PEERLIST_WINDOW_MS,
    __resetPeerlistBudget,
} = await import("./endpointHandlers")
const slots = await import("src/libs/peer/helloBackSlots")
const { ONLINE_NON_VALIDATOR_MAX } = await import("src/libs/peer/peerTableLimits")

type PendingDial = {
    identity: string
    url: string
    finish: () => void
}

let inFlight: PendingDial[] = []
let started: PendingDial[] = []
let seq = 0
let clockMs = 1_700_000_000_000
let clockSpy: ReturnType<typeof spyOn> | undefined

const freshKey = () => "0x" + (++seq).toString(16).padStart(64, "0")
const settle = () => new Promise(resolve => setTimeout(resolve, 0))

function announcedEntries(count: number, hostPrefix: string) {
    return Array.from({ length: count }, (_, i) => ({
        identity: freshKey(),
        connection: { string: `http://${hostPrefix}-${i}.example:53550` },
    }))
}

function finishAllDials() {
    for (const d of inFlight) d.finish()
    inFlight = []
}

beforeEach(async () => {
    finishAllDials()
    await settle()
    started = []
    clockMs = 1_700_000_000_000
    clockSpy = spyOn(Date, "now").mockImplementation(() => clockMs)
    __resetPeerlistBudget()

    validators.length = 0
    validators.push(
        { address: VALIDATOR_A, connection_url: "http://va.example:53550" },
        { address: VALIDATOR_B, connection_url: "http://vb.example:53550" },
        { address: VALIDATOR_C, connection_url: "http://vc.example:53550" },
    )

    const manager = PeerManager.getInstance()
    for (const peer of manager.getPeers()) manager.removeOnlinePeer(peer.identity)
    for (const identity of Object.keys(manager.getOfflinePeers())) {
        manager.removeOfflinePeer(identity)
    }
    manager.resetAddressChanges()
    manager.setValidatorKeys(validators.map(v => v.address))

    ;(PeerManager as any).sayHelloToPeer = (peer: InstanceType<typeof Peer>) =>
        new Promise<string>(resolve => {
            const dial: PendingDial = {
                identity: peer.identity,
                url: peer.connection.string,
                finish: () => resolve("unreachable"),
            }
            inFlight.push(dial)
            started.push(dial)
        })
})

afterEach(async () => {
    finishAllDials()
    await settle()
    clockSpy?.mockRestore()
})

describe("peerlist dial slotting and cooldown", () => {
    it("caps concurrent non-validator dials across a burst of peerlist calls at the slot limit and releases slots when done", async () => {
        const resA = await ServerHandlers.handlePeerlist(announcedEntries(40, "a"), VALIDATOR_A)
        const resB = await ServerHandlers.handlePeerlist(announcedEntries(40, "b"), VALIDATOR_B)
        const resC = await ServerHandlers.handlePeerlist(announcedEntries(40, "c"), VALIDATOR_C)

        expect(resA.response).toBe(true)
        expect(resB.response).toBe(true)
        expect(resC.response).toBe(true)
        expect(started).toHaveLength(slots.MAX_PENDING_STRANGER_HELLOS)
        expect(slots.pendingStrangerHellos()).toBe(slots.MAX_PENDING_STRANGER_HELLOS)

        // Finishing one dial frees one slot for a later announcement.
        inFlight.shift()!.finish()
        await settle()
        expect(slots.pendingStrangerHellos()).toBe(slots.MAX_PENDING_STRANGER_HELLOS - 1)

        clockMs += PEERLIST_SENDER_COOLDOWN_MS
        const resAfter = await ServerHandlers.handlePeerlist(announcedEntries(5, "d"), VALIDATOR_A)
        expect(resAfter.response).toBe(true)
        expect(started).toHaveLength(slots.MAX_PENDING_STRANGER_HELLOS + 1)
        expect(slots.pendingStrangerHellos()).toBe(slots.MAX_PENDING_STRANGER_HELLOS)

        finishAllDials()
        await settle()
        expect(slots.pendingStrangerHellos()).toBe(0)
    })

    it("caps concurrent dials per hostname across ports in setPeers", async () => {
        const entries = Array.from({ length: 10 }, (_, i) =>
            new Peer(`http://same-host.example:${10_000 + i}`, freshKey()),
        )

        await PeerManager.getInstance().setPeers(entries)

        expect(started).toHaveLength(slots.MAX_PENDING_HELLOS_PER_HOST)
        expect(slots.pendingStrangerHellos()).toBe(slots.MAX_PENDING_HELLOS_PER_HOST)
    })

    it("skips non-validator dials when the peer table has no room while still dialing staked validators", async () => {
        const manager = PeerManager.getInstance()
        validators.push({
            address: UNSEEN_VALIDATOR,
            connection_url: "http://unseen-val.example:53550",
        })
        manager.setValidatorKeys(validators.map(v => v.address))

        for (let i = 0; i < ONLINE_NON_VALIDATOR_MAX; i++) {
            manager.addPeer(new Peer(`http://10.${(i >> 8) & 255}.${i & 255}.1:53550`, freshKey()))
        }

        await manager.setPeers([
            new Peer("http://stranger-extra.example:53550", freshKey()),
            new Peer("http://ignored.example:53550", UNSEEN_VALIDATOR),
        ])

        expect(started.map(d => [d.identity, d.url])).toEqual([
            [UNSEEN_VALIDATOR, "http://unseen-val.example:53550"],
        ])
        expect(slots.pendingStrangerHellos()).toBe(0)
    })

    it("still dials a staked validator in setPeers when all stranger slots are occupied", async () => {
        validators.push({
            address: UNSEEN_VALIDATOR,
            connection_url: "http://unseen-val.example:53550",
        })
        const manager = PeerManager.getInstance()
        manager.setValidatorKeys(validators.map(v => v.address))

        await manager.setPeers(
            Array.from({ length: slots.MAX_PENDING_STRANGER_HELLOS }, (_, i) =>
                new Peer(`http://slot-${i}.example:53550`, freshKey()),
            ),
        )
        expect(slots.pendingStrangerHellos()).toBe(slots.MAX_PENDING_STRANGER_HELLOS)

        await manager.setPeers([
            new Peer("http://other-stranger.example:53550", freshKey()),
            new Peer("http://ignored.example:53550", UNSEEN_VALIDATOR),
        ])

        expect(started).toHaveLength(slots.MAX_PENDING_STRANGER_HELLOS + 1)
        expect(started.at(-1)?.identity).toBe(UNSEEN_VALIDATOR)
        expect(slots.pendingStrangerHellos()).toBe(slots.MAX_PENDING_STRANGER_HELLOS)
    })

    it("refuses a second peerlist call from the same sender inside the cooldown and accepts after it elapses", async () => {
        const first = await ServerHandlers.handlePeerlist(announcedEntries(2, "cool1"), VALIDATOR_A)
        expect(first.response).toBe(true)
        expect(started).toHaveLength(2)

        const second = await ServerHandlers.handlePeerlist(announcedEntries(2, "cool2"), VALIDATOR_A)
        expect(second.response).toBe(false)
        expect(second.result).toBe(429)
        expect(second.extra.peerlistState).toBe("rejected")
        expect(started).toHaveLength(2)

        // Uppercase key shares the same sender cooldown.
        const variant = await ServerHandlers.handlePeerlist(
            announcedEntries(2, "cool3"),
            VALIDATOR_A.toUpperCase(),
        )
        expect(variant.response).toBe(false)
        expect(variant.result).toBe(429)
        expect(started).toHaveLength(2)

        // Another eligible sender is not blocked by VALIDATOR_A's cooldown.
        const other = await ServerHandlers.handlePeerlist(announcedEntries(2, "other"), VALIDATOR_B)
        expect(other.response).toBe(true)
        expect(started).toHaveLength(4)

        // Once the cooldown expires, VALIDATOR_A is accepted again.
        clockMs += PEERLIST_SENDER_COOLDOWN_MS
        const third = await ServerHandlers.handlePeerlist(announcedEntries(2, "cool4"), VALIDATOR_A)
        expect(third.response).toBe(true)
        expect(started).toHaveLength(6)
    })

    it("caps announced peers per sender per window and resets after the window", async () => {
        // Leave 4 entries of room in the sender's window after the first call.
        const firstBatch = PEERLIST_MAX_PEERS_PER_WINDOW - 4
        const first = await ServerHandlers.handlePeerlist(
            announcedEntries(firstBatch, "win1"),
            VALIDATOR_A,
        )
        expect(first.response).toBe(true)
        finishAllDials()
        await settle()
        const dialedAfterFirst = started.length

        // Past cooldown, inside the same window: only the remaining 4 entries are accepted.
        clockMs += PEERLIST_SENDER_COOLDOWN_MS
        const partial = await ServerHandlers.handlePeerlist(announcedEntries(10, "win2"), VALIDATOR_A)
        expect(partial.response).toBe(true)
        expect(started).toHaveLength(dialedAfterFirst + 4)
        finishAllDials()
        await settle()

        // Past cooldown again, window budget exhausted: refused.
        clockMs += PEERLIST_SENDER_COOLDOWN_MS
        const blocked = await ServerHandlers.handlePeerlist(announcedEntries(5, "win3"), VALIDATOR_A)
        expect(blocked.response).toBe(false)
        expect(blocked.result).toBe(429)
        expect(started).toHaveLength(dialedAfterFirst + 4)

        // Once the window elapses, announcements are accepted again.
        clockMs += PEERLIST_WINDOW_MS
        const reset = await ServerHandlers.handlePeerlist(announcedEntries(3, "win4"), VALIDATOR_A)
        expect(reset.response).toBe(true)
        expect(started).toHaveLength(dialedAfterFirst + 7)
    })

    it("accepts a normal peer list and starts verification hellos for its unknown entries", async () => {
        const entries = announcedEntries(4, "normal")
        const result = await ServerHandlers.handlePeerlist(entries, VALIDATOR_A)

        expect(result).toEqual({
            extra: { peerlistState: "merged" },
            requireReply: false,
            response: true,
        })
        expect(started.map(d => [d.identity, d.url])).toEqual(
            entries.map(e => [e.identity, e.connection.string]),
        )
    })
})
