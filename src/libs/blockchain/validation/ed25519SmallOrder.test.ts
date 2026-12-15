/**
 * An ed25519 public key of small order, or a signature whose S is zero or not
 * below the group order L, never verifies at these sites: a transaction's
 * signatures when admitted (and in a block where `ed25519SmallOrderRefusal`
 * is active, see src/forks/ed25519SmallOrderRefusalFork.test.ts),
 * Cryptography.verify, HTTP header auth, Omni auth and L2PS inner
 * transaction admission. Ordinary keys and signatures verify as before.
 */

import { describe, expect, it, mock } from "bun:test"
import forge from "node-forge"
import { createPublicKey, verify as nodeVerify } from "node:crypto"
import { readFileSync } from "node:fs"
import { mockLogger } from "@/utilities/testSupport/coreMocks"
import { VECTORS_PATH } from "../../../../testing/vectors/generateTxSigningVectors"

mockLogger()
mockLogger("src/utilities/logger")
// Header auth hands the check to the worker pool, which is not started here.
mock.module("src/libs/blockchain/validation/txValidatorPool", () => ({
    __esModule: true,
    default: {
        getInstance: () => ({
            verify: async (signed: {
                message: Uint8Array
                signature: Uint8Array
                publicKey: Uint8Array
            }) =>
                forge.pki.ed25519.verify({
                    message: Buffer.from(signed.message),
                    signature: Buffer.from(signed.signature),
                    publicKey: Buffer.from(signed.publicKey),
                }),
            verifyUnlessBusy(signed: any) {
                return (this as any).verify(signed)
            },
        }),
    },
}))

const { validateTxSignature } = await import("./txValidator")
const { default: cryptography } = await import("@/libs/crypto/cryptography")
const { verifySignature } = await import("@/libs/network/verifySignature")
const { SignatureVerifier: signatureVerifier } = await import("@/libs/omniprotocol/auth/verifier")
const { unifiedCrypto: ucrypto, hexToUint8Array } = await import(
    "../../../../node_modules/@kynesyslabs/demosdk/build/encryption/unifiedCrypto.js"
)
const { txSignaturePreimage } = await import("@/libs/crypto/txSignaturePreimage")
const { isRefusedEd25519, isSmallOrderEd25519Key, hasOutOfRangeEd25519S } = await import(
    "@/libs/crypto/ed25519Refusal"
)

const ZERO32 = "00".repeat(32)

/**
 * The 14 encodings of the 8 points of small order: the y values 0 and p
 * (order 4), 1 and p + 1 (order 1), p - 1 (order 2) and the two of order 8,
 * each with either sign bit (libsodium, ge25519_has_small_order).
 */
const SMALL_ORDER_Y = [
    ZERO32,
    "01" + "00".repeat(31),
    "26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05",
    "c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a",
    "ec" + "ff".repeat(30) + "7f",
    "ed" + "ff".repeat(30) + "7f",
    "ee" + "ff".repeat(30) + "7f",
]
const withSign = (y: string) =>
    y.slice(0, 62) + (parseInt(y.slice(62), 16) | 0x80).toString(16).padStart(2, "0")
const SMALL_ORDER_KEYS = SMALL_ORDER_Y.flatMap(y => [y, withSign(y)])

/** Signatures with S = 0 and R of small order. */
const ZERO_S_SIGNATURES = [
    "01" + "00".repeat(31),
    ZERO32,
    "ec" + "ff".repeat(30) + "7f",
    "00".repeat(31) + "80",
].map(r => r + ZERO32)

const MESSAGES = ["alpha", "bravo", "charlie", "delta", "echo", "foxtrot"]

const CHAIN_ID = 1337
const ADMISSION = { active: true, chainId: CHAIN_ID, ed25519SmallOrderRefusal: true }
const BLOCK_WITHOUT_FORK = { active: true, chainId: CHAIN_ID }

/** L = 2^252 + 27742317777372353535851937790883648493 */
const L = (1n << 252n) + 27742317777372353535851937790883648493n
const scalarHex = (s: bigint) =>
    Buffer.from(s.toString(16).padStart(64, "0"), "hex").reverse().toString("hex")

