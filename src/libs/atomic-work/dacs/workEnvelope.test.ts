import { beforeAll, describe, expect, it } from "bun:test"

import { storageValueDigest } from "@/libs/atomic-work/storageWrite"
import crypto from "crypto"

import vectors from "@/libs/atomic-work/__fixtures__/workid.vectors.json"
import { AUTH_DOMAIN, computeAuthorizationHash } from "@/libs/atomic-work/dacs/authorization"
import { DACS_DOMAINS } from "@/libs/atomic-work/dacs/domains"
import { computeConflictDigest, derivePaymentSlotKey } from "@/libs/atomic-work/dacs/paymentSlotKey"
import { registerDacsAtomicWorkProfiles } from "@/libs/atomic-work/dacs/profile"
import { declareNativeOperationKinds } from "@/libs/atomic-work/effectBoundary"
import { DEFAULT_ATOMIC_WORK_LIMITS } from "@/libs/atomic-work/limits"
import {
    assertWorkEnvelope,
    ed25519SignerVerifier,
    intentBytesHash,
} from "@/libs/atomic-work/workEnvelope"
import { computeWorkId } from "@/libs/atomic-work/workId"

const reference = (vectors as { cases: { intent: Record<string, any>; workId: string }[] }).cases[0]

function keypair() {
    const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519")
    const raw = publicKey.export({ format: "der", type: "spki" }).subarray(-32)
    return { hex: "0x" + raw.toString("hex"), privateKey }
}

// The reference intent, with DID signers swapped for keys a node can check.
const keys = Object.fromEntries(["buyer", "seller", "orchestrator", "payer"].map(r => [r, keypair()]))
const intent = structuredClone(reference.intent)
const SUBMITTER = "0x" + "5e".repeat(32)
intent.roleRoster = intent.roleRoster.map((r: any) => ({
    ...r,
    signer: keys[r.role].hex,
    ...(r.role === "payer" ? { nativeAccount: SUBMITTER } : {}),
}))
// A native payee, and the conflict digest re-signed over it.
const PAYEE = "0x" + "be".repeat(32)
const opOf = (i: any, id: string) => i.operations.find((o: any) => o.operationId === id)
function bindPayment(i: any, to = PAYEE, amount = "10") {
    const pay = opOf(i, "payment").payload
    Object.assign(pay, { from: SUBMITTER, to, amount })
    const commitment = opOf(i, "commitment").payload
    const slotOp = opOf(i, "payment-slot").payload
    slotOp.conflictDigest = computeConflictDigest({
        ...slotOp.slotKey,
        agreementHash: commitment.artifact.agreementHash,
        commitmentLogicalAddress: commitment.logicalAddress,
        payer: pay.from,
        payee: pay.to,
        asset: pay.asset,
        amount: pay.amount,
    })
}
bindPayment(intent)
const workId = computeWorkId(intent, DACS_DOMAINS.workId)
const signedSlot = opOf(intent, "payment-slot").payload
const RESOURCE_KEY = derivePaymentSlotKey(signedSlot.slotKey)

function authorizations(sign = true) {
    return intent.operations.flatMap((op: any, operationIndex: number) =>
        op.requiredRoles.map((role: string) => {
            const auth: Record<string, unknown> = {
                authorizationVersion: "1",
                algorithm: "ed25519",
                workId,
                executionProfile: intent.executionProfile,
                networkId: intent.networkId,
                railId: intent.railId,
                jobId: intent.jobId,
                phaseIndex: intent.phaseIndex,
                operationId: op.operationId,
                operationIndex,
                operationKind: op.kind,
                role,
                signer: keys[role].hex,
            }
            const bytes = Buffer.from(AUTH_DOMAIN + computeAuthorizationHash(auth), "utf8")
            auth.value = sign ? crypto.sign(null, bytes, keys[role].privateKey).toString("base64url") : "x"
            return auth
        }),
    )
}

const attempt = { type: "work-attempt", workId, attemptId: "a1", canonicalBytesHash: intentBytesHash(intent) }
// Each write carries the value its operation declares; the envelope pairs
// them by that value.
const puts = intent.operations
    .filter((op: any) => op.kind === "storage-program-put")
    .map((op: any) => ({ type: "storage-program-put", valueDigest: storageValueDigest(op.payload.artifact) }))
