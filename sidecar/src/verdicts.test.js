import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { peerScoring, Verdicts } from "./verdicts.js"

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function setUp(caps = { blocks: 2, txs: 1 }, timeoutMs = 1_000) {
    const reports = []
    const verdicts = new Verdicts((...r) => reports.push(r), caps, timeoutMs)
    verdicts.connected = true
    return { verdicts, reports }
}

describe("sidecar verdicts", () => {
    it("reports the node's verdict on a held message once, as given", () => {
        const { verdicts, reports } = setUp()
        for (const result of ["accept", "reject", "ignore"]) {
            assert.equal(verdicts.hold("blocks", `m-${result}`, "peer"), true)
            verdicts.settle(`m-${result}`, result)
            verdicts.settle(`m-${result}`, "accept")
        }
        assert.deepEqual(reports, [
            ["m-accept", "peer", "accept"],
            ["m-reject", "peer", "reject"],
            ["m-ignore", "peer", "ignore"],
        ])
        verdicts.settle("never-held", "accept")
        assert.equal(reports.length, 3)
    })

    it("charges the relaying peer for a stale message, and only for an ignored one", () => {
        const { verdicts, reports } = setUp({ txs: 8 })
        const stale = []
        verdicts.onStale = (...s) => stale.push(s)
        verdicts.hold("txs", "old", "peer", 300)
        verdicts.settle("old", "ignore", true)
        verdicts.hold("txs", "bad", "peer", 200)
        verdicts.settle("bad", "reject", true)
        verdicts.hold("txs", "fresh", "peer", 100)
        verdicts.settle("fresh", "ignore")
        assert.deepEqual(stale, [["txs", "peer", 300]])
        assert.deepEqual(reports.map((r) => r[2]), ["ignore", "reject", "ignore"])
    })

    it("answers ignore for anything but accept or reject", () => {
        const { verdicts, reports } = setUp()
        verdicts.hold("blocks", "m", "peer")
        verdicts.settle("m", "Accept")
        assert.deepEqual(reports, [["m", "peer", "ignore"]])
    })

    it("does not forward a message whose verdict does not come in time", async () => {
        const { verdicts, reports } = setUp(undefined, 20)
        assert.equal(verdicts.hold("blocks", "m", "peer"), true)
        await sleep(60)
        assert.deepEqual(reports, [["m", "peer", "ignore"]])
        verdicts.settle("m", "reject")
        assert.equal(reports.length, 1, "a verdict after the timeout is dropped")
        assert.deepEqual(Object.fromEntries(verdicts.held), { blocks: 0 })
    })

    it("does not forward a message while no node is connected, and holds nothing", () => {
        const { verdicts, reports } = setUp()
        verdicts.connected = false
        assert.equal(verdicts.hold("blocks", "m", "peer"), false)
        assert.deepEqual(reports, [["m", "peer", "ignore"]])
        verdicts.settle("m", "reject")
        assert.equal(reports.length, 1)
        assert.equal(verdicts.held.size, 0)
    })

    it("holds an eighth of a topic's cap from one source, ignores its next at once, and frees a slot on a verdict", () => {
        const { verdicts, reports } = setUp({ blocks: 64 })
        for (let i = 0; i < 8; i++) assert.equal(verdicts.hold("blocks", `p${i}`, "p"), true)
        assert.equal(verdicts.hold("blocks", "p8", "p"), false)
        assert.deepEqual(reports, [["p8", "p", "ignore"]])
        assert.equal(verdicts.hold("blocks", "q0", "q"), true, "another source's message is held")
        verdicts.settle("p0", "accept")
        assert.equal(verdicts.hold("blocks", "p9", "p"), true, "the source holds one more")
        for (const id of ["p1", "p2", "p3", "p4", "p5", "p6", "p7", "p9"]) verdicts.settle(id, "accept")
        assert.deepEqual(
            Object.fromEntries(verdicts.held),
            { blocks: 1, "blocks q": 1 },
            "no count is left for a source with nothing held",
        )
    })

    it("does not forward, nor hold, a message from a source under its share while the topic is at its cap", () => {
        const { verdicts, reports } = setUp({ blocks: 64 })
        for (let s = 0; s < 8; s++) {
            for (let i = 0; i < 8; i++) assert.equal(verdicts.hold("blocks", `s${s}-${i}`, `s${s}`), true)
        }
        assert.equal(verdicts.hold("blocks", "n0", "ninth"), false)
        assert.equal(verdicts.hold("blocks", "s0-8", "s0"), false)
        assert.deepEqual(reports, [["n0", "ninth", "ignore"], ["s0-8", "s0", "ignore"]])
        assert.equal(verdicts.held.has("blocks ninth"), false)
        verdicts.settle("n0", "reject")
        assert.equal(reports.length, 2, "a message not held takes no verdict")
        verdicts.settle("s1-0", "accept")
        assert.equal(verdicts.hold("blocks", "n1", "ninth"), true, "held again once the topic is under its cap")
    })

    it("lets each source hold one message under a cap below 8, and does not forward on a topic without a cap", () => {
        const { verdicts, reports } = setUp({ blocks: 2 })
        assert.equal(verdicts.hold("blocks", "p1", "p"), true)
        assert.equal(verdicts.hold("blocks", "p2", "p"), false)
        assert.equal(verdicts.hold("blocks", "q1", "q"), true)
        assert.equal(verdicts.hold("blocks", "r1", "r"), false)
        assert.equal(verdicts.hold("heights", "h1", "p"), false)
        assert.deepEqual(reports, [["p2", "p", "ignore"], ["r1", "r", "ignore"], ["h1", "p", "ignore"]])
    })

    it("does not forward anything held when the node goes away, and keeps no count", () => {
        const { verdicts, reports } = setUp()
        verdicts.hold("blocks", "b1", "p")
        verdicts.hold("txs", "t1", "q")
        verdicts.disconnect()
        assert.deepEqual(reports, [["b1", "p", "ignore"], ["t1", "q", "ignore"]])
        assert.deepEqual(Object.fromEntries(verdicts.held), { blocks: 0, txs: 0 })
        verdicts.settle("b1", "reject")
        assert.equal(verdicts.hold("blocks", "b2", "p"), false)
        assert.deepEqual(reports.at(-1), ["b2", "p", "ignore"])
        assert.equal(reports.length, 3)
    })

    // gossipsub's reportMessageValidationResult can throw, for example while
    // it stops; out of a timer or a gossipsub event that would end the sidecar.
    function throwingReport(caps, timeoutMs = 1_000) {
        const logged = []
        const verdicts = new Verdicts(
            () => {
                throw new Error("stream reset")
            },
            caps,
            timeoutMs,
            (msg) => logged.push(msg),
        )
        verdicts.connected = true
        return { verdicts, logged }
    }

    it("logs a report that throws when the verdict does not come in time, and frees the slot", async () => {
        const { verdicts, logged } = throwingReport({ blocks: 1 }, 20)
        assert.equal(verdicts.hold("blocks", "m", "peer"), true)
        await sleep(60)
        assert.equal(logged.length, 1)
        assert.match(logged[0], /ignore.*stream reset/)
        assert.equal(verdicts.hold("blocks", "m2", "peer"), true, "the topic holds nothing")
        verdicts.settle("m2", "accept")
        assert.equal(logged.length, 2)
    })

    it("logs a report that throws on a message it cannot hold, and holds the next", () => {
        const { verdicts, logged } = throwingReport({ blocks: 1 })
        verdicts.connected = false
        assert.doesNotThrow(() => assert.equal(verdicts.hold("blocks", "m", "peer"), false))
        assert.equal(logged.length, 1)
        assert.match(logged[0], /ignore.*stream reset/)
        verdicts.connected = true
        assert.equal(verdicts.hold("blocks", "m2", "peer"), true, "the topic holds nothing")
        verdicts.settle("m2", "accept")
    })

    it("logs a report that throws when the node goes away, and still lets go of every message", () => {
        const { verdicts, logged } = throwingReport({ blocks: 2, txs: 1 })
        assert.equal(verdicts.hold("blocks", "b1", "p"), true)
        assert.equal(verdicts.hold("blocks", "b2", "r"), true)
        assert.equal(verdicts.hold("txs", "t1", "q"), true)
        assert.doesNotThrow(() => verdicts.disconnect())
        assert.equal(logged.length, 3)
        verdicts.connected = true
        assert.equal(verdicts.hold("blocks", "b3", "p"), true)
        assert.equal(verdicts.hold("blocks", "b4", "r"), true)
        assert.equal(verdicts.hold("blocks", "b5", "s"), false, "the cap still holds")
        assert.equal(verdicts.hold("txs", "t2", "q"), true)
        verdicts.disconnect()
    })
})

