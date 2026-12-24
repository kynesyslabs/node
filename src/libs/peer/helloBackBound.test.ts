/**
 * A signed hello from a key this node does not hold makes it hello back to
 * the URL the hello names. The keys are free, so the hello-backs to strangers
 * in flight are bounded, in all, per host and while peer name lookups are
 * pending, and none starts when the table has no room for the key. A staked
 * validator is always helloed back.
 */

import { beforeEach, describe, expect, it } from "bun:test"
import { mockCore } from "src/utilities/testSupport/coreMocks"
import { mockHelloDeps } from "./testSupport/helloMocks"

const OUR_KEY = "0x" + "aa".repeat(32)
const GENESIS = "d5".repeat(32)

const sharedState: Record<string, unknown> = {
    publicKeyHex: OUR_KEY,
    signingAlgorithm: "ed25519",
    exposedUrl: "http://us.example:53550",
    lastBlockNumber: 100,
    lastBlockHash: "h100",
    syncStatus: true,
    genesisBlockHash: GENESIS,
    getConsensusTime: () => 10,
    markPeerOmniCapable: () => {},
    forgetPeerOmni: () => {},
}

mockCore(sharedState)
mockHelloDeps()

const { default: PeerManager } = await import("src/libs/peer/PeerManager")
const { Peer } = await import("src/libs/peer")
const { manageHelloPeer } = await import("src/libs/network/manageHelloPeer")
const slots = await import("./helloBackSlots")
const { countedLookupAll, pendingPeerLookups } = await import("./peerLookup")
const { ONLINE_UNKNOWN_SET_MAX, PEER_TABLE_FULL } = await import("./peerTableLimits")

let started: { identity: string; url: string; waitForDiscovery?: boolean; answer: () => void }[] = []
let keys = 0
const freshKey = () => "0x" + (++keys).toString(16).padStart(64, "0")

function helloFrom(identity: string, url: string): any {
    return {
        url,
        publicKey: identity,
        signature: { type: "ed25519", data: "cc".repeat(64) },
        syncData: { status: true, block: 100, block_hash: "h100" },
        genesisHash: GENESIS,
    }
}

const hello = (url: string, identity = freshKey()) => manageHelloPeer(helloFrom(identity, url), identity)
/** Lets the hello-backs' release run after they are answered. */
const settle = () => new Promise(resolve => setTimeout(resolve, 0))

beforeEach(() => {
    for (const s of started) s.answer()
    started = []
    const manager = PeerManager.getInstance() as any
    for (const peer of manager.getPeers()) manager.removeOnlinePeer(peer.identity)
    manager.resetAddressChanges()
    manager.validatorKeys = null
    const us = new Peer(sharedState.exposedUrl as string, OUR_KEY)
    us.sync = { status: true, block: 100, block_hash: "h100" }
    manager.addPeer(us)
    // A hello-back stays in flight until the test answers it
    ;(PeerManager as any).sayHelloToPeer = (peer: InstanceType<typeof Peer>, waitForDiscovery?: boolean) =>
        new Promise(resolve => {
            started.push({ identity: peer.identity, url: peer.connection.string, waitForDiscovery, answer: () => resolve("unreachable") })
        })
})

describe("hello-backs to strangers", () => {
    it("go to one host at most a few at a time, however many keys name it", async () => {
        await settle()
        const replies = []
        for (let i = 0; i < 20; i++) replies.push(await hello("http://tarpit.example:53550"))

        expect(started).toHaveLength(slots.MAX_PENDING_HELLOS_PER_HOST)
        expect(replies.filter(r => r.result === 200)).toHaveLength(slots.MAX_PENDING_HELLOS_PER_HOST)
        expect((replies[19].extra as any).msg).toContain("Too many peers being verified")
    })

    it("are bounded in all, and a slot frees once its hello-back is answered", async () => {
        await settle()
        for (let i = 0; i < slots.MAX_PENDING_STRANGER_HELLOS + 10; i++) {
            await hello(`http://203.0.113.${i + 1}:53550`)
        }
        expect(started).toHaveLength(slots.MAX_PENDING_STRANGER_HELLOS)
        expect(slots.pendingStrangerHellos()).toBe(slots.MAX_PENDING_STRANGER_HELLOS)

        started[0].answer()
        await settle()
        const reply = await hello("http://198.51.100.1:53550")

        expect(reply.result).toBe(200)
        expect(started).toHaveLength(slots.MAX_PENDING_STRANGER_HELLOS + 1)
    })

    it("hold their slot until the peers the reply names have been greeted", async () => {
        await settle()
        expect((await hello("http://203.0.113.200:53550")).result).toBe(200)

        expect(started).toHaveLength(1)
        expect(started[0].waitForDiscovery).toBe(true)
    })

    it("still reach a staked validator when every slot is taken", async () => {
        await settle()
        const validator = freshKey()
        ;(PeerManager.getInstance() as any).setValidatorKeys([validator])
        for (let i = 0; i < slots.MAX_PENDING_STRANGER_HELLOS; i++) await hello(`http://203.0.113.${i + 1}:53550`)

        const reply = await hello("http://tarpit.example:53550", validator)

        expect(reply.result).toBe(200)
        expect(started.map(s => s.identity)).toContain(validator)
    })

    it("do not start when the table has no room for the key", async () => {
        await settle()
        const manager = PeerManager.getInstance()
        for (let i = 0; i < ONLINE_UNKNOWN_SET_MAX; i++) {
            manager.addPeer(new Peer(`http://10.${(i >> 8) & 255}.${i & 255}.1:53550`, freshKey()))
        }

        const reply = await hello("http://198.51.100.7:53550")

        expect(reply.result).toBe(400)
        expect((reply.extra as any).msg).toContain(PEER_TABLE_FULL)
        expect(started).toHaveLength(0)
    })

    it("to a host name wait while peer name lookups are pending; to an address they do not", async () => {
        await settle()
        const silent = countedLookupAll(() => undefined, 5)
        const before = pendingPeerLookups()
        const timedOut: (Error | null)[] = []
        for (let i = 0; i < slots.MAX_PENDING_PEER_LOOKUPS; i++) silent("slow.example", err => timedOut.push(err))
        await new Promise(resolve => setTimeout(resolve, 20))

        const named = await hello("http://named.example:53550")
        const address = await hello("http://198.51.100.9:53550")

        // The waits ended at the deadline, the lookups themselves are still pending
        expect(timedOut).toHaveLength(slots.MAX_PENDING_PEER_LOOKUPS)
        expect(timedOut.every(err => err?.message.includes("took over 5 ms"))).toBe(true)
        expect(pendingPeerLookups()).toBe(before + slots.MAX_PENDING_PEER_LOOKUPS)
        expect(named.result).toBe(400)
        expect(address.result).toBe(200)
        expect(started.map(s => s.url)).toEqual(["http://198.51.100.9:53550"])
    })
})

describe("a counted peer lookup", () => {
    it("answers once, with the system's answer when it comes in time", async () => {
        const answers: unknown[] = []
        const lookup = countedLookupAll((_host, cb) => cb(null, [{ address: "198.51.100.1", family: 4 }]), 50)

        lookup("fast.example", (err, all) => answers.push(err ?? all))
        await new Promise(resolve => setTimeout(resolve, 80))

        expect(answers).toEqual([[{ address: "198.51.100.1", family: 4 }]])
    })
})
