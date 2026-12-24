/**
 * Peer identities are stored lower-case: the peer table holds one entry per
 * key, keyed by "0x" and lower-case hex, whatever letter case a hello, a
 * hello reply or a lookup spells the key in. A signed hello reply matches
 * the dialed key in any of those spellings, with or without "0x".
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import {
    createPublicKey,
    generateKeyPairSync,
    sign as ed25519Sign,
    verify as ed25519Verify,
    type KeyObject,
} from "node:crypto"
import { mockCore } from "src/utilities/testSupport/coreMocks"
import { mockHelloDeps } from "./testSupport/helloMocks"

const OUR_KEY = "0x" + "aa".repeat(32)
const ALICE = "0x" + "a1".repeat(32)
const ALICE_UPPER = "0x" + "A1".repeat(32)
const ALICE_MIXED = "0x" + "A1".repeat(16) + "a1".repeat(16)
const CAROL = "0x" + "c0".repeat(32)
const CAROL_MIXED = "0x" + "C0".repeat(16) + "c0".repeat(16)
const GENESIS = "d5".repeat(32)
const ALICE_URL = "http://alice.example:53550"
const ALICE_SECOND_URL = "http://alice.example:53551"
const ALICE_THIRD_URL = "http://alice.example:53552"
const CAROL_URL = "http://carol.example:53550"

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

// Signatures are accepted as given, except where a test turns on real
// ed25519 checks: then a signature verifies only for the key bytes passed.
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex")
let checkSignatures = false
mockHelloDeps({
    verify: async ({ message, signature, publicKey }) => {
        if (!checkSignatures) return true
        try {
            const key = createPublicKey({
                key: Buffer.concat([ED25519_SPKI_PREFIX, Buffer.from(publicKey)]),
                format: "der",
                type: "spki",
            })
            return ed25519Verify(null, message, key, signature)
        } catch {
            return false
        }
    },
})

const { default: PeerManager } = await import("src/libs/peer/PeerManager")
const { Peer } = await import("src/libs/peer")
const { manageHelloPeer } = await import("src/libs/network/manageHelloPeer")
const { peerIdentityKey } = await import("src/libs/network/peerHttpAuth")
const { helloResponseMessage } = await import("src/libs/peer/helloAuth")

/** An ed25519 key pair; `hex` is the public key as bare lower-case hex. */
function ed25519Key(): { hex: string; privateKey: KeyObject } {
    const { publicKey, privateKey } = generateKeyPairSync("ed25519")
    const der = publicKey.export({ format: "der", type: "spki" })
    return {
        hex: der.subarray(ED25519_SPKI_PREFIX.length).toString("hex"),
        privateKey,
    }
}

const hellos: { identity: string; url: string }[] = []

function seed(identity: string, url: string) {
    const peer = new Peer(url, identity)
    peer.sync = { status: true, block: 100, block_hash: "h100" }
    peer.status = { online: true, ready: true, timestamp: Date.now() }
    PeerManager.getInstance().addPeer(peer)
}

function helloFrom(identity: string, url: string): any {
    return {
        url,
        publicKey: identity,
        signature: { type: "ed25519", data: "cc".repeat(64) },
        syncData: { status: true, block: 100, block_hash: "h100" },
        genesisHash: GENESIS,
    }
}

function signedReply(identity: string, url: string) {
    return {
        result: 200,
        response: true,
        require_reply: false,
        extra: {
            msg: "Peer connected",
            identity,
            url,
            signature: { type: "ed25519", data: "cc".repeat(64) },
            genesisHash: GENESIS,
        },
    } as any
}

/** The hello a stranger gets back, answered from the URL it named. */
async function helloAndReply(identity: string, url: string) {
    const reply = await manageHelloPeer(helloFrom(identity, url), identity)
    await PeerManager.helloPeerCallback(
        signedReply(identity, url),
        new Peer(url, identity),
        "nonce",
    )
    return reply
}

function entriesFor(key: string) {
    const lower = key.toLowerCase()
    return PeerManager.getInstance()
        .getPeers()
        .filter(peer => peer.identity.toLowerCase() === lower)
}

beforeEach(() => {
    const manager = PeerManager.getInstance()
    for (const peer of manager.getPeers()) manager.removeOnlinePeer(peer.identity)
    for (const identity of Object.keys(manager.getOfflinePeers())) {
        manager.removeOfflinePeer(identity)
    }
    manager.resetAddressChanges()
    hellos.length = 0
    ;(PeerManager as any).sayHelloToPeer = async (peer: InstanceType<typeof Peer>) => {
        hellos.push({ identity: peer.identity, url: peer.connection.string })
        return "unreachable"
    }
    seed(OUR_KEY, sharedState.exposedUrl as string)
    seed(ALICE, ALICE_URL)
})