const slot = {
    type: "resource-slot-cas",
    workId,
    resourceKey: RESOURCE_KEY,
    conflictDigest: signedSlot.conflictDigest,
    expected: { ...signedSlot.expected },
    transition: "settle",
}
const payment = [{ to: PAYEE, amount: "10" }]
const receipt = { type: "work-receipt", workId }
// The purchase graph writes three times, claims one slot and pays once.
const edits = [attempt, ...puts, slot, receipt]

const check = (over: { env?: any; edits?: any[]; transfers?: { to?: unknown; amount?: unknown }[] } = {}) =>
    assertWorkEnvelope(
        over.env ?? { intent, authorizations: authorizations() },
        (over.edits ?? edits) as never,
        over.transfers ?? payment,
        DEFAULT_ATOMIC_WORK_LIMITS,
        ed25519SignerVerifier(true),
        SUBMITTER,
    )

beforeAll(() => {
    declareNativeOperationKinds()
    registerDacsAtomicWorkProfiles()
})

describe("assertWorkEnvelope", () => {
    it("derives the reference workId from the reference intent", () => {
        expect(computeWorkId(reference.intent, DACS_DOMAINS.workId)).toBe(reference.workId)
    })

    it("accepts a purchase whose edits, ids and signatures all match its intent", () => {
        expect(check()).toEqual({ success: true, message: "Work envelope" })
    })

    it("refuses a workId or bytes hash not derived from the intent", () => {
        expect(check({ edits: [{ ...attempt, workId: "0".repeat(64) }, ...puts, slot, receipt] }).success).toBe(false)
        expect(check({ edits: [{ ...attempt, canonicalBytesHash: "0".repeat(64) }, ...puts, slot, receipt] }).success).toBe(false)
    })

    it("refuses an unregistered profile and a missing intent", () => {
        expect(check({ env: { intent: { ...intent, profile: "nobody-v1" }, authorizations: authorizations() } }).message).toContain("not registered")
        expect(check({ env: {} }).message).toContain("intent")
    })

    it("refuses a bad or missing signature", () => {
        expect(check({ env: { intent, authorizations: authorizations(false) } }).message).toContain("signature")
        expect(check({ env: { intent, authorizations: authorizations().slice(1) } }).success).toBe(false)
    })

    it("refuses a DID signer it cannot resolve", () => {
        const didIntent = structuredClone(reference.intent)
        const didWorkId = computeWorkId(didIntent, DACS_DOMAINS.workId)
        const result = assertWorkEnvelope(
            { intent: didIntent, authorizations: [] },
            [{ ...attempt, workId: didWorkId, canonicalBytesHash: intentBytesHash(didIntent) }, ...puts, { ...slot, workId: didWorkId }, { ...receipt, workId: didWorkId }] as never,
            payment,
            DEFAULT_ATOMIC_WORK_LIMITS,
            ed25519SignerVerifier(true),
            SUBMITTER,
        )
        expect(result.success).toBe(false)
    })

    it("refuses effects the intent does not declare", () => {
        expect(check({ edits: [attempt, puts[0], puts[1], slot, receipt] }).message).toContain("storage")
        expect(check({ transfers: [...payment, ...payment] }).message).toContain("transfer")
        expect(check({ edits: [attempt, ...puts, { ...slot, workId: "other" }, receipt] }).success).toBe(false)
    })

    it("refuses writes whose values their operations do not declare", () => {
        const stray = { type: "storage-program-put", valueDigest: "0".repeat(64) }
        expect(check({ edits: [attempt, puts[0], puts[1], stray, slot, receipt] }).message).toContain("with its value")
        // Order does not matter; the values do.
        expect(check({ edits: [attempt, puts[2], puts[0], puts[1], slot, receipt] }).success).toBe(true)
    })

    it("accepts a Work that rolls its slot back only when it carries no other effects", () => {
        const rollback = { ...slot, transition: "rollback" }
        expect(check({ edits: [attempt, rollback, receipt], transfers: [] })).toEqual({ success: true, message: "Work envelope" })
        expect(check({ edits: [attempt, puts[0], rollback, receipt], transfers: [] }).message).toContain("rolls back carries no storage")
        expect(check({ edits: [attempt, rollback, receipt], transfers: payment }).message).toContain("rolls back carries no transfer")
    })

    it("refuses a payment submitted by anyone but the payer's account", () => {
        const other = assertWorkEnvelope(
            { intent, authorizations: authorizations() },
            edits as never,
            payment,
            DEFAULT_ATOMIC_WORK_LIMITS,
            ed25519SignerVerifier(true),
            "0x" + "99".repeat(32),
        )
        expect(other.success).toBe(false)
        expect(other.message).toContain("not the payer")
    })

    it("lets a replay through on identity alone", () => {
        expect(check({ env: { intent }, edits: [{ ...attempt, attemptClass: "replay" }], transfers: [] }).success).toBe(true)
    })

    it("refuses a replay that carries transfers", () => {
        const replay = check({ env: { intent }, edits: [{ ...attempt, attemptClass: "replay" }], transfers: payment })
        expect(replay.success).toBe(false)
        expect(replay.message).toContain("carries no transfers")
    })

    describe("binds the payment and the slot to the signed operations", () => {
        // Re-sign an altered intent so only the binding can refuse it.
        function signed(mutate: (i: any) => void) {
            const altered = structuredClone(intent)
            mutate(altered)
            const id = computeWorkId(altered, DACS_DOMAINS.workId)
            const auths = authorizations().map((a: any) => {
                const auth = { ...a, workId: id }
                delete auth.value
                const bytes = Buffer.from(AUTH_DOMAIN + computeAuthorizationHash(auth), "utf8")
                auth.value = crypto.sign(null, bytes, keys[a.role].privateKey).toString("base64url")
                return auth
            })
            const slotPayload = opOf(altered, "payment-slot").payload
            return {
                env: { intent: altered, authorizations: auths },
                edits: [
                    { ...attempt, workId: id, canonicalBytesHash: intentBytesHash(altered) },
                    ...puts,
                    { ...slot, workId: id, conflictDigest: slotPayload.conflictDigest },
                    { ...receipt, workId: id },
                ],
            }
        }

        it("refuses a transfer to another recipient or of another amount", () => {
            const other = "0x" + "cd".repeat(32)
            expect(check({ transfers: [{ to: other, amount: "10" }] }).message).toContain("not the payment")
            expect(check({ transfers: [{ to: PAYEE, amount: "1" }] }).message).toContain("not the payment")
            expect(check({ transfers: [{ to: PAYEE, amount: 10 }] }).message).toContain("not the payment")
        })

        it("refuses a payee that is not a native account in canonical form", () => {
            const upper = signed(i => bindPayment(i, "0x" + "BE".repeat(32)))
            expect(check({ ...upper, transfers: [{ to: "0x" + "BE".repeat(32), amount: "10" }] }).message).toContain("native account")
            const symbolic = signed(i => bindPayment(i, "dem-test-seller"))
            expect(check({ ...symbolic, transfers: [{ to: "dem-test-seller", amount: "10" }] }).message).toContain("native account")
        })

        it("refuses a payment whose payer is not the submitter", () => {
            const w = signed(i => {
                bindPayment(i)
                opOf(i, "payment").payload.from = "0x" + "77".repeat(32)
                const s = opOf(i, "payment-slot").payload
                const c = opOf(i, "commitment").payload
                const p = opOf(i, "payment").payload
                s.conflictDigest = computeConflictDigest({ ...s.slotKey, agreementHash: c.artifact.agreementHash, commitmentLogicalAddress: c.logicalAddress, payer: p.from, payee: p.to, asset: p.asset, amount: p.amount })
            })
            expect(check(w).message).toContain("payer is not the submitter")
        })

        it("refuses a slot key other than the intent's job phase", () => {
            const w = signed(i => {
                opOf(i, "payment-slot").payload.slotKey.phaseIndex = i.phaseIndex + 1
            })
            expect(check(w).message).toContain("slotKey phaseIndex")
        })

        it("refuses a signed conflictDigest that does not commit to the payment", () => {
            const w = signed(i => {
                opOf(i, "payment-slot").payload.conflictDigest = "0".repeat(64)
            })
            expect(check(w).message).toContain("does not commit")
        })

        it("refuses a slot edit with a sender-chosen key, digest or expectation", () => {
            const withSlot = (over: Record<string, unknown>) => [attempt, ...puts, { ...slot, ...over }, receipt]
            expect(check({ edits: withSlot({ resourceKey: "f".repeat(64) }) }).message).toContain("slot derived")
            expect(check({ edits: withSlot({ conflictDigest: "0".repeat(64) }) }).message).toContain("conflictDigest is not the signed one")
            expect(check({ edits: withSlot({ expected: { state: "settled", generation: 0 } }) }).message).toContain("expected state")
            expect(check({ edits: withSlot({ expected: { state: "vacant", generation: 1 } }) }).message).toContain("expected state")
        })

        it("binds the slot of a Work that rolls back too", () => {
            const rollback = { ...slot, transition: "rollback", resourceKey: "f".repeat(64) }
            expect(check({ edits: [attempt, rollback, receipt], transfers: [] }).message).toContain("slot derived")
        })
    })
})

