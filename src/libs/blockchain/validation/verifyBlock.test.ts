import {
    __resetVerifiedCopies,
    checkKnownBlockOwnSignature,
    checkTimestampAgainstParent,
    checkTimestampNotAhead,
    verifyBlock,
    verifyBlockCertificate,
    withCountedSignatures,
} from "./verifyBlock"
import { getSharedState } from "src/utilities/sharedState"
import Chain from "../chain"

const A = "aa".repeat(32)
const B = "bb".repeat(32)
const C = "cc".repeat(32)
const D = "dd".repeat(32)
const OUTSIDER = "ee".repeat(32)
// Stand-in signatures of the 64 bytes an ed25519 signature has: the verify
// stand-in below decides which verify, by key
const standIn = (byte: number) => byte.toString(16).padStart(2, "0").repeat(64)
const S1 = standIn(1)
const S2 = standIn(2)
const S3 = standIn(3)
const S4 = standIn(4)
// A signature that does not verify under any key
const FORGED = "0bad".repeat(32)
// A signature whose verify throws: the verifier failed here
const THROWS = "0e".repeat(64)

let pool: string[] | Error = []
let committee: string[] | Error = []
let networkNow = 2000
let verifyingSigners: Set<string> = new Set()
// The key of every signature verify, in call order
let verifiedKeys: string[] = []
let storedGenesisHash: string | null = null

jest.mock("src/utilities/logger", () => ({
    __esModule: true,
    default: {
        debug: jest.fn(),
        info: jest.fn(),
        warning: jest.fn(),
        error: jest.fn(),
        only: jest.fn(),
    },
}))

jest.mock("src/utilities/sharedState", () => ({
    getSharedState: {
        signingAlgorithm: "ed25519",
        publicKeyHex: "aa".repeat(32),
        shardSize: 4,
        forkConfig: {
            quorumParity: { activationHeight: null },
            committeeBinding: { activationHeight: null },
            canonicalSigners: { activationHeight: null },
        },
        getBlockTimestampMinDelta: () => 1,
        getBlockTimestampTolerance: () => 60,
    },
}))

jest.mock("src/libs/utils/calibrateTime", () => ({
    getNetworkTimestamp: () => networkNow,
}))

// The shared jest mock of the SDK decodes any string, dropping what is not
// hex; the SDK's own hexToUint8Array throws on it. The SDK is ESM-only and
// does not load under jest, so this decoder applies the SDK's checks: an odd
// number of digits or a non-hex digit throws, after an optional "0x".
jest.mock("@kynesyslabs/demosdk/encryption", () => ({
    ...jest.requireActual("@kynesyslabs/demosdk/encryption"),
    hexToUint8Array: (hex: string) => {
        const digits = hex.startsWith("0x") ? hex.slice(2) : hex
        if (digits.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(digits)) {
            throw new Error("Invalid hex string")
        }
        return new Uint8Array(Buffer.from(digits, "hex"))
    },
}))

jest.mock("@/forks", () => ({
    serializeBlockContent: () => "serialized-content",
}))

jest.mock("src/libs/crypto/hashing", () => ({
    __esModule: true,
    // Block content hashes to the fixtures' fixed hash; a certificate keeps
    // its own digest, so the verified-copy cache sees real certificate edits.
    default: {
        sha256: (input: string) =>
            input.startsWith('{"signatures"') || input === "null" ? `cert:${input}` : "valid-hash",
    },
}))

jest.mock("../chain", () => ({
    __esModule: true,
    default: {
        getGenesisBlockHash: jest.fn(async () => storedGenesisHash),
        getBlockByNumber: jest.fn(async (n: number) => ({
            number: n,
            hash: `hash-${n}`,
            content: { timestamp: 1000 },
        })),
    },
}))

jest.mock("src/libs/consensus/v2/routines/getShard", () => ({
    __esModule: true,
    getEligiblePool: async () => {
        if (pool instanceof Error) throw pool
        return pool
    },
    getBoundCommittee: async () => {
        if (committee instanceof Error) throw committee
        return committee
    },
}))

jest.mock("src/libs/debug/nonceTrace", () => ({
    __esModule: true,
    debugAssertionsEnabled: () => false,
}))

jest.mock("./txValidatorPool", () => ({
    __esModule: true,
    default: {
        getInstance: () => ({
            verify: async ({
                publicKey,
                signature,
            }: {
                publicKey: Uint8Array
                signature: Uint8Array
            }) => {
                const hex = Buffer.from(publicKey).toString("hex")
                verifiedKeys.push(hex)
                if (Buffer.from(signature).toString("hex") === FORGED) {
                    return false
                }
                if (Buffer.from(signature).toString("hex") === THROWS) {
                    throw new Error("bad signature length")
                }
                return verifyingSigners.has(hex)
            },
        }),
    },
}))

