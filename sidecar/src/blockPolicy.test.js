import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { BlockPolicy, topLevelHash, validatePrecommitShape } from "./blockPolicy.js"

const hash = "ab".repeat(32)
const ourKey = "cd".repeat(32)
const msg = (signatures = {}, blockHash = hash) => ({
    data: new TextEncoder().encode(JSON.stringify({ hash: blockHash, validation_data: { signatures } })),
})

describe("sidecar block policy", () => {
    it("dedups known blocks regardless of the signers in a later copy", () => {
        const policy = new BlockPolicy()
        policy.remember(hash)
        assert.equal(policy.validate("relay", msg({ a: "valid" })), "ignore")
        assert.equal(policy.validate("relay", msg({ [ourKey]: "signature" })), "ignore")
    })

    it("keeps unconfirmed block variants eligible", () => {
        const policy = new BlockPolicy()
        policy.remember("ef".repeat(32))
        assert.equal(policy.validate("relay1", msg({ a: "first" })), "accept")
        const honest = { number: 101, hash,
            content: { ordered_transactions: [], previousHash: "ef".repeat(32), timestamp: 1_700_000_000,
                peerlist: [], native_tables_hashes: { native_gcr: "placeholder" } },
            validation_data: { signatures: {} } }
        assert.equal(policy.validate("relay", { data: new TextEncoder().encode(JSON.stringify(honest)) }), "accept")
    })

    it("ignores BOM-prefixed and deeply nested known blocks before relay", () => {
        const policy = new BlockPolicy()
        policy.remember(hash)
        const encode = (value) => ({ data: new TextEncoder().encode(value) })
        assert.equal(policy.validate("relay", { data: Buffer.concat([Buffer.from([239, 187, 191]), msg().data]) }), "ignore")
        assert.equal(policy.validate("relay", encode(JSON.stringify({ hash, extra: Array(66).fill(0).reduce(v => [v], null) }))), "ignore")
        assert.equal(policy.validate("relay", encode("[".repeat(65) + "0" + "]".repeat(65))), "ignore")
    })
})

describe("sidecar block budget per relaying peer", () => {
    const fresh = () => ({ data: new TextEncoder().encode(JSON.stringify({ hash: "12".repeat(32), number: 101 })) })

    it("ignores a peer's blocks past its burst, and not another peer's", async () => {
        const { SOURCE_BLOCK_BURST } = await import("./blockPolicy.js")
        const policy = new BlockPolicy(() => 1_000)
        const verdicts = Array.from({ length: SOURCE_BLOCK_BURST + 3 }, () => policy.validate("flooder", fresh()))
        assert.equal(verdicts.filter(v => v === "accept").length, SOURCE_BLOCK_BURST)
        assert.equal(verdicts.at(-1), "ignore")
        assert.equal(policy.validate("relay", fresh()), "accept")
    })

    it("refills a peer's budget over time", async () => {
        const { SOURCE_BLOCK_BURST, SOURCE_BLOCKS_PER_SEC } = await import("./blockPolicy.js")
        let now = 1_000
        const policy = new BlockPolicy(() => now)
        for (let i = 0; i < SOURCE_BLOCK_BURST; i++) policy.validate("relay", fresh())
        assert.equal(policy.validate("relay", fresh()), "ignore")
        now += 1000 / SOURCE_BLOCKS_PER_SEC
        assert.equal(policy.validate("relay", fresh()), "accept")
    })
})

describe("sidecar precommit shape validator", () => {
    const valid = {
        height: 100,
        round: 1_800_000_000,
        hash: "ab".repeat(32),
        signer: "0x" + "cd".repeat(32),
        signature: "0x" + "ef".repeat(64),
    }
    const encode = (value) => ({ data: new TextEncoder().encode(JSON.stringify(value)) })

    it("accepts a valid five-key precommit and rejects extra keys, nesting, padding, or oversized signatures", () => {
        assert.equal(validatePrecommitShape("peer", encode(valid)), "accept")
        assert.equal(validatePrecommitShape("peer", encode({ ...valid, extra: 1 })), "reject")
        assert.equal(validatePrecommitShape("peer", encode({ ...valid, extra: [[[1]]] })), "reject")
        assert.equal(
            validatePrecommitShape("peer", { data: new TextEncoder().encode(JSON.stringify(valid) + " ".repeat(256)) }),
            "reject",
        )
        assert.equal(
            validatePrecommitShape("peer", encode({ ...valid, signature: "a".repeat(10 * 1024 + 1) })),
            "reject",
        )
    })

    it("dedups a known block without parsing it, however many members it has", () => {
        const policy = new BlockPolicy()
        policy.remember(hash)
        const members = Array.from({ length: 96_000 }, (_, i) => `"k${i}":0`).join(",")
        const flat = { data: new TextEncoder().encode(`{"hash":"${hash}",${members}}`) }
        const parse = JSON.parse
        let parsed = 0
        JSON.parse = (...args) => { parsed++; return parse(...args) }
        try {
            assert.equal(policy.validate("relay", flat), "ignore")
        } finally {
            JSON.parse = parse
        }
        assert.equal(parsed, 0)
    })

    it("reads only the top-level hash member, the last one as JSON.parse keeps", () => {
        const enc = text => new TextEncoder().encode(text)
        assert.equal(topLevelHash(enc(JSON.stringify({ number: 1, hash }))), hash)
        assert.equal(topLevelHash(enc(JSON.stringify({ content: { hash }, hash: "x" }))), null)
        // JSON.parse keeps the later, escaped "hash": no hash is read.
        assert.equal(topLevelHash(enc(`{"hash":"${hash}","ha\\u0073h":"${"b".repeat(64)}"}`)), null)
        assert.equal(topLevelHash(enc(JSON.stringify({ content: { hash } }))), null)
        assert.equal(topLevelHash(enc(`{"hash":"${"ef".repeat(32)}","hash":"${hash}"}`)), hash)
        assert.equal(topLevelHash(enc(`{"hash":"${hash}","hash":{"a":1}}`)), null)
        assert.equal(topLevelHash(enc(`{"note":"\\"hash\\":","hash":"${hash}"}`)), hash)
        assert.equal(topLevelHash(enc(`["hash","${hash}"]`)), null)
    })
})