const ordinary = forge.pki.ed25519.generateKeyPair()
const ORDINARY_KEY = Buffer.from(ordinary.publicKey).toString("hex")
const signHex = (message: Uint8Array | string) =>
    Buffer.from(
        forge.pki.ed25519.sign(
            typeof message === "string"
                ? { message, encoding: "utf8", privateKey: ordinary.privateKey }
                : { message: Buffer.from(message), privateKey: ordinary.privateKey },
        ),
    ).toString("hex")
/** The same signature with S replaced. */
const withS = (signature: string, s: bigint) => signature.slice(0, 64) + scalarHex(s)

function edTx(hash: string, key: string, signature: string) {
    return {
        hash,
        content: { from: "0x" + key, from_ed25519_address: "0x" + key },
        signature: { type: "ed25519", data: "0x" + signature },
    } as never
}

const hashOf = (message: string) =>
    Buffer.from(forge.md.sha256.create().update(message).digest().bytes(), "binary").toString(
        "hex",
    )

describe("transaction signatures at admission", () => {
    it("refuses every small-order key with S = 0 signatures", async () => {
        for (const key of SMALL_ORDER_KEYS) {
            for (const message of MESSAGES) {
                for (const signature of ZERO_S_SIGNATURES) {
                    const result = await validateTxSignature(
                        edTx(hashOf(message), key, signature),
                        null,
                        ADMISSION,
                    )
                    expect(result.valid).toBe(false)
                }
            }
        }
    })

    it("refuses a small-order key as the ed25519 co-signer of a PQC transaction", async () => {
        for (const key of SMALL_ORDER_KEYS) {
            for (const signature of ZERO_S_SIGNATURES) {
                const tx = {
                    hash: hashOf("pqc"),
                    content: { from: "0x" + "cd".repeat(48), from_ed25519_address: "0x" + key },
                    signature: { type: "falcon", data: "0x00" },
                    ed25519_signature: "0x" + signature,
                } as never
                const result = await validateTxSignature(tx, null, ADMISSION)
                expect(result.reason).toBe("Ed25519 signature verification failed")
            }
        }
    })

    it("refuses a small-order key named by a PQC signer's identity record", async () => {
        for (const key of SMALL_ORDER_KEYS) {
            for (const signature of ZERO_S_SIGNATURES) {
                const tx = {
                    hash: hashOf("record"),
                    content: { from: "0x" + "cd".repeat(48), from_ed25519_address: "0x" + key },
                    signature: { type: "falcon", data: "0x00" },
                } as never
                const hint = { address: "0x" + "cd".repeat(48), signature: "0x" + signature }
                const result = await validateTxSignature(tx, hint as never, ADMISSION)
                expect(result.reason).toBe("Ed25519 signature verification failed")
            }
        }
    })

    it("refuses an ordinary key's signature with S = 0 or S >= L", async () => {
        const hash = hashOf("ordinary")
        const honest = signHex(txSignaturePreimage(hash, CHAIN_ID, true))
        for (const s of [0n, L, L + 1n, (1n << 256n) - 1n]) {
            const result = await validateTxSignature(
                edTx(hash, ORDINARY_KEY, withS(honest, s)),
                null,
                ADMISSION,
            )
            expect(result.valid).toBe(false)
        }
    })

    it("gives the shared tx signing vectors their expected verdicts", async () => {
        const file = JSON.parse(readFileSync(VECTORS_PATH, "utf8"))
        for (const vector of file.vectors) {
            const tx = {
                hash: vector.hashPresented,
                content: {
                    from: file.signer.publicKeyHex,
                    from_ed25519_address: file.signer.publicKeyHex,
                },
                signature: { type: "ed25519", data: vector.signatureHex },
            } as never
            for (const ctx of vector.verify) {
                const domain = {
                    active: ctx.forkActive,
                    chainId: ctx.chainId ?? 0,
                    ed25519SmallOrderRefusal: true,
                }
                expect((await validateTxSignature(tx, null, domain)).valid).toBe(ctx.expectedValid)
            }
        }
    })

    it("verifies an ordinary key's signature", async () => {
        for (const message of MESSAGES) {
            const hash = hashOf(message)
            const signature = signHex(txSignaturePreimage(hash, CHAIN_ID, true))
            const tx = edTx(hash, ORDINARY_KEY, signature)
            expect(await validateTxSignature(tx, null, ADMISSION)).toEqual({ hash, valid: true })
            expect(await validateTxSignature(tx, null, BLOCK_WITHOUT_FORK)).toEqual({
                hash,
                valid: true,
            })
        }
    })

    it("leaves a block's verdict to the signature library where the fork is not active", async () => {
        for (const key of SMALL_ORDER_KEYS) {
            for (const signature of ZERO_S_SIGNATURES) {
                const hash = hashOf(key + signature)
                const library = await ucrypto
                    .verify({
                        algorithm: "ed25519",
                        message: txSignaturePreimage(hash, CHAIN_ID, true),
                        publicKey: hexToUint8Array(key),
                        signature: hexToUint8Array(signature),
                    })
                    .catch(() => "throws")
                const result = await validateTxSignature(
                    edTx(hash, key, signature),
                    null,
                    BLOCK_WITHOUT_FORK,
                ).catch(() => ({ valid: "throws" }))
                expect(result.valid).toBe(library)
            }
        }
    })
})

