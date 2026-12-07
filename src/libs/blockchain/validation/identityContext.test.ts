/**
 * An identity transaction's proof is checked by its method and its result is
 * stored by its context, so the two must name the same thing. A chain or
 * subchain that every object inherits must not reach the stored buckets.
 */
import { describe, expect, it } from "bun:test"
import { featureGateRefusal, identityContextRefusal } from "./editBinding"

const { default: GCRIdentityRoutines } = await import(
    "@/libs/blockchain/gcr/gcr_routines/GCRIdentityRoutines"
)

const REFUSAL = "identity context is not the one its method proves"
const identity = (method: unknown, context: unknown) => ({
    content: { type: "identity", data: ["identity", { method, context, payload: {} }] },
})

const PAIRS: Array<[string, string]> = [
    ["xm_identity_assign", "xm"],
    ["xm_identity_remove", "xm"],
    ["web2_identity_assign", "web2"],
    ["web2_identity_remove", "web2"],
    ["pqc_identity_assign", "pqc"],
    ["pqc_identity_remove", "pqc"],
    ["ud_identity_assign", "ud"],
    ["ud_identity_remove", "ud"],
    ["nomis_identity_assign", "nomis"],
    ["nomis_identity_remove", "nomis"],
    ["humanpassport_identity_assign", "humanpassport"],
    ["humanpassport_identity_remove", "humanpassport"],
    ["ethos_identity_assign", "ethos"],
    ["ethos_identity_remove", "ethos"],
    ["tlsn_identity_assign", "tlsn"],
    ["tlsn_identity_remove", "tlsn"],
    ["zk_commitmentadd", "zk"],
    ["zk_attestationadd", "zk"],
]

describe("identityContextRefusal", () => {
    for (const [method, context] of PAIRS) {
        it(`takes ${method} under ${context}`, () => {
            expect(identityContextRefusal(identity(method, context))).toBeNull()
        })
    }

    for (const [method, context] of [
        ["xm_identity_assign", "nomis"],
        ["xm_identity_assign", "humanpassport"],
        ["ud_identity_assign", "xm"],
        ["nomis_identity_assign", "xm"],
        ["tlsn_identity_assign", "web2"],
        ["xm_identity_assign", "points"],
        ["xm_identity_assign", undefined],
        [undefined, "xm"],
        [5, "5"],
    ] as Array<[unknown, unknown]>) {
        it(`refuses ${String(method)} under ${String(context)}`, () => {
            expect(identityContextRefusal(identity(method, context))).toBe(REFUSAL)
        })
    }

    it("does not judge a zk method, which is stored by its operation", () => {
        expect(identityContextRefusal(identity("zk_commitmentadd", undefined))).toBeNull()
        expect(identityContextRefusal(identity("zk_attestationadd", "xm"))).toBeNull()
    })

    it("refuses an identity transaction with no payload", () => {
        expect(identityContextRefusal({ content: { type: "identity", data: ["identity"] } })).toBe(REFUSAL)
    })

    it("leaves other transactions and the points award alone", () => {
        expect(identityContextRefusal({ content: { type: "native", data: ["native", {}] } })).toBeNull()
        expect(identityContextRefusal({ content: { type: "identity", data: ["awardPoints", {}] } })).toBeNull()
    })

    it("is part of the rule admission, the merge and the block pre-pass share", () => {
        const gates = { l2psOff: false, tlsnOff: false }
        expect(featureGateRefusal(identity("ud_identity_assign", "xm"), gates)).toBe(REFUSAL)
        expect(featureGateRefusal(identity("ud_identity_assign", "ud"), gates)).toBeNull()
    })
})

describe("an inherited name as chain or subchain", () => {
    const account = (): any => ({ pubkey: "0x" + "ab".repeat(32), identities: { xm: {}, web2: {}, pqc: {}, ud: [], nomis: {}, ethos: {} } })
    const edit = (context: string, data: Record<string, unknown>): any => ({
        type: "identity",
        context,
        operation: "add",
        account: "0x" + "ab".repeat(32),
        txhash: "ee".repeat(32),
        isRollback: false,
        data: {
            isEVM: false,
            targetAddress: "x",
            address: "x",
            score: 1,
            signature: "x",
            signedData: "x",
            timestamp: 1,
            chain: "evm",
            subchain: "mainnet",
            ...data,
        },
    })

    for (const context of ["xm", "nomis", "ethos"]) {
        for (const data of [
            { chain: "__proto__", subchain: "polluted" },
            { chain: "constructor", subchain: "polluted" },
            { chain: "evm", subchain: "__proto__" },
            { chain: ["__proto__"], subchain: "polluted" },
        ]) {
            it(`is refused under ${context}: ${JSON.stringify(data)}`, async () => {
                const target = account()
                const result = await GCRIdentityRoutines.apply(edit(context, data), target)
                const polluted = "polluted" in Object.prototype
                delete (Object.prototype as any).polluted
                expect(polluted).toBe(false)
                expect(result).toEqual({ success: false, message: "Invalid identity chain or subchain" })
                expect(Object.keys(target.identities[context])).toEqual([])
            })
        }
    }

    it("still stores a wallet under an ordinary chain", async () => {
        const target = account()
        const result = await GCRIdentityRoutines.apply(edit("xm", {}), target)
        expect(result.success).toBe(true)
        expect(target.identities.xm.evm.mainnet).toHaveLength(1)
    })
})
