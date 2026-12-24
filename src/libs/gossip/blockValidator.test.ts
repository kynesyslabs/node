import { beforeEach, describe, expect, it, mock } from "bun:test"
import { createHash, generateKeyPairSync, sign, verify as verifySignature } from "node:crypto"
const verify = mock(async (_block: unknown): Promise<{ valid: boolean; reason?: string }> => ({ valid: true }))
const { publicKey, privateKey } = generateKeyPairSync("ed25519")
const ourKey = `0x${publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("hex")}`
const signed = (hash: string) => sign(null, Buffer.from(hash), privateKey).toString("hex")
const haltSigning = mock(() => undefined)
const checkOwn = mock(async (block: any): Promise<void> => {
    const signature = block.validation_data.signatures[ourKey]
    if (signature && verifySignature(null, Buffer.from(block.hash), publicKey, Buffer.from(signature, "hex")) && block.number > 100) haltSigning()
})
const lookup = mock(async (_hash: string): Promise<unknown> => null)
const quiet = () => undefined
mock.module("src/utilities/logger", () => ({ default: { debug: quiet, warning: quiet } }))
mock.module("@/utilities/sharedState", () => ({ getSharedState: { lastBlockNumber: 100, publicKeyHex: ourKey } }))
mock.module("src/libs/consensus/stakedSet", () => ({
    getStakedSet: async () => new Set(), getStakedSetHeight: () => 100, isStaked: async () => false,
}))
mock.module("src/libs/blockchain/validation/validityData", () => ({ verifyValidityDataSignature: quiet }))
mock.module("src/libs/blockchain/validation/verifyBlock", () => ({ verifyBlock: verify, checkKnownBlockOwnSignature: checkOwn }))
mock.module("src/libs/blockchain/chain", () => ({ default: { getBlockByHash: lookup } }))
mock.module("@/forks", () => ({ serializeBlockContent: JSON.stringify }))
const sha256 = (s: string | Uint8Array) => createHash("sha256").update(s).digest("hex")
mock.module("src/libs/crypto/hashing", () => ({ default: { sha256, sha256Bytes: sha256 } }))
mock.module("./records", () => ({ isHeightsRecordShape: () => false, isCanonicalPubkey: () => true, verifyHeightsRecord: quiet }))
mock.module("./metrics", () => ({ recordVerdict: quiet, countTxRateLimited: quiet }))
const { validateBlockMessage, confirmBlock, applyingBlocks, resetBlockOriginBudgets } = await import("./validators")
const encode = (b: unknown) => new TextEncoder().encode(JSON.stringify(b))
let seq = 0
function block(number = 101) {
    const content = { nonce: ++seq }
    return {
        number, hash: sha256(JSON.stringify(content)), content,
        validation_data: { signatures: { alice: "a", bob: "b" } as Record<string, string> },
    }
}
beforeEach(() => {
    resetBlockOriginBudgets()
    applyingBlocks.clear()
    verify.mockReset()
    verify.mockResolvedValue({ valid: true })
    for (const fn of [checkOwn, haltSigning]) fn.mockClear()
    lookup.mockReset()
    lookup.mockResolvedValue(null)
})
describe("block gossip admission", () => {
    it("checks our signature on a stored block at its real height", async () => {
        const b = block(99)
        const stored = { ...b, content: { ...b.content } }
        b.validation_data.signatures[ourKey] = signed(b.hash)
        lookup.mockResolvedValue(stored)
        expect(await validateBlockMessage(encode(b))).toEqual({ result: "ignore", knownHash: b.hash })
        expect(await validateBlockMessage(encode(b))).toEqual({ result: "ignore", knownHash: b.hash })
        expect(checkOwn).toHaveBeenCalledTimes(1)
        const checked = checkOwn.mock.calls[0][0] as typeof b
        expect(checked.number).toBe(stored.number)
        expect(checked.content).toBe(stored.content)
        expect(haltSigning).not.toHaveBeenCalled()
    })
    it("does not inspect our signature on a confirmed copy with altered height and content", async () => {
        const b = block()
        expect((await validateBlockMessage(encode(b))).result).toBe("accept")
        confirmBlock(b.hash)
        const forged = { ...b, number: 102, content: { nonce: -1 },
            validation_data: { signatures: { [ourKey]: signed(b.hash) } } }
        expect(await validateBlockMessage(encode(forged))).toEqual({ result: "ignore", knownHash: b.hash })
        expect(haltSigning).not.toHaveBeenCalled()
        expect(checkOwn).not.toHaveBeenCalled()
    })
    it("does not inspect our signature on a stored block re-gossiped at another height", async () => {
        const stored = block(99)
        lookup.mockResolvedValue(stored)
        const forged = { ...stored, number: 101,
            validation_data: { signatures: { [ourKey]: signed(stored.hash) } } }
        expect(await validateBlockMessage(encode(forged))).toEqual({ result: "ignore", knownHash: stored.hash })
        expect(haltSigning).not.toHaveBeenCalled()
        expect(checkOwn).not.toHaveBeenCalled()
    })

    it("verifies certificate variants until the block is stored, then ignores them", async () => {
        const b = block()
        expect((await validateBlockMessage(encode(b))).result).toBe("accept")
        b.validation_data.signatures = { bob: "b", alice: "a", padding: "bad" }
        expect((await validateBlockMessage(encode(b))).result).toBe("accept")
        confirmBlock(b.hash)
        expect(await validateBlockMessage(encode(b))).toEqual({ result: "ignore", knownHash: b.hash })
        expect(verify).toHaveBeenCalledTimes(2)
    })

    it("skips certificate variants while the hash is applying and verifies them after a failed apply", async () => {
        const b = block()
        applyingBlocks.add(b.hash)
        expect(await validateBlockMessage(encode(b))).toEqual({ result: "ignore" })
        b.validation_data.signatures = { bob: "b", alice: "a" }
        expect(await validateBlockMessage(encode(b))).toEqual({ result: "ignore" })
        expect(verify).not.toHaveBeenCalled()
        applyingBlocks.delete(b.hash)
        expect((await validateBlockMessage(encode(b))).result).toBe("accept")
        expect(verify).toHaveBeenCalledTimes(1)
    })

    it("rejects an oversized, non-JSON or misshapen payload, and at the hash check a hash that is not its content's, before verifying it", async () => {
        const raw = (s: string) => new TextEncoder().encode(s)
        expect(await validateBlockMessage(raw("{not json"))).toEqual({ result: "reject" })
        expect(await validateBlockMessage(encode({ number: 101, hash: "x" }))).toEqual({ result: "reject" })
        expect(await validateBlockMessage(encode({ ...block(), hash: "ab".repeat(32) }))).toEqual({ result: "reject" })
        expect(await validateBlockMessage(new Uint8Array(1024 * 1024 + 4097))).toEqual({ result: "reject" })
        expect(verify).not.toHaveBeenCalled()
    })

    it.each([
        "previous block 100 not found",
        "last block hash mismatch: last block hash aa, block 101's previous hash bb",
        "insufficient verified pool signatures: 1 of a pool of 4 (need 3)",
        "could not resolve eligible signer pool: connection refused",
        "block timestamp 1800000100 is 90s in the verifier's future (tolerance 10s)",
    ])("ignores a block whose check reads this node's own view: %s", async reason => {
        verify.mockResolvedValue({ valid: false, reason })
        expect(await validateBlockMessage(encode(block()))).toEqual({ result: "ignore" })
        expect(verify).toHaveBeenCalledTimes(1)
    })

    it("ignores a block outside this node's height window or ahead of its head", async () => {
        expect(await validateBlockMessage(encode(block(103)))).toEqual({ result: "ignore" })
        expect(await validateBlockMessage(encode(block(102)))).toEqual({ result: "ignore" })
        expect(await validateBlockMessage(encode(block(97)))).toEqual({ result: "ignore" })
        expect(verify).not.toHaveBeenCalled()
    })

    it("bounds concurrent checks even across distinct hashes", async () => {
        let release!: (v: null) => void
        const pending = new Promise<null>(resolve => { release = resolve })
        lookup.mockImplementation(() => pending)
        const checks = Array.from({ length: 128 }, () => validateBlockMessage(encode(block())))
        expect(await validateBlockMessage(encode(block()))).toEqual({ result: "ignore" })
        expect(lookup).toHaveBeenCalledTimes(128)
        release(null)
        expect((await Promise.all(checks)).every(v => v.result === "accept")).toBe(true)
    })
})