// The per-transaction re-check has its own suite; here only its wiring into
// verifyBlock matters, and the real module pulls the ESM-only SDK crypto.
const verifyBlockTxSignatures = jest.fn(
    async (): Promise<{ valid: boolean; reason?: string }> => ({ valid: true }),
)
jest.mock("./verifyBlockTxSignatures", () => ({
    __esModule: true,
    verifyBlockTxSignatures: (...args: unknown[]) =>
        (verifyBlockTxSignatures as any)(...args),
}))

const checkOwnSignature = jest.fn()
jest.mock("src/libs/identity/foreignSignature", () => ({
    __esModule: true,
    checkOwnSignature: (...args: unknown[]) =>
        (checkOwnSignature as any)(...args),
}))

function makeBlock(overrides: Record<string, any> = {}) {
    return {
        number: 10,
        hash: "valid-hash",
        proposer: A,
        next_proposer: B,
        status: "confirmed",
        content: {
            previousHash: "hash-9",
            timestamp: 1500,
            ...(overrides.content ?? {}),
        },
        validation_data: overrides.validation_data ?? {
            signatures: { [A]: S1, [B]: S2, [C]: S3 },
        },
        ...Object.fromEntries(
            Object.entries(overrides).filter(
                ([k]) => !["content", "validation_data"].includes(k),
            ),
        ),
    } as any
}

beforeEach(() => {
    __resetVerifiedCopies()
    checkOwnSignature.mockClear()
    verifyBlockTxSignatures.mockClear()
    verifyBlockTxSignatures.mockImplementation(async () => ({ valid: true }))
    storedGenesisHash = null
    pool = [A, B, C, D]
    networkNow = 2000
    verifyingSigners = new Set([A, B, C, D])
    verifiedKeys = []
    getSharedState.forkConfig.quorumParity.activationHeight = null
    getSharedState.forkConfig.committeeBinding.activationHeight = null
    getSharedState.forkConfig.canonicalSigners.activationHeight = null
    committee = [A, B, C, D]
})

describe("verifyBlock verified-copy cache", () => {
    it("does not verify the same copy's signatures twice", async () => {
        expect((await verifyBlock(makeBlock())).valid).toBe(true)
        const first = verifiedKeys.length
        expect(first).toBeGreaterThan(0)
        expect((await verifyBlock(makeBlock())).valid).toBe(true)
        expect(verifiedKeys.length).toBe(first)
    })

    it("verifies again when the certificate changed", async () => {
        expect((await verifyBlock(makeBlock())).valid).toBe(true)
        const first = verifiedKeys.length
        const block = makeBlock()
        delete block.validation_data.signatures[C]
        delete block.validation_data.signatures[D]
        expect((await verifyBlock(block)).valid).toBe(false)
        expect(verifiedKeys.length).toBeGreaterThan(first)
    })

    it("still checks the stored parent after a cached verdict", async () => {
        expect((await verifyBlock(makeBlock())).valid).toBe(true)
        const getBlockByNumber = (Chain as any).getBlockByNumber as jest.Mock
        getBlockByNumber.mockImplementationOnce(async (n: number) => ({
            number: n,
            hash: "another-parent",
            content: { timestamp: 1000 },
        }))
        const result = await verifyBlock(makeBlock())
        expect(result.valid).toBe(false)
        expect(result.reason).toContain("last block hash mismatch")
    })

    it("refuses a cached copy whose parent is gone", async () => {
        expect((await verifyBlock(makeBlock())).valid).toBe(true)
        const getBlockByNumber = (Chain as any).getBlockByNumber as jest.Mock
        getBlockByNumber.mockImplementationOnce(async () => null)
        const result = await verifyBlock(makeBlock())
        expect(result.valid).toBe(false)
        expect(result.reason).toContain("previous block 9 not found")
    })
})

