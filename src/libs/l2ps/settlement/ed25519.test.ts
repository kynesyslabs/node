/**
 * Settlement transfer signatures are judged by the same ed25519 key and S
 * rules as transaction signatures (src/libs/crypto/ed25519Refusal.ts): a key
 * of small order, or an S of zero or not below L, does not verify when the
 * caller asks for the refusal. Admission always asks; block apply asks from
 * the `ed25519SmallOrderRefusal` height (handleGCR.l2psSettlement.test.ts).
 */
import { describe, expect, it } from "bun:test"
import crypto from "node:crypto"
import { settlementSignatureMessage } from "./encoding"
import { verifyEd25519 } from "./ed25519"
import { transferAdmissionRefusal } from "./transfer"
import { parseSettlement, settlementSignatureRefusal } from "./validation"
import { CHAIN_ID, UID, batchTx, key, recordOf, signedTransfer, type TestKey } from "./__fixtures__/settlementKit"

const ZERO32 = "00".repeat(32)
const IDENTITY = "01" + "00".repeat(31)

/** The 14 encodings of the 8 points of small order (libsodium's blocklist). */
const SMALL_ORDER_Y = [
    ZERO32,
    IDENTITY,
    "26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05",
    "c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a",
    "ec" + "ff".repeat(30) + "7f",
    "ed" + "ff".repeat(30) + "7f",
    "ee" + "ff".repeat(30) + "7f",
]
const withSign = (y: string) =>
    y.slice(0, 62) + (parseInt(y.slice(62), 16) | 0x80).toString(16).padStart(2, "0")
const SMALL_ORDER_KEYS = SMALL_ORDER_Y.flatMap(y => [y, withSign(y)]).map(k => "0x" + k)

/** Signatures with S = 0 and R of small order. */
const ZERO_S_SIGNATURES = [IDENTITY, ZERO32, "ec" + "ff".repeat(30) + "7f", "00".repeat(31) + "80"].map(
    r => "0x" + r + ZERO32,
)

/**
 * A small-order key (the identity point) signing with R = identity and
 * S = 0: refused when asked, the earlier verdict when not.
 */
const SMALL: TestKey = { seed: "", account: "0x" + IDENTITY, sign: () => "0x" + IDENTITY + ZERO32 }

/** L = 2^252 + 27742317777372353535851937790883648493 */
const L = (1n << 252n) + 27742317777372353535851937790883648493n
const scalarHex = (s: bigint) => Buffer.from(s.toString(16).padStart(64, "0"), "hex").reverse().toString("hex")
/** The same signature with S replaced. */
const withS = (signature: string, s: bigint) => signature.slice(0, 66) + scalarHex(s)

const ALICE = key(1)
const BOB = key(2)
const message = settlementSignatureMessage(CHAIN_ID, UID, 12345n)

describe("verifyEd25519", () => {
    it("refuses every small-order key with an S = 0 signature when asked", () => {
        for (const account of SMALL_ORDER_KEYS) {
            for (const signature of ZERO_S_SIGNATURES) {
                expect(verifyEd25519(message, signature, account, true)).toBe(false)
            }
        }
    })

    it("leaves the identity key's S = 0 signature to the library when not asked", () => {
        // What a block before the fork's height is judged by: the signature
        // library's own verdict on the same vector.
        const library = crypto.verify(
            null,
            Buffer.from(message),
            crypto.createPublicKey({
                key: Buffer.from("302a300506032b6570032100" + IDENTITY, "hex"),
                format: "der",
                type: "spki",
            }),
            Buffer.from(IDENTITY + ZERO32, "hex"),
        )
        expect(verifyEd25519(message, SMALL.sign(message), SMALL.account, false)).toBe(library)
        expect(verifyEd25519(message, SMALL.sign(message), SMALL.account, true)).toBe(false)
    })

    it("refuses S = 0 and S >= L for an ordinary key", () => {
        const honest = ALICE.sign(message)
        for (const s of [0n, L, L + 1n, (1n << 256n) - 1n]) {
            expect(verifyEd25519(message, withS(honest, s), ALICE.account, true)).toBe(false)
        }
    })

    it("verifies an ordinary signature either way", () => {
        for (const refuseSmallOrder of [true, false]) {
            expect(verifyEd25519(message, ALICE.sign(message), ALICE.account, refuseSmallOrder)).toBe(true)
            expect(verifyEd25519(message, BOB.sign(message), ALICE.account, refuseSmallOrder)).toBe(false)
        }
    })
})

describe("settlementSignatureRefusal", () => {
    const parsed = (from: TestKey) => {
        const t = signedTransfer({ from, to: BOB.account, amount: 1n, fee: 3n, nonce: 1n })
        const out = parseSettlement(batchTx(recordOf([t])))
        if (out.ok === false) throw new Error(out.reason)
        return out.value
    }

    it("refuses a small-order signer's S = 0 transfer when asked, as a bad signature", () => {
        expect(settlementSignatureRefusal(parsed(SMALL), CHAIN_ID, true)).toBe(
            `transfer 0 signature does not verify for ${SMALL.account}`,
        )
        expect(settlementSignatureRefusal(parsed(SMALL), CHAIN_ID, false)).toBeNull()
    })

    it("passes an honest transfer either way", () => {
        expect(settlementSignatureRefusal(parsed(ALICE), CHAIN_ID, true)).toBeNull()
        expect(settlementSignatureRefusal(parsed(ALICE), CHAIN_ID, false)).toBeNull()
    })
})

describe("transferAdmissionRefusal (member admission)", () => {
    const context = { chainId: CHAIN_ID, l2psUid: UID, minimumFee: 0n, accountNonce: 0n }

    it("refuses a small-order sender's S = 0 signature, as a bad signature", () => {
        const t = signedTransfer({ from: SMALL, to: BOB.account, amount: 1n, fee: 3n, nonce: 1n })
        expect(transferAdmissionRefusal(t, context)).toBe("settlement signature does not verify for the sender")
    })

    it("refuses an ordinary sender's signature with S = 0 or S >= L", () => {
        const t = signedTransfer({ from: ALICE, to: BOB.account, amount: 1n, fee: 3n, nonce: 1n })
        for (const s of [0n, L, L + 1n]) {
            expect(transferAdmissionRefusal({ ...t, signature: withS(t.signature, s) }, context)).toBe(
                "settlement signature does not verify for the sender",
            )
        }
    })

    it("admits an honest transfer", () => {
        const t = signedTransfer({ from: ALICE, to: BOB.account, amount: 1n, fee: 3n, nonce: 1n })
        expect(transferAdmissionRefusal(t, context)).toBeNull()
    })
})