describe("Cryptography.verify", () => {
    it("refuses every small-order key with S = 0 signatures", () => {
        for (const key of SMALL_ORDER_KEYS) {
            for (const message of MESSAGES) {
                for (const signature of ZERO_S_SIGNATURES) {
                    expect(cryptography.verify(message, signature, key)).toBe(false)
                }
            }
        }
    })

    it("refuses S = 0 and S >= L, and verifies an ordinary signature", () => {
        const honest = signHex("message")
        expect(cryptography.verify("message", honest, ORDINARY_KEY)).toBe(true)
        for (const s of [0n, L, L + 1n]) {
            expect(cryptography.verify("message", withS(honest, s), ORDINARY_KEY)).toBe(false)
        }
    })
})

describe("HTTP header auth", () => {
    const verifyHeader = (key: string, signature: string, timestamp: string) =>
        verifySignature("ed25519:0x" + key, signature, timestamp, true)

    it("refuses every small-order identity with S = 0 signatures", async () => {
        for (const key of SMALL_ORDER_KEYS) {
            for (let i = 0; i < 3; i++) {
                const timestamp = String(Date.now() - i)
                for (const signature of ZERO_S_SIGNATURES) {
                    const result = await verifyHeader(key, signature, timestamp)
                    expect(result.valid).toBe(false)
                }
            }
        }
    })

    it("refuses S = 0 and S >= L, and accepts an ordinary signature", async () => {
        const identity = "ed25519:0x" + ORDINARY_KEY
        const timestamp = String(Date.now())
        const honest = signHex(hashOf(`${identity}:${timestamp}`))
        expect((await verifyHeader(ORDINARY_KEY, honest, timestamp)).valid).toBe(true)
        for (const s of [0n, L, L + 1n]) {
            expect((await verifyHeader(ORDINARY_KEY, withS(honest, s), timestamp)).valid).toBe(
                false,
            )
        }
    })
})

describe("Omni auth", () => {
    const verifyEd25519 = (key: string, data: Buffer, signature: string): Promise<boolean> =>
        (
            signatureVerifier as unknown as {
                verifyEd25519: (k: Buffer, d: Buffer, s: Buffer) => Promise<boolean>
            }
        ).verifyEd25519(Buffer.from(key, "hex"), data, Buffer.from(signature, "hex"))

    it("refuses every small-order key with S = 0 signatures", async () => {
        for (const key of SMALL_ORDER_KEYS) {
            for (const message of MESSAGES) {
                for (const signature of ZERO_S_SIGNATURES) {
                    expect(await verifyEd25519(key, Buffer.from(message), signature)).toBe(false)
                }
            }
        }
    })

    it("refuses S = 0 and S >= L, and verifies an ordinary signature", async () => {
        const data = Buffer.from("frame")
        const honest = signHex(new Uint8Array(data))
        expect(await verifyEd25519(ORDINARY_KEY, data, honest)).toBe(true)
        for (const s of [0n, L, L + 1n]) {
            expect(await verifyEd25519(ORDINARY_KEY, data, withS(honest, s))).toBe(false)
        }
    })
})

