// The sidecar's peer scoring merged with gossipsub's own defaults, and a
// peer's score record across a reconnect, on the sidecar's gossipsub. Needs
// the sidecar's dependencies (`bun install` in sidecar/); run with `npm test`
// there. The rest of the scoring arithmetic is in src/verdicts.test.js, which
// needs only the root install.
import "../src/polyfill.js"
import assert from "node:assert/strict"
import { after, before, describe, it } from "node:test"
import { createLibp2p } from "libp2p"
import { tcp } from "@libp2p/tcp"
import { noise } from "@chainsafe/libp2p-noise"
import { yamux } from "@chainsafe/libp2p-yamux"
import { identify } from "@libp2p/identify"
import { gossipsub } from "@chainsafe/libp2p-gossipsub"
import { createPeerScoreParams, PeerScore } from "@chainsafe/libp2p-gossipsub/score"
import { keepScoreOnReconnect, peerScoring } from "../src/verdicts.js"

const BLOCKS = "demos/blocks/1"
const TOPICS = ["demos/heights/1", BLOCKS, "demos/txs/1"]

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

async function until(cond, what, timeoutMs = 10_000) {
    const deadline = Date.now() + timeoutMs
    while (!cond()) {
        if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
        await sleep(25)
    }
}

// Gossipsub's own score record keeper with the sidecar's scoring, wrapped as
// the sidecar wraps it. The test decays the counts (refreshScores) itself.
function scorer(overrides = {}) {
    const { scoreParams } = peerScoring(TOPICS)
    const params = createPeerScoreParams({ ...scoreParams, ...overrides })
    const score = new PeerScore(params, null, { forComponent: () => () => {} }, {
        scoreCacheValidityMs: 0,
    })
    assert.equal(keepScoreOnReconnect(score), true)
    return score
}

const rejectNine = (score, id) => {
    for (let i = 0; i < 9; i++) score.rejectInvalidMessage(id, BLOCKS)
}

describe("sidecar peer scoring in gossipsub", () => {
    it("keeps gossipsub's own protocol penalty at the library default", () => {
        const { scoreParams } = peerScoring(["heights", "blocks", "txs"])
        assert.equal(scoreParams.behaviourPenaltyWeight, undefined)
        const merged = createPeerScoreParams(scoreParams)
        assert.equal(merged.behaviourPenaltyWeight, -10)
        assert.equal(merged.behaviourPenaltyThreshold, 0)
        assert.equal(merged.behaviourPenaltyDecay, 0.2)
    })
})

describe("a peer's score record across a reconnect", () => {
    it("holds a retained record unchanged while the peer is away, and decays it after the reconnect as for a peer that stayed", () => {
        const score = scorer()
        for (const id of ["away", "stayed"]) {
            score.addPeer(id)
            rejectNine(score, id)
            assert.equal(score.score(id), -81)
        }
        score.removePeer("away")
        assert.equal(score.peerStats.get("away").connected, false)
        for (let i = 0; i < 10; i++) score.refreshScores()
        // gossipsub does not decay a disconnected record (refreshScores)
        assert.equal(score.score("away"), -81)
        const stayedAfterTen = score.score("stayed")
        assert.ok(Math.abs(stayedAfterTen + (9 * 0.997 ** 10) ** 2) < 1e-9, `${stayedAfterTen}`)
        score.addPeer("away")
        assert.equal(score.peerStats.get("away").connected, true)
        assert.equal(score.peerStats.get("away").expire, 0)
        assert.equal(score.score("away"), -81)
        for (let i = 0; i < 10; i++) score.refreshScores()
        assert.equal(score.score("away"), stayedAfterTen)
    })

    it("starts a peer at 0 once gossipsub has let its record expire", async () => {
        const score = scorer({ retainScore: 1 })
        score.addPeer("away")
        rejectNine(score, "away")
        score.removePeer("away")
        await sleep(5)
        score.refreshScores()
        assert.equal(score.peerStats.has("away"), false)
        score.addPeer("away")
        assert.equal(score.score("away"), 0)
    })

    it("starts a new peer ID at 0, and leaves a retained record of another as it is", () => {
        const score = scorer()
        score.addPeer("old")
        rejectNine(score, "old")
        score.removePeer("old")
        score.addPeer("new")
        assert.equal(score.score("new"), 0)
        assert.deepEqual(score.peerStats.get("new").topics, {})
        assert.equal(score.peerStats.get("new").connected, true)
        assert.equal(score.peerStats.get("old").connected, false)
        assert.equal(score.score("old"), -81)
    })

    it("starts afresh a peer gossipsub deleted for a positive score, and brings a peer at 0 back at 0", () => {
        // The sidecar's scoring has no positive term; an application score gives one here.
        const score = scorer({ appSpecificScore: id => (id === "good" ? 1 : 0) })
        score.addPeer("good")
        score.rejectInvalidMessage("good", BLOCKS)
        assert.equal(score.score("good"), 9)
        score.removePeer("good")
        assert.equal(score.peerStats.has("good"), false, "gossipsub kept a positive record")
        score.addPeer("good")
        assert.deepEqual(score.peerStats.get("good").topics, {})
        assert.equal(score.score("good"), 10)
        // gossipsub keeps a record at 0 (removePeer deletes only above 0)
        score.addPeer("zero")
        score.removePeer("zero")
        assert.equal(score.peerStats.get("zero").connected, false)
        score.addPeer("zero")
        assert.equal(score.score("zero"), 0)
    })

    it("refuses a peer score without addPeer or a peerStats Map, and leaves it as it was", () => {
        const addPeer = () => {}
        const stubs = [undefined, {}, { addPeer }, { addPeer, peerStats: {} }, { peerStats: new Map() }]
        for (const stub of stubs) {
            const before = stub?.addPeer
            assert.equal(keepScoreOnReconnect(stub), false)
            assert.equal(stub?.addPeer, before)
        }
    })
})

