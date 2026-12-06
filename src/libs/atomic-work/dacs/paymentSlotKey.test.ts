import { describe, expect, it } from "bun:test"
import Hashing from "@/libs/crypto/hashing"
import { jcsCanonicalize } from "@/libs/crypto/jcs"
import {
    PAYMENT_SLOT_DOMAIN,
    PAYMENT_SLOT_KEY_DOMAIN,
    computeConflictDigest,
    derivePaymentSlotKey,
    type PaymentSlotConflictFields,
} from "@/libs/atomic-work/dacs/paymentSlotKey"
import workVectors from "@/libs/atomic-work/__fixtures__/workid.vectors.json"

const fields: PaymentSlotConflictFields = {
    networkId: "demos-testnet",
    railId: "native-dem",
    jobId: "job-1",
    phaseIndex: 0,
    agreementHash: "a".repeat(64),
    commitmentLogicalAddress: "stor-" + "b".repeat(64),
    payer: "c".repeat(64),
    payee: "d".repeat(64),
    asset: "DEM",
    amount: "1000000",
}

describe("computeConflictDigest", () => {
    it("pins the domain string verbatim", () => {
        expect(PAYMENT_SLOT_DOMAIN).toBe("dacs-atomic-payment-slot:v1:")
    })

    it("is domain ‖ JCS(exact field set) hashed with sha256", () => {
        const expected = Hashing.sha256(
            PAYMENT_SLOT_DOMAIN +
                jcsCanonicalize({
                    networkId: fields.networkId,
                    railId: fields.railId,
                    jobId: fields.jobId,
                    phaseIndex: fields.phaseIndex,
                    agreementHash: fields.agreementHash,
                    commitmentLogicalAddress: fields.commitmentLogicalAddress,
                    payer: fields.payer,
                    payee: fields.payee,
                    asset: fields.asset,
                    amount: fields.amount,
                }),
        )
        expect(computeConflictDigest(fields)).toBe(expected)
        expect(computeConflictDigest(fields)).toMatch(/^[0-9a-f]{64}$/)
    })

    it("rejects a non-OS-canonical amount", () => {
        expect(() =>
            computeConflictDigest({
                ...fields,
                amount: 1000000 as unknown as string,
            }),
        ).toThrow(/amount/)
    })
})

describe("derivePaymentSlotKey", () => {
    const key = { networkId: "demos:mainnet", railId: "demos-native:DEM", jobId: "job-1", phaseIndex: 2 }

    it("is SHA-256 of its own domain tag and the JCS of the four key fields", () => {
        expect(derivePaymentSlotKey(key)).toBe(Hashing.sha256(PAYMENT_SLOT_KEY_DOMAIN + jcsCanonicalize(key)))
        expect(PAYMENT_SLOT_KEY_DOMAIN).not.toBe(PAYMENT_SLOT_DOMAIN)
    })

    it("names one slot per job phase, and none for a mistyped field", () => {
        expect(derivePaymentSlotKey({ ...key, phaseIndex: 3 })).not.toBe(derivePaymentSlotKey(key))
        expect(derivePaymentSlotKey({ ...key, jobId: "job-2" })).not.toBe(derivePaymentSlotKey(key))
        expect(() => derivePaymentSlotKey({ ...key, phaseIndex: "2" as never })).toThrow()
        expect(() => derivePaymentSlotKey({ ...key, phaseIndex: -1 })).toThrow()
        expect(() => derivePaymentSlotKey({ ...key, jobId: "" })).toThrow()
    })
})

describe("the conflict digest an intent signs", () => {
    it("is computeConflictDigest over its commitment and payment, in every reference vector", () => {
        const cases = (workVectors as { cases: { intent: any }[] }).cases
        expect(cases.length).toBe(8)
        for (const { intent } of cases) {
            const op = (id: string) => intent.operations.find((o: any) => o.operationId === id).payload
            const slot = op("payment-slot")
            const payment = op("payment")
            const commitment = op("commitment")
            expect(
                computeConflictDigest({
                    ...slot.slotKey,
                    agreementHash: commitment.artifact.agreementHash,
                    commitmentLogicalAddress: commitment.logicalAddress,
                    payer: payment.from,
                    payee: payment.to,
                    asset: payment.asset,
                    amount: payment.amount,
                }),
            ).toBe(slot.conflictDigest)
        }
    })
})