describe("verifyBlock", () => {
    it("accepts a block signed by 2/3+1 of the eligible pool", async () => {
        const result = await verifyBlock(makeBlock())
        expect(result.valid).toBe(true)
    })

    it("does not count signatures from outside the pool", async () => {
        const block = makeBlock({
            validation_data: {
                signatures: { [A]: S1, [B]: S2, [OUTSIDER]: S3 },
            },
        })
        verifyingSigners = new Set([A, B, OUTSIDER])
        const result = await verifyBlock(block)
        expect(result.valid).toBe(false)
        expect(result.reason).toContain("insufficient verified pool")
    })

    it("rejects the block with the original reason when the pool cannot be resolved", async () => {
        pool = new Error("block 9 not found")
        const result = await verifyBlock(makeBlock())
        expect(result).toEqual({
            valid: false,
            reason: "could not resolve eligible signer pool: block 9 not found",
        })
    })

    it("rejects a back-dated block", async () => {
        const block = makeBlock({ content: { timestamp: 900 } })
        const result = await verifyBlock(block)
        expect(result.valid).toBe(false)
        expect(result.reason).toContain("not after parent timestamp")
    })

    it("rejects a block equal to its parent's timestamp", async () => {
        const block = makeBlock({ content: { timestamp: 1000 } })
        const result = await verifyBlock(block)
        expect(result.valid).toBe(false)
    })

    it("rejects a future-dated block beyond tolerance", async () => {
        const block = makeBlock({ content: { timestamp: 2100 } })
        const result = await verifyBlock(block)
        expect(result.valid).toBe(false)
        expect(result.reason).toContain("in the verifier's future")
    })

    it("accepts a block forged long after its parent", async () => {
        networkNow = 1000 + 3600
        const block = makeBlock({ content: { timestamp: 1000 + 3600 } })
        const result = await verifyBlock(block)
        expect(result.valid).toBe(true)
    })

    it("pre-fork: counts quorum against min(shardSize, pool size)", async () => {
        pool = [A, B, C]
        const block = makeBlock({
            validation_data: {
                signatures: { [A]: S1, [B]: S2, [C]: S3 },
            },
        })
        const result = await verifyBlock(block)
        expect(result.valid).toBe(true)
    })

    it("pre-fork: accepts a small network reaching quorum of its pool", async () => {
        pool = [A, B]
        const block = makeBlock({
            validation_data: { signatures: { [A]: S1, [B]: S2 } },
        })
        const result = await verifyBlock(block)
        expect(result.valid).toBe(true)
    })

    it("rejects when the eligible pool is empty", async () => {
        pool = []
        const result = await verifyBlock(makeBlock())
        expect(result.valid).toBe(false)
        expect(result.reason).toContain("eligible signer pool is empty")
    })

    it("rejects when quorum is not met", async () => {
        const block = makeBlock({
            validation_data: { signatures: { [A]: S1, [B]: S2 } },
        })
        const result = await verifyBlock(block)
        expect(result.valid).toBe(false)
    })

    it("rejects a block whose hash does not match its content", async () => {
        const block = makeBlock({ hash: "tampered-hash" })
        const result = await verifyBlock(block)
        expect(result.valid).toBe(false)
        expect(result.reason).toContain("hash mismatch")
    })

    // Outside the hash, so only this check stands between them and the
    // block insert, which Postgres would fail on every node that took it.
    for (const [column, value] of [
        ["proposer", A + "\u0000"],
        ["next_proposer", "\u0000"],
        ["proposer", A + "\ud800"],
        ["status", "confirmed\u0000"],
        ["proposer", [A + "\u0000"]],
        ["next_proposer", null],
    ] as const) {
        it(`rejects a served block whose ${column} Postgres cannot store: ${JSON.stringify(value)}`, async () => {
            const result = await verifyBlock(makeBlock({ [column]: value }))
            expect(result.valid).toBe(false)
            expect(result.reason).toContain(`Block ${column}`)
        })
    }

    it("rejects a block carrying finality commitments before the fork", async () => {
        const block = makeBlock({ content: { number: 10 } })
        const result = await verifyBlock(block)
        expect(result.valid).toBe(false)
        expect(result.reason).toContain("before finalityProofs")
    })

    it("checks signature quorum before verifying finality commitments", async () => {
        const block = makeBlock({
            content: { number: 10 },
            validation_data: { signatures: {} },
        })
        const result = await verifyBlock(block)
        expect(result.valid).toBe(false)
        expect(result.reason).toContain("insufficient verified pool")
    })

    it("accepts genesis without signatures when no genesis is stored yet", async () => {
        const result = await verifyBlock(makeBlock({ number: 0 }))
        expect(result.valid).toBe(true)
    })

    it("accepts block 0 when it matches the stored genesis", async () => {
        storedGenesisHash = "valid-hash"
        const result = await verifyBlock(makeBlock({ number: 0 }))
        expect(result.valid).toBe(true)
    })

    it("rejects a block 0 that differs from the stored genesis", async () => {
        storedGenesisHash = "stored-genesis-hash"
        const result = await verifyBlock(makeBlock({ number: 0 }))
        expect(result.valid).toBe(false)
        expect(result.reason).toContain("stored genesis")
    })

    // The content of every block here hashes to "valid-hash" (see the mocks).
    it("rejects a block 0 that claims the stored genesis hash over other content", async () => {
        storedGenesisHash = "stored-genesis-hash"
        const result = await verifyBlock(
            makeBlock({ number: 0, hash: "stored-genesis-hash" }),
        )
        expect(result.valid).toBe(false)
        expect(result.reason).toBe(
            "block hash mismatch: claimed stored-genesis-hash, recomputed valid-hash",
        )
    })

    it("rejects a block 0 whose content does not hash to its hash when no genesis is stored yet", async () => {
        const result = await verifyBlock(
            makeBlock({ number: 0, hash: "forged-hash" }),
        )
        expect(result.valid).toBe(false)
        expect(result.reason).toBe(
            "block hash mismatch: claimed forged-hash, recomputed valid-hash",
        )
    })

    it("does not re-check transactions when none are supplied", async () => {
        const result = await verifyBlock(makeBlock())
        expect(result.valid).toBe(true)
        expect(verifyBlockTxSignatures).not.toHaveBeenCalled()
    })

    it("re-checks supplied transactions once the quorum holds", async () => {
        const block = makeBlock()
        const txs = [{ hash: "tx-1" }] as any
        const result = await verifyBlock(block, txs)
        expect(result.valid).toBe(true)
        expect(verifyBlockTxSignatures).toHaveBeenCalledTimes(1)
        expect(verifyBlockTxSignatures).toHaveBeenCalledWith(block, txs)
    })

    it("re-checks an empty transaction list", async () => {
        const block = makeBlock()
        await verifyBlock(block, [])
        expect(verifyBlockTxSignatures).toHaveBeenCalledWith(block, [])
    })

    it("rejects the block when a transaction signature fails", async () => {
        verifyBlockTxSignatures.mockImplementation(async () => ({
            valid: false,
            reason: "tx tx-1: bad signature",
        }))
        const result = await verifyBlock(makeBlock(), [{ hash: "tx-1" }] as any)
        expect(result.valid).toBe(false)
        expect(result.reason).toContain("bad signature")
    })

    it("skips the transaction re-check when the quorum fails", async () => {
        const block = makeBlock({
            validation_data: { signatures: { [A]: S1, [B]: S2 } },
        })
        const result = await verifyBlock(block, [{ hash: "tx-1" }] as any)
        expect(result.valid).toBe(false)
        expect(verifyBlockTxSignatures).not.toHaveBeenCalled()
    })

    describe("own-key self-check", () => {
        it("checks a known block only when our certificate entry verifies", async () => {
            const block = makeBlock()
            await checkKnownBlockOwnSignature(block)
            expect(checkOwnSignature).toHaveBeenCalledWith({
                number: 10, hash: "valid-hash", timestamp: 1500,
            })
            checkOwnSignature.mockClear()
            verifyingSigners.delete(A)
            await checkKnownBlockOwnSignature(block)
            expect(checkOwnSignature).not.toHaveBeenCalled()
        })

        it("checks an accepted block that carries our verified signature", async () => {
            await verifyBlock(makeBlock())
            expect(checkOwnSignature).toHaveBeenCalledWith({
                number: 10,
                hash: "valid-hash",
                timestamp: 1500,
            })
        })

        it("skips blocks without our signature", async () => {
            const block = makeBlock({
                validation_data: {
                    signatures: { [B]: S2, [C]: S3, [D]: S4 },
                },
            })
            expect((await verifyBlock(block)).valid).toBe(true)
            expect(checkOwnSignature).not.toHaveBeenCalled()
        })

        it("skips our signature when it does not verify", async () => {
            verifyingSigners = new Set([B, C, D])
            const block = makeBlock({
                validation_data: {
                    signatures: { [A]: S1, [B]: S2, [C]: S3, [D]: S4 },
                },
            })
            expect((await verifyBlock(block)).valid).toBe(true)
            expect(checkOwnSignature).not.toHaveBeenCalled()
        })

        it("skips a block without quorum", async () => {
            const block = makeBlock({
                validation_data: { signatures: { [A]: S1, [B]: S2 } },
            })
            expect((await verifyBlock(block)).valid).toBe(false)
            expect(checkOwnSignature).not.toHaveBeenCalled()
        })
    })

    describe("own-key self-check under canonicalSigners", () => {
        const ownCheck = { number: 10, hash: "valid-hash", timestamp: 1500 }
        const signed = (signatures: Record<string, string>) =>
            makeBlock({ validation_data: { signatures } })
        // Twenty spellings of A, each with one more letter upper-cased
        const spellingsOfA = Array.from(
            { length: 20 },
            (_, i) => A.slice(0, i + 1).toUpperCase() + A.slice(i + 1),
        )
        const verifiesOfA = () => verifiedKeys.filter(key => key === A).length

        beforeEach(() => {
            getSharedState.forkConfig.canonicalSigners.activationHeight = 0
        })

        it("checks our key written upper-case when it supplies the quorum", async () => {
            const block = signed({ [A.toUpperCase()]: S1, [B]: S2, [C]: S3 })
            expect((await verifyBlock(block)).valid).toBe(true)
            expect(checkOwnSignature).toHaveBeenCalledWith(ownCheck)
        })

        it("checks the one spelling the quorum counted among many, with one verify", async () => {
            const block = signed({
                ...Object.fromEntries(
                    spellingsOfA.map((key, i) => [key, i === 0 ? S1 : FORGED]),
                ),
                [B]: S2,
                [C]: S3,
            })
            expect((await verifyBlock(block)).valid).toBe(true)
            expect(checkOwnSignature).toHaveBeenCalledTimes(1)
            expect(checkOwnSignature).toHaveBeenCalledWith(ownCheck)
            // The quorum tally's one verify, and the own-key check's one
            expect(verifiesOfA()).toBe(2)
        })

        it("verifies none of the spellings the quorum skipped", async () => {
            const block = signed({
                ...Object.fromEntries(
                    spellingsOfA.map((key, i) => [key, i < 19 ? FORGED : S1]),
                ),
                [B]: S2,
                [C]: S3,
                [D]: S4,
            })
            expect((await verifyBlock(block)).valid).toBe(true)
            expect(checkOwnSignature).not.toHaveBeenCalled()
            // The quorum tally tried the first spelling; the exact key is absent
            expect(verifiesOfA()).toBe(1)
        })

        it("does not check a later spelling the quorum did not count", async () => {
            const block = signed({
                [A]: FORGED,
                [A.toUpperCase()]: S1,
                [B]: S2,
                [C]: S3,
            })
            // Our first spelling does not verify, so our identity does not count
            expect((await verifyBlock(block)).valid).toBe(false)

            block.validation_data.signatures[D] = S4
            expect((await verifyBlock(block)).valid).toBe(true)
            expect(checkOwnSignature).not.toHaveBeenCalled()
        })

        it("checks the counted spelling, not the garbage exact key after it", async () => {
            const block = signed({
                [A.toUpperCase()]: S1,
                [A]: FORGED,
                [B]: S2,
                [C]: S3,
            })
            // Valid only because our upper-case spelling counted
            expect((await verifyBlock(block)).valid).toBe(true)
            expect(checkOwnSignature).toHaveBeenCalledWith(ownCheck)
        })

        it("checks the exact key when the other spelling's signature does not verify", async () => {
            const block = signed({
                [A.toUpperCase()]: FORGED,
                [A]: S1,
                [B]: S2,
                [C]: S3,
                [D]: S4,
            })
            expect((await verifyBlock(block)).valid).toBe(true)
            expect(checkOwnSignature).toHaveBeenCalledWith(ownCheck)
        })

        it("checks a block once when both spellings verify", async () => {
            const block = signed({
                [A]: S1,
                [A.toUpperCase()]: S1,
                [B]: S2,
                [C]: S3,
            })
            expect((await verifyBlock(block)).valid).toBe(true)
            expect(checkOwnSignature).toHaveBeenCalledTimes(1)
        })

        it("skips every spelling of our key whose signature does not verify", async () => {
            const block = signed({
                [A]: FORGED,
                [A.toUpperCase()]: FORGED,
                [B]: S2,
                [C]: S3,
                [D]: S4,
            })
            expect((await verifyBlock(block)).valid).toBe(true)
            expect(checkOwnSignature).not.toHaveBeenCalled()
        })

        it("looks only at the exact key while the fork is dormant", async () => {
            getSharedState.forkConfig.canonicalSigners.activationHeight = null
            const block = signed({
                [A.toUpperCase()]: S1,
                [B]: S2,
                [C]: S3,
                [D]: S4,
            })
            expect((await verifyBlock(block)).valid).toBe(true)
            expect(checkOwnSignature).not.toHaveBeenCalled()

            delete block.validation_data.signatures[D]
            expect((await verifyBlock(block)).valid).toBe(false)
            expect(checkOwnSignature).not.toHaveBeenCalled()
        })

        it("accepts a block before our keypair is loaded", async () => {
            const state = getSharedState as { publicKeyHex: string | null }
            state.publicKeyHex = null
            try {
                const block = signed({ [A]: S1, [B]: S2, [C]: S3 })
                expect((await verifyBlock(block)).valid).toBe(true)
                expect(checkOwnSignature).not.toHaveBeenCalled()
            } finally {
                state.publicKeyHex = A
            }
        })

        describe("on a known block", () => {
            it("checks the spelling the quorum would count, verifying only our key", async () => {
                const block = signed({ [A.toUpperCase()]: S1, [A]: FORGED, [B]: S2 })
                await checkKnownBlockOwnSignature(block)
                expect(checkOwnSignature).toHaveBeenCalledWith(ownCheck)
                expect(verifiedKeys.every(key => key === A)).toBe(true)
            })

            it("checks the first of many spellings with one verify for the tally", async () => {
                const block = signed(
                    Object.fromEntries(
                        spellingsOfA.map((key, i) => [key, i === 0 ? S1 : FORGED]),
                    ),
                )
                await checkKnownBlockOwnSignature(block)
                expect(checkOwnSignature).toHaveBeenCalledTimes(1)
                expect(verifiesOfA()).toBe(2)
            })

            it("does not check a later spelling the quorum would not count", async () => {
                const block = signed({ [A]: FORGED, [A.toUpperCase()]: S1 })
                await checkKnownBlockOwnSignature(block)
                expect(checkOwnSignature).not.toHaveBeenCalled()
            })

            it("looks at the exact key only when we are outside the signer pool", async () => {
                pool = [B, C, D]
                await checkKnownBlockOwnSignature(signed({ [A.toUpperCase()]: S1 }))
                expect(checkOwnSignature).not.toHaveBeenCalled()
                await checkKnownBlockOwnSignature(signed({ [A]: S1 }))
                expect(checkOwnSignature).toHaveBeenCalledWith(ownCheck)
            })

            it("reads no signer pool for a copy without our key", async () => {
                pool = new Error("pool read")
                await checkKnownBlockOwnSignature(signed({ [B]: S2, [C]: S3 }))
                expect(checkOwnSignature).not.toHaveBeenCalled()
                expect(verifiedKeys).toEqual([])
            })
        })

        it("looks only at blocks from the activation height on", async () => {
            getSharedState.forkConfig.canonicalSigners.activationHeight = 11
            const block = signed({
                [A.toUpperCase()]: S1,
                [B]: S2,
                [C]: S3,
                [D]: S4,
            })
            expect((await verifyBlock(block)).valid).toBe(true)
            expect(checkOwnSignature).not.toHaveBeenCalled()
        })
    })
})