describe("block gossip budget per origin", () => {
    const topics = require("./topics")
    let origins = 0
    const freshOrigin = () => `12D3KooWorigin${++origins}`

    // First: the shared budget is still full
    it("bounds blocks from fresh origins together", async () => {
        const verdicts = []
        for (let i = 0; i < topics.BLOCKS_UNKNOWN_BURST + 10; i++) {
            verdicts.push((await validateBlockMessage(encode(block()), freshOrigin())).result)
        }

        expect(verdicts.filter(v => v === "accept").length).toBeLessThanOrEqual(topics.BLOCKS_UNKNOWN_BURST + 1)
        expect(verdicts.slice(-5).every(v => v === "ignore")).toBe(true)
    })

    it("ignores an origin's blocks past its burst without parsing them", async () => {
        const origin = freshOrigin()
        const verdicts = []
        for (let i = 0; i < topics.BLOCKS_ORIGIN_BURST; i++) {
            verdicts.push((await validateBlockMessage(encode(block()), origin)).result)
        }
        const parse = JSON.parse
        let parsed = 0
        JSON.parse = ((...args: Parameters<typeof JSON.parse>) => (parsed++, parse(...args))) as typeof JSON.parse
        try {
            // Not JSON: parsed, this would be a reject
            expect(await validateBlockMessage(new TextEncoder().encode("{not json"), origin)).toEqual({ result: "ignore" })
        } finally {
            JSON.parse = parse
        }

        expect(verdicts.every(v => v === "accept")).toBe(true)
        expect(parsed).toBe(0)
    })

    it("charges an origin more for a hash-correct block that fails verification", async () => {
        const origin = freshOrigin()
        verify.mockResolvedValue({ valid: false, reason: "insufficient verified pool signatures: 1 of a pool of 4 (need 3)" })
        for (let i = 0; i < topics.BLOCKS_ORIGIN_BURST; i++) {
            await validateBlockMessage(encode(block()), origin)
        }

        expect(verify.mock.calls.length).toBeLessThanOrEqual(Math.ceil(topics.BLOCKS_ORIGIN_BURST / (1 + topics.BLOCKS_FAILED_EXTRA)))
    })


    it("does not charge a message without an origin", async () => {
        for (let i = 0; i < topics.BLOCKS_ORIGIN_BURST + 4; i++) {
            expect((await validateBlockMessage(encode(block()))).result).toBe("accept")
        }
    })
})