describe("assertWorkEnvelope with the ed25519 key and S rules", () => {
    // The orchestrator, which authorizes most operations, has a small-order
    // roster key (the identity point) and signs with R = identity and S = 0:
    // refused when asked, the earlier verdict when not.
    const SMALL_ROLE = "orchestrator"
    const SMALL = "0x01" + "00".repeat(31)
    const ZERO_S = "0x01" + "00".repeat(63)
    const smallIntent = structuredClone(intent)
    smallIntent.roleRoster = smallIntent.roleRoster.map((r: any) =>
        r.role === SMALL_ROLE ? { ...r, signer: SMALL } : r,
    )
    const smallWorkId = computeWorkId(smallIntent, DACS_DOMAINS.workId)
    const smallAuthorizations = () =>
        smallIntent.operations.flatMap((op: any, operationIndex: number) =>
            op.requiredRoles.map((role: string) => {
                const auth: Record<string, unknown> = {
                    authorizationVersion: "1",
                    algorithm: "ed25519",
                    workId: smallWorkId,
                    executionProfile: smallIntent.executionProfile,
                    networkId: smallIntent.networkId,
                    railId: smallIntent.railId,
                    jobId: smallIntent.jobId,
                    phaseIndex: smallIntent.phaseIndex,
                    operationId: op.operationId,
                    operationIndex,
                    operationKind: op.kind,
                    role,
                    signer: role === SMALL_ROLE ? SMALL : keys[role].hex,
                }
                const bytes = Buffer.from(AUTH_DOMAIN + computeAuthorizationHash(auth), "utf8")
                auth.value =
                    role === SMALL_ROLE
                        ? ZERO_S
                        : crypto.sign(null, bytes, keys[role].privateKey).toString("base64url")
                return auth
            }),
        )
    const smallEdits = [
        { ...attempt, workId: smallWorkId, canonicalBytesHash: intentBytesHash(smallIntent) },
        ...puts,
        { ...slot, workId: smallWorkId },
        { ...receipt, workId: smallWorkId },
    ]
    const judge = (env: unknown, workEdits: unknown[], refuseSmallOrder: boolean) =>
        assertWorkEnvelope(
            env as never,
            workEdits as never,
            payment,
            DEFAULT_ATOMIC_WORK_LIMITS,
            ed25519SignerVerifier(refuseSmallOrder),
            SUBMITTER,
        )

    it("refuses a small-order signer's S = 0 authorization when asked, as a bad signature", () => {
        const env = { intent: smallIntent, authorizations: smallAuthorizations() }
        expect(judge(env, smallEdits, false)).toEqual({ success: true, message: "Work envelope" })
        expect(judge(env, smallEdits, true)).toEqual({
            success: false,
            message: "invalid operation authorization signature",
        })
    })

    it("refuses an ordinary signer's authorization with S = 0 or S >= L when asked", () => {
        const L = (1n << 252n) + 27742317777372353535851937790883648493n
        for (const s of [0n, L, L + 1n]) {
            const auths = authorizations()
            const raw = Buffer.from(auths[0].value as string, "base64url")
            Buffer.from(s.toString(16).padStart(64, "0"), "hex").reverse().copy(raw, 32)
            auths[0].value = raw.toString("base64url")
            expect(judge({ intent, authorizations: auths }, edits, true).message).toBe(
                "invalid operation authorization signature",
            )
        }
    })

    it("accepts honest authorizations either way", () => {
        for (const refuseSmallOrder of [true, false]) {
            expect(judge({ intent, authorizations: authorizations() }, edits, refuseSmallOrder)).toEqual({
                success: true,
                message: "Work envelope",
            })
        }
    })
})
