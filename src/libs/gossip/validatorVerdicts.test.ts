/**
 * The sidecar scores down the peer that sent a message its node rejects, so
 * the heights and txs validators reject only what is wrong with the message
 * itself. Results that depend on this node's own state are "ignore". The
 * signature helpers are the real ones; only the verifier pool behind them is
 * a stand-in.
 */
import { beforeEach, describe, expect, it, mock } from "bun:test"

const quiet = () => undefined
const PUBLISHER = "aa".repeat(32)
// Heights records name the key as a node writes its own: 0x and lowercase hex
const HEIGHTS_KEY = "0x" + PUBLISHER
const staked = new Set<string>()
const poolVerify = mock(async (_req: unknown): Promise<boolean> => true)
const sharedState = { signingAlgorithm: "ed25519", lastBlockNumber: 100, publicKeyHex: "00" }

mock.module("src/utilities/logger", () => ({ default: { debug: quiet, info: quiet, warning: quiet, error: quiet } }))
mock.module("@/utilities/sharedState", () => ({ getSharedState: sharedState }))
mock.module("src/utilities/sharedState", () => ({ getSharedState: sharedState }))
mock.module("src/libs/consensus/stakedSet", () => ({
    isStaked: async (key: string) => staked.has(key.toLowerCase()),
    getStakedSet: async () => staked,
    getStakedSetHeight: () => 100,
}))
mock.module("src/libs/blockchain/validation/txValidatorPool", () => ({
    default: { getInstance: () => ({ verify: poolVerify }) },
}))
mock.module("src/libs/blockchain/validation/verifyBlock", () => ({
    verifyBlock: async () => ({ valid: true }),
    checkKnownBlockOwnSignature: async () => undefined,
}))
mock.module("src/libs/blockchain/chain", () => ({ default: { getBlockByHash: async () => null } }))
mock.module("@/forks", () => ({ serializeBlockContent: JSON.stringify }))
mock.module("./metrics", () => ({ recordVerdict: quiet, countTxRateLimited: quiet }))

const { validateHeightsMessage, validateTxMessage } = await import("./validators")

const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value))
let seq = 1_800_000_000_000
const heights = (pubkey = HEIGHTS_KEY, sig = "bb".repeat(64)) =>
    encode({ v: 1, pubkey, peerId: "peer", addrs: [], url: "", height: 100, headHash: "cd".repeat(32), seq: ++seq, sig })
let txNonce = 0
// A fresh signature per envelope: an accepted envelope's later copies are ignored (GHSA-x653).
let envelopes = 0
const freshSignature = () => "0x" + (++envelopes).toString(16).padStart(128, "b")
const tx = (publisher = PUBLISHER, signatureType = "ed25519", keyType = "ed25519", signature = freshSignature()) =>
    encode({
        data: { valid: true, reference_block: 100, transaction: { hash: (++txNonce).toString(16).padStart(64, "0"), content: { reference_block: 100 } } },
        signature: { type: signatureType, data: signature },
        rpc_public_key: { type: keyType, data: publisher },
        relay_signature: { type: keyType, data: "0x" + "d".repeat(128) },
    })
const unavailable = async () => {
    throw new Error("validator request timed out after 30000ms")
}
// Not hex, or hex of a length no ed25519 signature has (64 bytes)
const MALFORMED = ["zz", "0e0", "0e0e0e", "bb".repeat(63), "bb".repeat(65)].map(hex => "0x" + hex)
// What the ed25519 verifier does with a signature of another length
const wrongLength = async () => {
    throw new Error("bad signature length")
}

beforeEach(() => {
    staked.clear()
    staked.add(PUBLISHER)
    staked.add(HEIGHTS_KEY)
    poolVerify.mockReset()
    poolVerify.mockImplementation(async () => true)
})