// Which signers a refusal counted depends on this node's pool, so a refusal
// carries only `valid` and `reason`: nothing a caller could hold a peer to.
describe("signatures that cannot count", () => {
    const signed = (signatures: Record<string, string>) =>
        makeBlock({ validation_data: { signatures } })
    const shortOfQuorum = {
        valid: false,
        reason: expect.stringContaining("insufficient verified pool signatures"),
    }

    it("does not count a signer whose signature verifies false, and the refusal is valid and reason alone", async () => {
        const result = await verifyBlock(signed({ [A]: S1, [B]: S2, [C]: FORGED }))
        expect(result.valid).toBe(false)
        expect(result.reason).toContain("insufficient verified pool signatures")
        expect(Object.keys(result).sort()).toEqual(["reason", "valid"])
    })

    it.each([
        ["not hex", "zz"],
        ["an odd number of hex digits", "0e0"],
        ["not a string", 7],
    ])("does not count a signer whose signature is %s, without a verify", async (_, value) => {
        const result = await verifyBlock(signed({ [A]: S1, [B]: S2, [C]: value as string }))
        expect(result.valid).toBe(false)
        expect(result.reason).toContain("insufficient verified pool signatures")
        expect(Object.keys(result).sort()).toEqual(["reason", "valid"])
        expect(verifiedKeys).not.toContain(C)
    })

    it.each([
        ["3 bytes", "0e0e0e"],
        ["empty", ""],
        ["65 bytes", S3 + "03"],
    ])("does not count a signer whose signature is hex of a length no ed25519 signature has (%s), without a verify", async (_, value) => {
        const result = await verifyBlock(signed({ [A]: S1, [B]: S2, [C]: value }))
        expect(result.valid).toBe(false)
        expect(result).toEqual(shortOfQuorum)
        expect(verifiedKeys).not.toContain(C)
    })

    it("counts neither a malformed signature nor one that verifies false beside it", async () => {
        const result = await verifyBlock(signed({ [A]: S1, [B]: "zz", [C]: FORGED }))
        expect(result.valid).toBe(false)
        expect(result).toEqual(shortOfQuorum)
    })

    it("refuses when a verify threw beside a malformed signature", async () => {
        const result = await verifyBlock(signed({ [A]: S1, [B]: THROWS, [C]: "0e0e0e" }))
        expect(result.valid).toBe(false)
        expect(result).toEqual(shortOfQuorum)
    })

    it("stores a quorum beside a malformed signature without it", async () => {
        const stored = await withCountedSignatures(
            signed({ [A]: S1, [B]: S2, [C]: S3, [D]: "0e0e0e" }),
        )
        expect(stored.validation_data.signatures).toEqual({ [A]: S1, [B]: S2, [C]: S3 })
    })

    it("does not verify a key outside the pool", async () => {
        const result = await verifyBlock(signed({ [A]: S1, [B]: S2, [OUTSIDER]: FORGED }))
        expect(result.valid).toBe(false)
        expect(result).toEqual(shortOfQuorum)
        expect(verifiedKeys).not.toContain(OUTSIDER)
    })

    it("refuses when a verify threw, which can be this node's failure", async () => {
        const result = await verifyBlock(signed({ [A]: S1, [B]: THROWS, [C]: FORGED }))
        expect(result.valid).toBe(false)
        expect(result).toEqual(shortOfQuorum)
    })

    it("refuses a shortfall in which every signature is well formed and verifies", async () => {
        const result = await verifyBlock(signed({ [A]: S1, [B]: S2 }))
        expect(result.valid).toBe(false)
        expect(result).toEqual(shortOfQuorum)
    })

    it("accepts a block whose quorum holds beside a signature that verifies false", async () => {
        const result = await verifyBlock(signed({ [A]: S1, [B]: S2, [C]: S3, [D]: FORGED }))
        expect(result).toEqual({ valid: true })
    })

    it("verifies no signer on a refusal before the signers are counted", async () => {
        const block = signed({ [A]: S1, [B]: FORGED, [C]: FORGED })
        block.content.timestamp = 900
        const result = await verifyBlock(block)
        expect(result.valid).toBe(false)
        expect(Object.keys(result).sort()).toEqual(["reason", "valid"])
        expect(verifiedKeys).toEqual([])
    })

    it("under canonicalSigners verifies only the first spelling, and skips the rest", async () => {
        getSharedState.forkConfig.canonicalSigners.activationHeight = 0
        const result = await verifyBlock(
            signed({ [A]: S1, [B]: S2, [C.toUpperCase()]: FORGED, [C]: S3 }),
        )
        expect(result.valid).toBe(false)
        expect(result).toEqual(shortOfQuorum)
        expect(verifiedKeys.filter(key => key === C)).toHaveLength(1)
    })
})