describe("sidecar peer scoring", () => {
    const topics = ["heights", "blocks", "txs"]
    const { scoreParams, scoreThresholds } = peerScoring(topics)
    const { gossipThreshold, publishThreshold, graylistThreshold } = scoreThresholds

    it("scores rejected messages and no other message, on every topic", () => {
        assert.deepEqual(Object.keys(scoreParams.topics), topics)
        for (const params of Object.values(scoreParams.topics)) {
            assert.equal(params.timeInMeshWeight, 0)
            assert.equal(params.firstMessageDeliveriesWeight, 0)
            assert.equal(params.meshMessageDeliveriesWeight, 0)
            assert.equal(params.meshFailurePenaltyWeight, 0)
            assert.ok(params.invalidMessageDeliveriesWeight < 0)
        }
        assert.ok(graylistThreshold <= publishThreshold && publishThreshold <= gossipThreshold && gossipThreshold < 0)
    })

    // That gossipsub's own protocol penalty stays at the library default is
    // checked in test/scoring.test.mjs, with the sidecar's dependencies; this
    // file needs only the root install, as test:consensus runs it.

    it("does not penalise peers for sharing an address", () => {
        assert.equal(scoreParams.IPColocationFactorWeight, 0)
        assert.equal(scoreParams.appSpecificScore, undefined, "the library's own, 0 for every peer")
    })

    // The P4 part of gossipsub's score: counts decay once a second (and drop
    // to 0 below 0.1); the score adds each topic's weight times its count squared.
    function peer() {
        const counts = Object.fromEntries(topics.map((t) => [t, 0]))
        return {
            reject: (topic) => { counts[topic] += 1 },
            tick: (seconds = 1) => {
                for (let s = 0; s < seconds; s++) {
                    for (const t of topics) {
                        counts[t] *= scoreParams.topics[t].invalidMessageDeliveriesDecay
                        if (counts[t] < 0.1) counts[t] = 0
                    }
                }
            },
            score: () => topics.reduce((sum, t) => {
                const p = scoreParams.topics[t]
                return sum + p.topicWeight * p.invalidMessageDeliveriesWeight * counts[t] ** 2
            }, 0),
        }
    }

    it("prunes the sender of one rejected message but keeps exchanging with it", () => {
        const p = peer()
        p.reject("blocks")
        assert.ok(p.score() < 0 && p.score() > gossipThreshold)
    })

    it("graylists a sender of 20 messages the node rejects within a minute, however spread", () => {
        // Oldest first: 19 a minute before the 20th, spread over the topics
        const p = peer()
        for (let i = 0; i < 19; i++) p.reject(topics[i % 3])
        p.tick(60)
        p.reject("txs")
        assert.ok(p.score() < graylistThreshold, `score ${p.score()}`)

        const even = peer()
        for (let i = 0; i < 20; i++) {
            even.reject("blocks")
            if (i < 19) even.tick(3)
        }
        assert.ok(even.score() < graylistThreshold, `score ${even.score()}`)
    })

    it("lets a sender of a few rejected messages keep publishing and the score recover", () => {
        const p = peer()
        for (let i = 0; i < 7; i++) p.reject("blocks")
        assert.ok(p.score() > publishThreshold)
        p.tick(25 * 60)
        assert.equal(p.score(), 0)
    })
})