describe("heights gossip verdicts", () => {
    it("accepts a record signed by a staked key", async () => {
        expect((await validateHeightsMessage(heights())).result).toBe("accept")
    })

    it("ignores another spelling of a staked key without checking its signature", async () => {
        const calls = poolVerify.mock.calls.length
        expect(await validateHeightsMessage(heights("0x" + PUBLISHER.toUpperCase()))).toEqual({ result: "ignore" })
        expect(await validateHeightsMessage(heights(PUBLISHER))).toEqual({ result: "ignore" })
        expect(poolVerify.mock.calls.length).toBe(calls)
    })

    it("ignores a record from a key missing from this node's staked set", async () => {
        staked.clear()
        expect(await validateHeightsMessage(heights())).toEqual({ result: "ignore" })
        expect(poolVerify).not.toHaveBeenCalled()
    })

    it("ignores a record the verifier could not check here", async () => {
        poolVerify.mockImplementation(unavailable)
        expect(await validateHeightsMessage(heights())).toEqual({ result: "ignore" })
        expect(poolVerify).toHaveBeenCalledTimes(1)
    })

    it("rejects a record that is not JSON or not of record shape, and at the signature check one whose signature verifies false", async () => {
        poolVerify.mockImplementation(async () => false)
        expect(await validateHeightsMessage(heights())).toEqual({ result: "reject" })
        expect(await validateHeightsMessage(encode({ v: 1, pubkey: HEIGHTS_KEY }))).toEqual({ result: "reject" })
        expect(await validateHeightsMessage(new TextEncoder().encode("{"))).toEqual({ result: "reject" })
    })

    it("rejects a record whose signature is not hex or has the wrong length for the algorithm, before the verifier", async () => {
        poolVerify.mockImplementation(wrongLength)
        for (const sig of MALFORMED) {
            expect(await validateHeightsMessage(heights(HEIGHTS_KEY, sig))).toEqual({ result: "reject" })
        }
        expect(poolVerify).not.toHaveBeenCalled()
    })
})

describe("txs gossip verdicts", () => {
    it("accepts an envelope signed by a staked publisher", async () => {
        expect((await validateTxMessage(tx(), "origin")).result).toBe("accept")
    })

    it("ignores an envelope from a publisher missing from this node's staked set", async () => {
        staked.clear()
        expect(await validateTxMessage(tx(), "origin")).toEqual({ result: "ignore" })
        expect(poolVerify).not.toHaveBeenCalled()
    })

    it("ignores an envelope the verifier could not check here", async () => {
        poolVerify.mockImplementation(unavailable)
        expect(await validateTxMessage(tx(), "origin")).toEqual({ result: "ignore" })
        expect(poolVerify).toHaveBeenCalledTimes(1)
    })

    it("rejects an envelope that is not JSON or not of envelope shape, and at the signature check one whose signature verifies false", async () => {
        poolVerify.mockImplementation(async () => false)
        expect(await validateTxMessage(tx(), "origin")).toEqual({ result: "reject" })
        expect(await validateTxMessage(encode({ data: {} }), "origin")).toEqual({ result: "reject" })
        expect(await validateTxMessage(new TextEncoder().encode("{"), "origin")).toEqual({ result: "reject" })
    })

    it("rejects an envelope whose key or signature is on another algorithm, before the verifier", async () => {
        // What the verifier does with an algorithm it lacks
        poolVerify.mockImplementation(async () => {
            throw new Error("Invalid algorithm")
        })
        expect(await validateTxMessage(tx(PUBLISHER, "unsupported"), "origin")).toEqual({ result: "reject" })
        expect(await validateTxMessage(tx(PUBLISHER, "falcon"), "origin")).toEqual({ result: "reject" })
        expect(await validateTxMessage(tx(PUBLISHER, "ed25519", "falcon"), "origin")).toEqual({ result: "reject" })
        expect(poolVerify).not.toHaveBeenCalled()
    })

    it("rejects an envelope whose signature is not hex or has the wrong length for its algorithm, before the verifier", async () => {
        poolVerify.mockImplementation(wrongLength)
        for (const signature of MALFORMED) {
            expect(await validateTxMessage(tx(PUBLISHER, "ed25519", "ed25519", signature), "origin")).toEqual({ result: "reject" })
        }
        expect(poolVerify).not.toHaveBeenCalled()
    })
})