describe("verifyBlock under quorumParity", () => {
    const twoOfTwo = () =>
        makeBlock({ validation_data: { signatures: { [A]: S1, [B]: S2 } } })

    it("rejects two signatures from a pool of two at shardSize 4", async () => {
        getSharedState.forkConfig.quorumParity.activationHeight = 0
        pool = [A, B]
        const result = await verifyBlock(twoOfTwo())
        expect(result.valid).toBe(false)
        expect(result.reason).toContain("need 3")
    })

    it("accepts three signatures, the producer's bar at shardSize 4", async () => {
        getSharedState.forkConfig.quorumParity.activationHeight = 0
        pool = [A, B, C]
        const result = await verifyBlock(makeBlock())
        expect(result.valid).toBe(true)
    })

    it("keeps the pool-relative rule below the activation height", async () => {
        getSharedState.forkConfig.quorumParity.activationHeight = 11
        pool = [A, B]
        const result = await verifyBlock(twoOfTwo())
        expect(result.valid).toBe(true)
    })

    it("applies from the activation height itself", async () => {
        getSharedState.forkConfig.quorumParity.activationHeight = 10
        pool = [A, B]
        const result = await verifyBlock(twoOfTwo())
        expect(result.valid).toBe(false)
    })
})

describe("verifyBlock under committeeBinding", () => {
    beforeEach(() => {
        getSharedState.forkConfig.committeeBinding.activationHeight = 0
    })

    it("accepts 2/3 + 1 of shardSize signed by bound committee members", async () => {
        const result = await verifyBlock(makeBlock())
        expect(result.valid).toBe(true)
    })

    it("does not count a pool member outside the bound committee", async () => {
        pool = [A, B, C, D]
        committee = [A, B, D]
        const result = await verifyBlock(makeBlock())
        expect(result.valid).toBe(false)
        expect(result.reason).toContain(
            "insufficient verified committee signatures: 2 of a bound committee of 3 (need 3)",
        )
    })

    it("keeps the bar at shardSize when the committee is smaller", async () => {
        committee = [A, B]
        const result = await verifyBlock(
            makeBlock({ validation_data: { signatures: { [A]: S1, [B]: S2 } } }),
        )
        expect(result.valid).toBe(false)
        expect(result.reason).toContain("need 3")
    })

    it("rejects the block when the committee cannot be resolved", async () => {
        committee = new Error("block 9 not found")
        const result = await verifyBlock(makeBlock())
        expect(result.valid).toBe(false)
        expect(result.reason).toBe("could not resolve bound committee: block 9 not found")
    })

    it("rejects the block when the committee is empty", async () => {
        committee = []
        const result = await verifyBlock(makeBlock())
        expect(result.valid).toBe(false)
        expect(result.reason).toBe("bound committee is empty")
    })

    it("counts pool signers below the activation height", async () => {
        getSharedState.forkConfig.committeeBinding.activationHeight = 11
        committee = [A, B, D]
        const result = await verifyBlock(makeBlock())
        expect(result.valid).toBe(true)
    })
})

