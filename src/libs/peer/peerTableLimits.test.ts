/**
 * Any key with a reachable URL can join the peer tables through a hello.
 * Unbounded, one host grew them until every lookup stalled the main thread.
 * Staked validators are never refused or evicted; other keys share bounded
 * room, and an offline entry of theirs expires.
 */

import { beforeEach, describe, expect, it, jest, mock } from "bun:test"

mock.module("src/utilities/logger", () => ({
    __esModule: true,
    default: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), warning: jest.fn(), error: jest.fn(), only: jest.fn(), custom: jest.fn() },
}))

const sharedState: Record<string, any> = {
    publicKeyHex: "0x" + "00".repeat(32),
    getConsensusTime: () => 1,
}
mock.module("src/utilities/sharedState", () => ({ getSharedState: sharedState }))

let validatorRows: { address: string }[] = []
mock.module("src/libs/blockchain/gcr/gcr", () => ({
    __esModule: true,
    default: { getGCRValidatorsAtBlockOrThrow: async () => validatorRows },
}))

const { default: PeerManager } = await import("./PeerManager")
const { default: Peer } = await import("./Peer")
const limits = await import("./peerTableLimits")
const { ONLINE_NON_VALIDATOR_MAX, ONLINE_UNKNOWN_SET_MAX, OFFLINE_PEERS_MAX, OFFLINE_PEER_TTL_MS, PEER_TABLE_FULL } = limits

const peerman = PeerManager.getInstance() as any
const key = (n: number) => "0x" + n.toString(16).padStart(64, "0")
const peerAt = (n: number) => new Peer(`http://10.${(n >> 16) & 255}.${(n >> 8) & 255}.${n & 255}:53550`, key(n))
const VALIDATOR = 900_000

beforeEach(() => {
    for (const k of Object.keys(peerman.peerList)) delete peerman.peerList[k]
    for (const k of Object.keys(peerman.offlinePeers)) peerman.removeOfflinePeer(k)
    peerman.validatorKeys = null
})

describe("the online table", () => {
    it("admits keys past the outsider room until the validator set is known, but not without bound", () => {
        for (let i = 1; i <= ONLINE_UNKNOWN_SET_MAX; i++) expect(peerman.addPeer(peerAt(i))[0]).toBe(true)
        expect(peerman.addPeer(peerAt(ONLINE_UNKNOWN_SET_MAX + 1))).toEqual([false, PEER_TABLE_FULL])
        // This node's own key is never refused
        expect(peerman.addPeer(new Peer("http://10.255.255.254:53550", sharedState.publicKeyHex))[0]).toBe(true)
    })

    it("trims the outsiders past their room, newest first, once the set is known, and keeps every validator", () => {
        for (let i = 1; i <= ONLINE_UNKNOWN_SET_MAX - 2; i++) peerman.addPeer(peerAt(i))
        peerman.addPeer(peerAt(VALIDATOR))
        peerman.addPeer(peerAt(VALIDATOR + 1))
        peerman.setValidatorKeys([key(VALIDATOR), key(VALIDATOR + 1)])
        const online = Object.keys(peerman.peerList)
        expect(online).toHaveLength(ONLINE_NON_VALIDATOR_MAX + 2)
        expect(online).toContain(key(VALIDATOR))
        expect(online).toContain(key(VALIDATOR + 1))
        expect(online).toContain(key(1))
        expect(online).toContain(key(ONLINE_NON_VALIDATOR_MAX))
        expect(online).not.toContain(key(ONLINE_NON_VALIDATOR_MAX + 1))
        expect(peerman.addPeer(peerAt(ONLINE_UNKNOWN_SET_MAX + 5))).toEqual([false, PEER_TABLE_FULL])
    })

    it("refuses another outsider once full, and still admits a staked validator", () => {
        peerman.setValidatorKeys([key(VALIDATOR)])
        for (let i = 1; i <= ONLINE_NON_VALIDATOR_MAX; i++) expect(peerman.addPeer(peerAt(i))[0]).toBe(true)
        expect(peerman.addPeer(peerAt(ONLINE_NON_VALIDATOR_MAX + 1))).toEqual([false, PEER_TABLE_FULL])
        expect(peerman.addPeer(peerAt(VALIDATOR))[0]).toBe(true)
        // An entry already online is updated, not refused.
        expect(peerman.addPeer(peerAt(1))[0]).toBe(true)
    })
})

describe("reading the validator set", () => {
    it("keeps the set unknown on an empty read, as of a chain not loaded yet", async () => {
        validatorRows = []
        await peerman.refreshValidatorKeys(0)
        expect(peerman.validatorKeys).toBeNull()
        validatorRows = [{ address: key(VALIDATOR) }]
        await peerman.refreshValidatorKeys(5)
        expect(peerman.isKnownValidator(key(VALIDATOR))).toBe(true)
        // A later empty read keeps the set it had
        validatorRows = []
        await peerman.refreshValidatorKeys(6)
        expect(peerman.isKnownValidator(key(VALIDATOR))).toBe(true)
    })

    it("keeps the set and every online validator when any path hands it an empty set", () => {
        peerman.setValidatorKeys([key(VALIDATOR)])
        peerman.addPeer(peerAt(VALIDATOR))
        for (let i = 1; i <= ONLINE_NON_VALIDATOR_MAX; i++) peerman.addPeer(peerAt(i))
        peerman.setValidatorKeys([])
        expect(peerman.isKnownValidator(key(VALIDATOR))).toBe(true)
        expect(Object.keys(peerman.peerList)).toContain(key(VALIDATOR))
    })
})

describe("the offline table", () => {
    it("drops the oldest outsider past its bound and never a staked validator", () => {
        peerman.setValidatorKeys([key(VALIDATOR)])
        peerman.addOfflinePeer(peerAt(VALIDATOR))
        for (let i = 1; i <= OFFLINE_PEERS_MAX + 10; i++) peerman.addOfflinePeer(peerAt(i))
        const held = Object.keys(peerman.getOfflinePeers())
        expect(held).toHaveLength(OFFLINE_PEERS_MAX)
        expect(held).toContain(key(VALIDATOR))
        expect(held).not.toContain(key(1))
        expect(held).toContain(key(OFFLINE_PEERS_MAX + 10))
    })

    it("expires outsiders offline too long and keeps staked validators", () => {
        peerman.setValidatorKeys([key(VALIDATOR)])
        peerman.addOfflinePeer(peerAt(VALIDATOR))
        peerman.addOfflinePeer(peerAt(1))
        const later = Date.now() + OFFLINE_PEER_TTL_MS + 1
        expect(peerman.expireOfflinePeers(later)).toBe(1)
        expect(Object.keys(peerman.getOfflinePeers())).toEqual([key(VALIDATOR)])
    })
})

describe("forEachBounded", () => {
    it("keeps at most the limit in flight and finishes every item, failures included", async () => {
        let inFlight = 0
        let peak = 0
        const done: number[] = []
        await limits.forEachBounded([...Array(20).keys()], 3, async n => {
            inFlight++
            peak = Math.max(peak, inFlight)
            await new Promise(r => setTimeout(r, 1))
            inFlight--
            done.push(n)
            if (n === 4) throw new Error("one hello failed")
        })
        expect(peak).toBe(3)
        expect(done.sort((a, b) => a - b)).toEqual([...Array(20).keys()])
    })
})