describe("L2PS inner transaction admission", () => {
    it("refuses an inner transaction by a small-order key, and admits an ordinary one", async () => {
        const { getSharedState } = await import("@/utilities/sharedState")
        const { decryptInnerTx, INNER_TX_NOT_DOMAIN_SIGNED } = await import(
            "@/libs/l2ps/innerTxDecrypt"
        )
        const savedHeight = getSharedState.forkConfig.signatureDomain.activationHeight
        const savedChainId = getSharedState.chainId
        getSharedState.forkConfig.signatureDomain.activationHeight = 0
        getSharedState.chainId = CHAIN_ID
        // Each inner transaction comes in its own envelope, as a real one does
        const open = (inner: { hash: string }) =>
            decryptInnerTx(
                { decryptTx: async () => inner as never },
                { content: { data: ["l2psEncryptedTx", { encrypted_data: inner.hash }] } } as never,
                "admit",
            )
        try {
            for (const key of SMALL_ORDER_KEYS) {
                for (const signature of ZERO_S_SIGNATURES) {
                    const inner = edTx(hashOf(key + signature), key, signature)
                    await expect(open(inner)).rejects.toThrow(INNER_TX_NOT_DOMAIN_SIGNED)
                }
            }
            const hash = hashOf("inner")
            const honest = edTx(hash, ORDINARY_KEY, signHex(txSignaturePreimage(hash, CHAIN_ID, true)))
            expect(await open(honest)).toBe(honest)
        } finally {
            getSharedState.forkConfig.signatureDomain.activationHeight = savedHeight
            getSharedState.chainId = savedChainId
        }
    })
})

describe("isRefusedEd25519", () => {
    /** RFC 8032 section 7.1, tests 1 to 3: key, message, signature. */
    const RFC8032 = [
        [
            "d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a",
            "",
            "e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e065224901555fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b",
        ],
        [
            "3d4017c3e843895a92b70aa74d1b7ebc9c982ccf2ec4968cc0cd55f12af4660c",
            "72",
            "92a009a9f0d4cab8720e820b5f642540a2b27b5416503f8fb3762223ebdb69da085ac1e43e15996e458f3613d0f11d8c387b2eaeb4302aeeb00d291612bb0c00",
        ],
        [
            "fc51cd8e6218a1a38da47ed00230f0580816ed13ba3303ac5deb911548908025",
            "af82",
            "6291d657deec24024827e69c3abe01a30ce548a284743a445e3680d7db5ac3ac18ff9b538d16f290ae67f760984dc6594a7c15e9716ed28dc027beceea1ec40a",
        ],
    ]
    const bytes = (h: string) => Uint8Array.from(Buffer.from(h, "hex"))
    const honest = signHex("message")

    it("refuses each of the 14 small-order encodings and no other key here", () => {
        expect(new Set(SMALL_ORDER_KEYS).size).toBe(14)
        for (const key of SMALL_ORDER_KEYS) {
            expect(isSmallOrderEd25519Key(bytes(key))).toBe(true)
            expect(isRefusedEd25519(bytes(key), bytes(honest))).toBe(true)
        }
        expect(isSmallOrderEd25519Key(bytes(ORDINARY_KEY))).toBe(false)
        // y = 2 and y = p + 2 are not of small order.
        expect(isSmallOrderEd25519Key(bytes("02" + "00".repeat(31)))).toBe(false)
        expect(isSmallOrderEd25519Key(bytes("ef" + "ff".repeat(30) + "7f"))).toBe(false)
    })

    it("refuses S = 0 and S >= L, and keeps S = L - 1", () => {
        for (const s of [0n, L, L + 1n, (1n << 253n) + 5n, (1n << 256n) - 1n]) {
            expect(hasOutOfRangeEd25519S(bytes(withS(honest, s)))).toBe(true)
        }
        for (const s of [1n, L - 1n, 1n << 252n]) {
            expect(hasOutOfRangeEd25519S(bytes(withS(honest, s)))).toBe(false)
        }
    })

    it("keeps ordinary keys and signatures, the RFC 8032 vectors among them", () => {
        expect(isRefusedEd25519(bytes(ORDINARY_KEY), bytes(honest))).toBe(false)
        for (const [key, message, signature] of RFC8032) {
            const spki = Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), bytes(key)])
            const publicKey = createPublicKey({ key: spki, format: "der", type: "spki" })
            expect(nodeVerify(null, bytes(message), publicKey, bytes(signature))).toBe(true)
            expect(isRefusedEd25519(bytes(key), bytes(signature))).toBe(false)
        }
    })

    it("leaves other lengths to the verify", () => {
        expect(isRefusedEd25519(new Uint8Array(31), new Uint8Array(63))).toBe(false)
        expect(isRefusedEd25519(new Uint8Array(33), new Uint8Array(65))).toBe(false)
    })
})