describe("whole-second block timestamps", () => {
    const fractional = () => makeBlock({ content: { timestamp: 1500.5 } })

    it("accepts a fractional timestamp before committeeBinding", async () => {
        const result = await verifyBlock(fractional())
        expect(result.valid).toBe(true)
    })

    it("rejects a fractional timestamp under committeeBinding", async () => {
        getSharedState.forkConfig.committeeBinding.activationHeight = 0
        const result = await verifyBlock(fractional())
        expect(result).toEqual({
            valid: false,
            reason: "block timestamp 1500.5 is not a whole number of seconds",
        })
    })

    it("applies from the activation height itself, not below it", async () => {
        getSharedState.forkConfig.committeeBinding.activationHeight = 11
        expect((await verifyBlock(fractional())).valid).toBe(true)
        getSharedState.forkConfig.committeeBinding.activationHeight = 10
        expect((await verifyBlock(fractional())).valid).toBe(false)
    })

    it("is part of the parent check the proposeBlockHash handler shares", () => {
        getSharedState.forkConfig.committeeBinding.activationHeight = 0
        expect(checkTimestampAgainstParent(1500.5, 1000, 10).valid).toBe(false)
        expect(checkTimestampAgainstParent(1500, 1000, 10).valid).toBe(true)
        getSharedState.forkConfig.committeeBinding.activationHeight = null
        expect(checkTimestampAgainstParent(1500.5, 1000, 10).valid).toBe(true)
    })
})