describe("the peer identity key", () => {
    it("is 0x and lower-case hex for any spelling of a hex key", () => {
        expect(peerIdentityKey(ALICE_UPPER)).toBe(ALICE)
        expect(peerIdentityKey(ALICE_MIXED)).toBe(ALICE)
        expect(peerIdentityKey(CAROL_MIXED)).toBe(CAROL)
        expect(peerIdentityKey("0X" + CAROL_MIXED.slice(2))).toBe(CAROL)
        expect(peerIdentityKey(ALICE.slice(2).toUpperCase())).toBe(ALICE)
        expect(peerIdentityKey(ALICE)).toBe(ALICE)
    })

    it("leaves anything that is not hex as written", () => {
        expect(peerIdentityKey("placeholder")).toBe("placeholder")
        expect(peerIdentityKey("")).toBe("")
    })
})

describe("a hello that spells its key in upper or mixed case", () => {
    it("is verified and stored under the lower-case key", async () => {
        const reply = await manageHelloPeer(
            helloFrom(CAROL_MIXED, CAROL_URL),
            CAROL_MIXED,
        )
        expect(reply.result).toBe(200)
        expect(hellos).toEqual([{ identity: CAROL, url: CAROL_URL }])

        await PeerManager.helloPeerCallback(
            signedReply(CAROL_MIXED, CAROL_URL),
            new Peer(CAROL_URL, CAROL_MIXED),
            "nonce",
        )
        const entries = entriesFor(CAROL)
        expect(entries.map(peer => peer.identity)).toEqual([CAROL])
        expect(PeerManager.getInstance().getPeer(CAROL)?.connection.string).toBe(
            CAROL_URL,
        )
    })

    it("updates the one entry of a known key, also from other addresses", async () => {
        expect((await helloAndReply(ALICE_UPPER, ALICE_SECOND_URL)).result).toBe(200)
        expect((await helloAndReply(ALICE_MIXED, ALICE_THIRD_URL)).result).toBe(200)

        const entries = entriesFor(ALICE)
        expect(entries.map(peer => peer.identity)).toEqual([ALICE])
        expect(entries[0].connection.string).toBe(ALICE_THIRD_URL)
    })

    it("from the key's own address is the known peer, not a stranger", async () => {
        const reply = await manageHelloPeer(
            helloFrom(ALICE_UPPER, ALICE_URL),
            ALICE_UPPER,
        )
        expect(reply.result).toBe(200)
        expect(hellos).toEqual([])
        expect(entriesFor(ALICE).map(peer => peer.identity)).toEqual([ALICE])
    })
})

describe("the peer table", () => {
    it("adds a peer under the lower-case key whatever case it is given in", () => {
        const manager = PeerManager.getInstance()
        const [added] = manager.addPeer(new Peer(ALICE_SECOND_URL, ALICE_UPPER), true, true)
        expect(added).toBe(true)
        expect(entriesFor(ALICE).map(peer => peer.identity)).toEqual([ALICE])
        expect(manager.getPeer(ALICE)?.connection.string).toBe(ALICE_SECOND_URL)
    })

    it("finds, moves offline and removes a peer by any spelling of its key", () => {
        const manager = PeerManager.getInstance()
        expect(manager.getPeer(ALICE_UPPER)?.identity).toBe(ALICE)

        PeerManager.markPeerOffline(new Peer(ALICE_URL, ALICE_MIXED))
        expect(manager.getPeer(ALICE)).toBeUndefined()
        expect(Object.keys(manager.getOfflinePeers())).toEqual([ALICE])
        for (const spelling of [ALICE, ALICE_UPPER, ALICE_MIXED, ALICE.slice(2)]) {
            expect(manager.getOfflinePeer(spelling)?.identity).toBe(ALICE)
        }

        manager.removeOfflinePeer(ALICE_UPPER)
        expect(Object.keys(manager.getOfflinePeers())).toEqual([])
        expect(manager.getOfflinePeer(ALICE)).toBeUndefined()
    })

    it("keeps our own entry online when our key is given in any case", () => {
        const manager = PeerManager.getInstance()
        const ourUrl = sharedState.exposedUrl as string
        for (const spelling of [
            OUR_KEY.toUpperCase(),
            "0x" + OUR_KEY.slice(2).toUpperCase(),
            "0x" + "AA".repeat(16) + "aa".repeat(16),
            OUR_KEY.slice(2),
        ]) {
            PeerManager.markPeerOffline(new Peer(ourUrl, spelling))
            expect(manager.getPeer(OUR_KEY)?.identity).toBe(OUR_KEY)
            expect(manager.getPeer(OUR_KEY)?.status.online).toBe(true)
            expect(Object.keys(manager.getOfflinePeers())).toEqual([])
        }
    })

    it("still moves a tracked peer offline when its key is given in upper case", () => {
        const manager = PeerManager.getInstance()
        PeerManager.markPeerOffline(new Peer(ALICE_URL, ALICE_UPPER))
        expect(manager.getPeer(ALICE)).toBeUndefined()
        expect(Object.keys(manager.getOfflinePeers())).toEqual([ALICE])
        expect(manager.getOfflinePeer(ALICE)?.status.online).toBe(false)
        expect(manager.getPeer(OUR_KEY)?.identity).toBe(OUR_KEY)
    })
})