// Two gossipsub hosts in this process: R scores as the sidecar does and
// rejects every message; S publishes. R's counts decay only on the hour, so
// the scores here do not move with the clock.
async function host() {
    const { scoreParams, scoreThresholds } = peerScoring(TOPICS)
    return createLibp2p({
        addresses: { listen: ["/ip4/127.0.0.1/tcp/0"] },
        transports: [tcp()],
        connectionEncrypters: [noise()],
        streamMuxers: [yamux()],
        services: {
            identify: identify(),
            pubsub: gossipsub({
                asyncValidation: true,
                allowPublishToZeroTopicPeers: true,
                scoreParams: { ...scoreParams, decayInterval: 3_600_000 },
                scoreThresholds,
            }),
        },
    })
}

describe("a graylisted peer that reconnects, on the sidecar's gossipsub", { timeout: 60_000 }, () => {
    let r, s
    const got = []

    before(async () => {
        ;[r, s] = await Promise.all([host(), host()])
        assert.equal(keepScoreOnReconnect(r.services.pubsub.score), true)
        r.services.pubsub.subscribe(BLOCKS)
        r.services.pubsub.addEventListener("gossipsub:message", evt => {
            const { msg, msgId, propagationSource } = evt.detail
            got.push(new TextDecoder().decode(msg.data))
            r.services.pubsub.reportMessageValidationResult(msgId, propagationSource.toString(), "reject")
        })
    })

    after(async () => {
        await Promise.all([r?.stop(), s?.stop()])
    })

    it("keeps it below -80 when it comes back with the same peer ID, and drops what it sends", async () => {
        const pubsub = r.services.pubsub
        const id = s.peerId.toString()
        const sees = () => s.services.pubsub.getSubscribers(BLOCKS).some(p => p.equals(r.peerId))
        const publish = text => s.services.pubsub.publish(BLOCKS, new TextEncoder().encode(text))

        await s.dial(r.getMultiaddrs()[0])
        await until(sees, "S to see R's subscription")
        for (let i = 0; i < 9; i++) await publish(`rejected ${i}`)
        await until(() => got.length === 9, "R to reject nine messages")
        await until(() => pubsub.score.score(id) < -80, "S's score at R to pass -80")
        const graylisted = pubsub.score.score(id)
        assert.equal(graylisted, -81)

        await s.hangUp(r.peerId)
        await until(() => !pubsub.peers.has(id), "R to let S go")
        assert.equal(pubsub.score.peerStats.get(id).connected, false)
        await s.dial(r.getMultiaddrs()[0])
        await until(() => pubsub.peers.has(id), "R to take S back")
        await sleep(1_100) // past R's one-second score cache
        assert.equal(pubsub.score.score(id), graylisted, "S's score at R reset on the reconnect")

        await until(sees, "S to see R's subscription again")
        await publish("after the reconnect")
        await sleep(1_000)
        assert.equal(got.length, 9, "R took a message from a graylisted peer that reconnected")
    })
})