describe("checkTimestampNotAhead", () => {
    it("accepts a timestamp up to the tolerance ahead of the given clock", () => {
        expect(checkTimestampNotAhead(5060, 5000).valid).toBe(true)
        expect(checkTimestampNotAhead(4000, 5000).valid).toBe(true)
    })

    it("rejects a timestamp past the tolerance", () => {
        const verdict = checkTimestampNotAhead(5061, 5000)
        expect(verdict.valid).toBe(false)
        expect(verdict.reason).toContain("61s in the verifier's future (tolerance 60s)")
    })

    it("reads this node's clock when no time is given", () => {
        networkNow = 7000
        expect(checkTimestampNotAhead(7060).valid).toBe(true)
        expect(checkTimestampNotAhead(7061).valid).toBe(false)
    })
})

describe("verifyBlockCertificate", () => {
    it("accepts a quorum-signed block whatever parent it names", async () => {
        const block = makeBlock({ content: { previousHash: "not-our-chain" } })
        expect((await verifyBlockCertificate(block)).valid).toBe(true)
    })

    it("rejects a block whose hash does not match its content", async () => {
        const result = await verifyBlockCertificate(makeBlock({ hash: "tampered-hash" }))
        expect(result.valid).toBe(false)
        expect(result.reason).toContain("hash mismatch")
    })

    it("rejects a block without the quorum, and a malformed one without throwing", async () => {
        const unsigned = makeBlock({ validation_data: { signatures: { [A]: S1 } } })
        expect((await verifyBlockCertificate(unsigned)).valid).toBe(false)
        expect((await verifyBlockCertificate({ number: 10, hash: "x" } as any)).valid).toBe(false)
    })
})