describe("a standby copy of a key marked offline", () => {
    function standby<T extends { standby?: boolean }>(message: T): T {
        message.standby = true
        return message
    }

    beforeEach(() => {
        PeerManager.markPeerOffline(new Peer(ALICE_URL, ALICE))
    })

    it("does not move the key when its hello reply spells the key in mixed case", async () => {
        const manager = PeerManager.getInstance()
        const reply = signedReply(ALICE_MIXED, ALICE_SECOND_URL)
        standby(reply.extra)

        await PeerManager.helloPeerCallback(
            reply,
            new Peer(ALICE_SECOND_URL, ALICE_MIXED),
            "nonce",
        )
        expect(manager.getPeer(ALICE)).toBeUndefined()
        expect(manager.getOfflinePeer(ALICE)?.connection.string).toBe(ALICE_URL)
    })

    it("is not greeted back when its hello spells the key in upper case", async () => {
        const reply = await manageHelloPeer(
            standby(helloFrom(ALICE_UPPER, ALICE_SECOND_URL)),
            ALICE_UPPER,
        )
        expect(reply.result).toBe(200)
        expect(hellos).toEqual([])
        expect(
            PeerManager.getInstance().getOfflinePeer(ALICE)?.connection.string,
        ).toBe(ALICE_URL)
    })
})

describe("a signed hello reply", () => {
    const DAVE_URL = "http://dave.example:53550"
    const NONCE = "11".repeat(32)
    const dave = ed25519Key()
    const erin = ed25519Key()
    const DAVE = "0x" + dave.hex
    const DAVE_BARE = dave.hex
    const ERIN = "0x" + erin.hex

    // [case, key we dialed, key the reply names]
    const spellings: [string, string, string][] = [
        ["dialed without 0x, reply with 0x", DAVE_BARE, DAVE],
        ["dialed with 0x, reply without 0x", DAVE, DAVE_BARE],
        ["dialed and reply without 0x", DAVE_BARE, DAVE_BARE],
        ["reply in upper case", DAVE, "0x" + DAVE_BARE.toUpperCase()],
        ["dialed without 0x, reply bare upper case", DAVE_BARE, DAVE_BARE.toUpperCase()],
    ]

    function replyAs(identity: string, signer: KeyObject) {
        const reply = signedReply(identity, DAVE_URL)
        const signature = ed25519Sign(
            null,
            helloResponseMessage(NONCE, DAVE_URL),
            signer,
        )
        reply.extra.signature.data = "0x" + signature.toString("hex")
        return reply
    }

    function verifyDialed(dialed: string, reply: any) {
        return PeerManager.verifyHelloResponse(
            reply,
            new Peer(DAVE_URL, dialed),
            NONCE,
        )
    }

    beforeEach(() => {
        checkSignatures = true
    })

    afterEach(() => {
        checkSignatures = false
    })

    it.each(spellings)("verifies when %s", async (_case, dialed, answered) => {
        const reply = replyAs(answered, dave.privateKey)
        expect(await verifyDialed(dialed, reply)).toBe("verified")
    })

    it.each(spellings)(
        "is invalid when %s but another key signed it",
        async (_case, dialed, answered) => {
            const reply = replyAs(answered, erin.privateKey)
            expect(await verifyDialed(dialed, reply)).toBe("invalid")
        },
    )

    it("is invalid when it names another key, even signed by that key", async () => {
        for (const dialed of [DAVE, DAVE_BARE]) {
            for (const named of [ERIN, erin.hex, ERIN.toUpperCase()]) {
                const reply = replyAs(named, erin.privateKey)
                expect(await verifyDialed(dialed, reply)).toBe("invalid")
            }
        }
    })

    it("is invalid when it names something that is not a hex key", async () => {
        const reply = replyAs("placeholder", dave.privateKey)
        expect(await verifyDialed(DAVE, reply)).toBe("invalid")
        expect(await verifyDialed(DAVE_BARE, reply)).toBe("invalid")
    })

    it("is invalid, without throwing, when it names the dialed key with an upper-case 0X", async () => {
        for (const named of [
            "0X" + DAVE_BARE,
            "0X" + DAVE_BARE.toUpperCase(),
        ]) {
            const reply = replyAs(named, dave.privateKey)
            for (const dialed of [DAVE_BARE, DAVE]) {
                await expect(verifyDialed(dialed, reply)).resolves.toBe(
                    "invalid",
                )
            }
        }
    })

    it("is invalid, without throwing, when its signature is not hex", async () => {
        const reply = replyAs(DAVE, dave.privateKey)
        reply.extra.signature.data = "zz".repeat(64)
        for (const dialed of [DAVE, DAVE_BARE]) {
            await expect(verifyDialed(dialed, reply)).resolves.toBe("invalid")
        }
    })
})
