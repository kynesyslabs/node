/**
 * verifyBlock's signature path with real ed25519: committee members sign
 * the block hash with the SDK's unified crypto, the same primitive the
 * node's signing worker uses, and verification runs through a started
 * TxValidatorPool. Only chain storage and the validator set are stubbed.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, jest, mock } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { uint8ArrayToHex } from "@kynesyslabs/demosdk/encryption"
import {
    type Signer,
    type StubChain,
    makeBlock,
    makeSigner,
    mockCommitteeChain,
    signedBy,
} from "../../../../testing/consensus/committeeTestKit"

const sharedState: Record<string, any> = {
    signingAlgorithm: "ed25519",
    shardSize: 4,
    publicKeyHex: "",
    lastBlockNumber: 9,
    lastBlockHash: "hash-9",
    forkConfig: {
        quorumParity: { activationHeight: 0 },
        committeeBinding: { activationHeight: 0 },
        canonicalSigners: { activationHeight: null },
    },
    identity: { masterSeed: new Uint8Array(128).fill(7) },
    getBlockTimestampMinDelta: () => 1,
    getBlockTimestampTolerance: () => 60,
}

const chain: StubChain = { peerlist: [], staked: null, tip: 9 }
mockCommitteeChain(sharedState, chain)

jest.mock("src/libs/utils/calibrateTime", () => ({
    getNetworkTimestamp: () => 2000,
}))
jest.mock("src/libs/debug/nonceTrace", () => ({
    debugAssertionsEnabled: () => false,
}))
jest.mock("./verifyBlockTxSignatures", () => ({
    verifyBlockTxSignatures: async () => ({ valid: true }),
}))
mock.module("src/libs/gossip/metrics", () => ({
    recordVerdict: () => undefined,
    countTxRateLimited: () => undefined,
}))

const { verifyBlock, __resetVerifiedCopies: resetVerifiedCopies } = await import("./verifyBlock")
// The gossip block validator, on this real verifyBlock and verifier pool
const { validateBlockMessage } = await import("src/libs/gossip/validators")
const storedChain = (await import("src/libs/blockchain/chain")).default as any
const { getBoundCommittee, __resetValidatorCache: resetPoolCache } = await import(
    "src/libs/consensus/v2/routines/getShard"
)
const validatorPool = (await import("./txValidatorPool")).default.getInstance()
const {
    __resetSigningHalt: resetSigningHalt,
    recordBlockSignature,
    signingHaltMarkerPath,
    signingHaltReason,
} = await import("src/libs/identity/signingRecord")

let signers: Signer[] = []
let committee: string[] = []
let committeeSigners: Signer[] = []
let outsiders: Signer[] = []

let allSigners: Signer[] = []
let node: Signer

beforeAll(async () => {
    allSigners = await Promise.all(Array.from({ length: 14 }, (_, i) => makeSigner(`committee-test-${i}`, i + 1)))
    signers = allSigners.slice(0, 6)
    await validatorPool.start(1)
    // The pool signs as the node, from the master seed, the way createBlock does.
    const nodeIdentity = (await makeSigner("committee-test-6", 7)).identity
    node = {
        identity: nodeIdentity,
        sign: async message => {
            const signed = await validatorPool.sign(
                "ed25519",
                new TextEncoder().encode(message),
            )
            return uint8ArrayToHex(signed.signature as Uint8Array)
        },
    }
})

afterAll(async () => {
    await validatorPool.stop()
})

beforeEach(async () => {
    resetVerifiedCopies()
    resetPoolCache()
    sharedState.forkConfig.blockCaps = { activationHeight: null }
    sharedState.shardSize = 4
    sharedState.forkConfig.committeeBinding.activationHeight = 0
    chain.peerlist = signers.map(s => s.identity)
    committee = await getBoundCommittee(9)
    committeeSigners = committee.map(id => signers.find(s => s.identity === id))
    outsiders = signers.filter(s => !committee.includes(s.identity))
})

describe("verifyBlock with real ed25519 signatures", () => {
    it("draws a committee of shardSize from a larger pool", () => {
        expect(committee).toHaveLength(4)
        expect(outsiders).toHaveLength(2)
    })

    it("accepts a quorum of committee signatures", async () => {
        const block = await signedBy(makeBlock("a"), committeeSigners.slice(0, 3))
        expect(await verifyBlock(block)).toEqual({ valid: true })
    })

    it("verifies the same copy once, and a copy with another certificate again", async () => {
        const block = await signedBy(makeBlock("a"), committeeSigners.slice(0, 3))
        const verify = jest.spyOn(validatorPool, "verify")
        try {
            expect(await verifyBlock(block)).toEqual({ valid: true })
            const first = verify.mock.calls.length
            expect(first).toBeGreaterThan(0)
            expect(await verifyBlock(block)).toEqual({ valid: true })
            expect(verify.mock.calls.length).toBe(first)

            const other = await signedBy(makeBlock("a"), committeeSigners.slice(0, 4))
            expect(await verifyBlock(other)).toEqual({ valid: true })
            expect(verify.mock.calls.length).toBeGreaterThan(first)
        } finally {
            verify.mockRestore()
        }
    })

    it("accepts nine genuine pool signatures with blockCaps active before committee binding", async () => {
        sharedState.forkConfig.blockCaps.activationHeight = 0
        sharedState.forkConfig.committeeBinding.activationHeight = null
        const pool = allSigners.slice(0, 10)
        chain.peerlist = pool.map(s => s.identity)
        resetPoolCache()

        const block = await signedBy(makeBlock("a"), pool.slice(0, 9))
        expect(Object.keys(block.validation_data.signatures)).toHaveLength(9)
        expect(await verifyBlock(block)).toEqual({ valid: true })
    })

    it("allows twice the shard size in signature keys and applies the limit from activation", async () => {
        const block = await signedBy(makeBlock("a"), committeeSigners)
        const signatures = block.validation_data.signatures
        sharedState.forkConfig.blockCaps.activationHeight = block.number
        expect(await verifyBlock(block)).toEqual({ valid: true })
        for (let i = 0; i < 4; i++) signatures[i] = ""
        expect(await verifyBlock(block)).toEqual({ valid: true })
        signatures.extra = ""
        expect((await verifyBlock(block)).valid).toBe(false)
        sharedState.forkConfig.blockCaps.activationHeight = block.number + 1
        expect(await verifyBlock(block)).toEqual({ valid: true })
    })

    it("refuses two million signature keys before reading signature values", async () => {
        const block = makeBlock("a")
        sharedState.forkConfig.blockCaps.activationHeight = 0
        sharedState.forkConfig.canonicalSigners.activationHeight = 0
        const signatures = block.validation_data.signatures
        for (let i = 0; i < 2_000_000; i++) signatures[i] = ""
        Object.defineProperty(signatures, "0", {
            get() {
                throw new Error("signature value read")
            },
        })
        try {
            expect(await verifyBlock(block)).toEqual({
                valid: false,
                reason: "block exceeds the signature key limit",
            })
        } finally {
            sharedState.forkConfig.canonicalSigners.activationHeight = null
        }
    })

    it("does not count a signature over another block's hash", async () => {
        const block = await signedBy(makeBlock("a"), committeeSigners.slice(0, 2))
        const other = makeBlock("b")
        block.validation_data.signatures[committeeSigners[2].identity] =
            await committeeSigners[2].sign(other.hash)

        const result = await verifyBlock(block)
        expect(result.valid).toBe(false)
        expect(result.reason).toContain("2 of a bound committee of 4")
    })

    it("does not count a signature with a flipped byte", async () => {
        const block = await signedBy(makeBlock("a"), committeeSigners.slice(0, 3))
        const id = committeeSigners[2].identity
        const sig = block.validation_data.signatures[id] as string
        block.validation_data.signatures[id] =
            sig.slice(0, -2) + (sig.slice(-2) === "00" ? "01" : "00")

        const result = await verifyBlock(block)
        expect(result.valid).toBe(false)
        expect(result.reason).toContain("2 of a bound committee of 4")
    })

    it("does not count a member's key under another member's identity", async () => {
        const block = await signedBy(makeBlock("a"), committeeSigners.slice(0, 2))
        block.validation_data.signatures[committeeSigners[2].identity] =
            await committeeSigners[3].sign(block.hash)

        expect((await verifyBlock(block)).valid).toBe(false)
    })

    it("does not count a valid signature by a pool member outside the committee", async () => {
        const block = await signedBy(makeBlock("a"), [
            ...committeeSigners.slice(0, 2),
            ...outsiders,
        ])

        const result = await verifyBlock(block)
        expect(result.valid).toBe(false)
        expect(result.reason).toContain("2 of a bound committee of 4")
    })

    it("counts the same outside signatures before the fork", async () => {
        sharedState.forkConfig.committeeBinding.activationHeight = null
        const block = await signedBy(makeBlock("a"), [
            ...committeeSigners.slice(0, 2),
            outsiders[0],
        ])

        expect(await verifyBlock(block)).toEqual({ valid: true })
    })
})

describe("a committee member's signature that cannot count, through the gossip block validator", () => {
    const encode = (block: unknown) => new TextEncoder().encode(JSON.stringify(block))
    const flip = (sig: string) => sig.slice(0, -2) + (sig.slice(-2) === "00" ? "01" : "00")

    const shortOfCommittee = {
        valid: false,
        reason: expect.stringContaining("2 of a bound committee of 4"),
    }

    beforeEach(() => {
        // Not a block this node has stored
        storedChain.getBlockByHash = async () => null
    })

    afterEach(() => {
        chain.staked = null
    })

    it.each([
        ["not hex", "zz"],
        ["an odd number of hex digits", "0e0"],
        ["3 bytes of hex", "0e0e0e"],
        ["65 bytes of hex", "0e".repeat(65)],
    ])("does not count a member whose signature is %s, and the validator ignores the block", async (label, signature) => {
        const block = await signedBy(makeBlock(`malformed ${label}`), committeeSigners.slice(0, 2))
        block.validation_data.signatures[committeeSigners[2].identity] = signature
        const result = await verifyBlock(block)
        expect(result.valid).toBe(false)
        expect(result.reason).toContain("2 of a bound committee of 4")
        expect(result).toEqual(shortOfCommittee)
        expect(await validateBlockMessage(encode(block))).toEqual({ result: "ignore" })
    })

    it("does not count a member whose signature verifies false, and the validator ignores the block", async () => {
        const block = await signedBy(makeBlock("verifies false"), committeeSigners.slice(0, 3))
        const id = committeeSigners[2].identity
        block.validation_data.signatures[id] = flip(block.validation_data.signatures[id])
        expect(await verifyBlock(block)).toEqual(shortOfCommittee)
        expect(await validateBlockMessage(encode(block))).toEqual({ result: "ignore" })
    })

    it("ignores a block short of its quorum whose every signature is well formed and verifies", async () => {
        const block = await signedBy(makeBlock("short"), committeeSigners.slice(0, 2))
        expect(await verifyBlock(block)).toEqual(shortOfCommittee)
        expect(await validateBlockMessage(encode(block))).toEqual({ result: "ignore" })
    })

    it("refuses when the verifier throws, and the validator ignores the block", async () => {
        const block = await signedBy(makeBlock("verifier throws"), committeeSigners.slice(0, 3))
        block.validation_data.signatures[committeeSigners[3].identity] = "0e0e0e"
        const verify = jest.spyOn(validatorPool, "verify").mockImplementation(async () => {
            throw new Error("validator request timed out after 30000ms")
        })
        try {
            const result = await verifyBlock(block)
            expect(result.valid).toBe(false)
            expect(await validateBlockMessage(encode(block))).toEqual({ result: "ignore" })
        } finally {
            verify.mockRestore()
        }
    })

    // Without committeeBinding the pool is the parent's peerlist filtered by
    // this node's live staked set, so two honest nodes can count different
    // signers on one block. One accepts and forwards it; the other must not
    // answer "reject", which would cost the relay its score.
    it.each(["malformed", "verifying false"])(
        "ignores a block with a %s signature by a pool member, which a node whose pool lacks that member accepts",
        async kind => {
            sharedState.forkConfig.committeeBinding.activationHeight = null
            const [a, b, c, d] = committeeSigners
            chain.peerlist = [a, b, c, d].map(s => s.identity)
            const block = await signedBy(makeBlock(`pools differ, ${kind}`), [a, b, d])
            block.validation_data.signatures[c.identity] =
                kind === "malformed" ? "0e0e0e" : flip(await c.sign(block.hash))

            // The relay's view: its staked set holds A, B and D
            chain.staked = [a, b, d].map(s => s.identity)
            resetPoolCache()
            expect(await verifyBlock(block)).toEqual({ valid: true })
            expect((await validateBlockMessage(encode(block))).result).toBe("accept")

            // This node's view: its staked set holds A, B and C
            chain.staked = [a, b, c].map(s => s.identity)
            resetPoolCache()
            expect(await validateBlockMessage(encode(block))).toEqual({ result: "ignore" })
            expect(await verifyBlock(block)).toEqual({
                valid: false,
                reason: "insufficient verified pool signatures: 2 of a pool of 3 (need 3)",
            })
        },
    )
})

describe("verifyBlock with the node's own pool signature", () => {
    it("counts a signature produced by TxValidatorPool.sign", async () => {
        sharedState.shardSize = 7
        chain.peerlist = [...signers.map(s => s.identity), node.identity]
        resetPoolCache()
        const committee = await getBoundCommittee(9)
        expect(committee).toContain(node.identity)

        const others = signers.filter(s => committee.includes(s.identity)).slice(0, 4)
        const block = await signedBy(makeBlock("own"), [node, ...others])
        expect(await verifyBlock(block)).toEqual({ valid: true })

        delete block.validation_data.signatures[node.identity]
        expect((await verifyBlock(block)).valid).toBe(false)
    })
})

describe("the signing halt for our key in another case", () => {
    const upper = (id: string) => "0x" + id.slice(2).toUpperCase()
    // Spellings of `id`, each with one more hex letter upper-cased
    const spellings = (id: string) =>
        [...id.slice(2)].flatMap((c, i) =>
            /[a-f]/.test(c)
                ? ["0x" + id.slice(2, i + 3).toUpperCase() + id.slice(i + 3)]
                : [],
        )
    const flipped = (sig: string) =>
        sig.slice(0, -2) + (sig.slice(-2) === "00" ? "01" : "00")
    let others: Signer[] = []
    // A fifth member, enough with `others` for a quorum without us
    let spare: Signer
    let dir: string

    beforeEach(async () => {
        sharedState.shardSize = 7
        chain.peerlist = [...signers.map(s => s.identity), node.identity]
        resetPoolCache()
        const committee = await getBoundCommittee(9)
        const members = signers.filter(s => committee.includes(s.identity))
        others = members.slice(0, 4)
        spare = members[4]
        dir = fs.mkdtempSync(path.join(os.tmpdir(), "demos-own-key-"))
        sharedState.identityFile = path.join(dir, ".demos_identity")
        sharedState.genesisBlockHash = "genesis-a"
        sharedState.publicKeyHex = node.identity
        sharedState.forkConfig.canonicalSigners.activationHeight = 0
        resetSigningHalt()
        // Our record holds another block of the same round, so a block
        // carrying our signature was signed by a second copy of this key
        recordBlockSignature(sharedState.identityFile, {
            genesisHash: "genesis-a",
            height: 10,
            timestamp: 1500,
            hash: "another",
        })
    })

    afterEach(() => {
        resetSigningHalt()
        sharedState.publicKeyHex = ""
        sharedState.forkConfig.canonicalSigners.activationHeight = null
        fs.rmSync(dir, { recursive: true, force: true })
    })

    // A block whose quorum needs our signature, keyed as `key`
    const signedUnder = async (key: string) => {
        const block = await signedBy(makeBlock("own"), [node, ...others])
        const ours = block.validation_data.signatures[node.identity]
        delete block.validation_data.signatures[node.identity]
        block.validation_data.signatures[key] = ours
        return block
    }

    it("stops signing for our exact key", async () => {
        expect(await verifyBlock(await signedUnder(node.identity))).toEqual({ valid: true })
        expect(signingHaltReason()).toContain("another process")
    })

    it("stops signing for our key written upper-case", async () => {
        expect(await verifyBlock(await signedUnder(upper(node.identity)))).toEqual({ valid: true })
        expect(signingHaltReason()).toContain("another process")
        expect(fs.existsSync(signingHaltMarkerPath(sharedState.identityFile))).toBe(true)
    })

    it("neither counts nor checks that key while the fork is dormant", async () => {
        sharedState.forkConfig.canonicalSigners.activationHeight = null
        expect((await verifyBlock(await signedUnder(upper(node.identity)))).valid).toBe(false)
        expect(signingHaltReason()).toBeNull()
    })

    it("stops signing on the one of many spellings the quorum counted, verifying it once", async () => {
        const [counted, ...rest] = spellings(node.identity)
        expect(rest.length).toBeGreaterThan(8)
        const block = await signedUnder(counted)
        for (const key of rest) {
            block.validation_data.signatures[key] = flipped(block.validation_data.signatures[counted])
        }
        const ours = node.identity.slice(2).toLowerCase()
        const verify = jest.spyOn(validatorPool, "verify")
        try {
            expect(await verifyBlock(block)).toEqual({ valid: true })
            const underOurKey = verify.mock.calls.filter(
                ([req]) => Buffer.from(req.publicKey as Uint8Array).toString("hex") === ours,
            )
            // The quorum tally's one verify, and the own-key check's one
            expect(underOurKey).toHaveLength(2)
        } finally {
            verify.mockRestore()
        }
        expect(signingHaltReason()).toContain("another process")
        expect(fs.existsSync(signingHaltMarkerPath(sharedState.identityFile))).toBe(true)
    })

    it("follows the quorum when a garbage spelling of our key comes first", async () => {
        const [garbage, valid] = spellings(node.identity)
        const block = await signedUnder(garbage)
        const ours = block.validation_data.signatures[garbage]
        block.validation_data.signatures[garbage] = flipped(ours)
        block.validation_data.signatures[valid] = ours
        // Only the first spelling is tried, so our identity does not count
        const short = await verifyBlock(block)
        expect(short.valid).toBe(false)
        expect(short.reason).toContain("4 of a bound committee of 7")

        block.validation_data.signatures[spare.identity] = await spare.sign(block.hash)
        expect(await verifyBlock(block)).toEqual({ valid: true })
        expect(signingHaltReason()).toBeNull()
    })

    it("stops signing on the counted spelling when the exact key after it is garbage", async () => {
        const block = await signedUnder(upper(node.identity))
        block.validation_data.signatures[node.identity] = flipped(
            block.validation_data.signatures[upper(node.identity)],
        )
        expect(await verifyBlock(block)).toEqual({ valid: true })
        expect(signingHaltReason()).toContain("another process")
    })
})

describe("two blocks at one height from disjoint signer groups", () => {
    // shardSize 10 needs 7; a pool of 14 holds two disjoint groups of 7.
    let groupA: Signer[] = []
    let groupB: Signer[] = []

    beforeEach(async () => {
        sharedState.shardSize = 10
        chain.peerlist = allSigners.map(s => s.identity)
        resetPoolCache()
        const bound = await getBoundCommittee(9)
        const inCommittee = allSigners.filter(s => bound.includes(s.identity))
        const outside = allSigners.filter(s => !bound.includes(s.identity))
        groupA = inCommittee.slice(0, 7)
        groupB = [...inCommittee.slice(7), ...outside]
        expect(groupB).toHaveLength(7)
    })

    it("are both accepted before the fork", async () => {
        sharedState.forkConfig.committeeBinding.activationHeight = null
        const blockA = await signedBy(makeBlock("A"), groupA)
        const blockB = await signedBy(makeBlock("B"), groupB)

        expect(blockA.hash).not.toBe(blockB.hash)
        expect(await verifyBlock(blockA)).toEqual({ valid: true })
        expect(await verifyBlock(blockB)).toEqual({ valid: true })
    })

    it("are not both accepted under committeeBinding", async () => {
        const blockA = await signedBy(makeBlock("A"), groupA)
        const blockB = await signedBy(makeBlock("B"), groupB)

        expect(await verifyBlock(blockA)).toEqual({ valid: true })
        const verdictB = await verifyBlock(blockB)
        expect(verdictB.valid).toBe(false)
        expect(verdictB.reason).toContain("3 of a bound committee of 10 (need 7)")
    })

    it("never accepts both halves of a 7 + 7 split of the pool", async () => {
        // Every pool member signs both blocks once; each split then picks
        // its side's genuine signatures, so the splits run on real ed25519
        // without re-signing. The stubbed-signature safety suite covers all
        // 3432 splits; a real verification costs tens of milliseconds, so
        // this checks every 24th split in enumeration order.
        const signedA = await signedBy(makeBlock("A"), allSigners)
        const signedB = await signedBy(makeBlock("B"), allSigners)
        const bound = new Set(await getBoundCommittee(9))
        const withSigners = (signed: any, group: Signer[]) => ({
            ...signed,
            validation_data: {
                signatures: Object.fromEntries(
                    group.map(s => [s.identity, signed.validation_data.signatures[s.identity]]),
                ),
            },
        })
        const boundIn = (group: Signer[]) => group.filter(s => bound.has(s.identity)).length

        const splits: number[][] = []
        const visit = (start: number, picked: number[]) => {
            if (picked.length === 7) {
                splits.push(picked)
                return
            }
            for (let i = start; i <= allSigners.length - (7 - picked.length); i++) {
                visit(i + 1, [...picked, i])
            }
        }
        visit(0, [])
        expect(splits).toHaveLength(3432)

        let accepted = 0
        let rejectedBoth = 0
        for (let k = 0; k < splits.length; k += 24) {
            const sideA = splits[k].map(i => allSigners[i])
            const sideB = allSigners.filter((_, i) => !splits[k].includes(i))
            const a = (await verifyBlock(withSigners(signedA, sideA))).valid
            const b = (await verifyBlock(withSigners(signedB, sideB))).valid
            expect([a, b]).not.toEqual([true, true])
            // Only a side holding 7 of the 10 bound members is accepted
            expect(a).toBe(boundIn(sideA) >= 7)
            expect(b).toBe(boundIn(sideB) >= 7)
            if (a || b) accepted++
            else rejectedBoth++
        }
        expect(accepted).toBeGreaterThan(0)
        expect(rejectedBoth).toBeGreaterThan(0)
    }, 60_000)
})

