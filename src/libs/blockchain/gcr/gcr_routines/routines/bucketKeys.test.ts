/**
 * The xm, nomis, ethos and pqc routines index the account's identity buckets
 * (plain objects) by chain, subchain and algorithm. A name every object
 * inherits indexed the prototype instead: `xm["__proto__"][name] = [data]`
 * wrote to Object.prototype, which every object in the validator then
 * inherited, and the node's ORM failed every lookup after it. Each such key
 * is refused, on add, remove and the xm rollbacks, and Object.prototype stays
 * as it was.
 */

import { describe, expect, it, mock } from "bun:test"

mock.module("src/utilities/logger", () => ({
    __esModule: true,
    default: { debug: () => {}, info: () => {}, warn: () => {}, warning: () => {}, error: () => {}, only: () => {} },
}))

const { applyXmIdentityAdd, applyXmIdentityRemove, rollbackXmIdentityAdd, rollbackXmIdentityRemove } = await import(
    "./xmRoutines"
)
const { applyNomisIdentityUpsert, applyNomisIdentityRemove } = await import("./nomisRoutines")
const { applyEthosIdentityUpsert, applyEthosIdentityRemove } = await import("./ethosRoutines")
const { applyPqcIdentityAdd, applyPqcIdentityRemove } = await import("./pqcRoutines")
const { inheritedKeyRefusal } = await import("@/libs/identity/bucketKeys")

const ACCOUNT = "0x" + "11".repeat(32)
const INHERITED = ["__proto__", "constructor", "toString", "hasOwnProperty"]
const prototypeKeys = () => Reflect.ownKeys(Object.prototype).map(String).sort()
const before = prototypeKeys()

const account = (): any => ({ pubkey: ACCOUNT, identities: { xm: {}, nomis: {}, ethos: {}, pqc: {}, web2: {} } })
const edit = (data: unknown) => ({ account: ACCOUNT, type: "identity", data, txhash: "h", isRollback: false })

const xmData = (chain: string, subchain: string) => ({
    chain,
    subchain,
    isEVM: false,
    targetAddress: "x",
    signature: "x",
    signedData: "x",
    timestamp: 1,
})
const scoreData = (chain: string, subchain: string) => ({ chain, subchain, address: "0xabc", score: 5 })

/** Every routine that indexes a bucket, run with `chain`/`subchain`/`algorithm` = `name`. */
function runs(name: string, at: "chain" | "subchain"): Array<[string, () => Promise<any>]> {
    const keys = at === "chain" ? [name, "mainnet"] : ["eth", name]
    return [
        ["xm add", () => applyXmIdentityAdd(edit(xmData(keys[0], keys[1])), account())],
        ["xm remove", () => applyXmIdentityRemove(edit(xmData(keys[0], keys[1])), account())],
        ["xm rollback add", () => rollbackXmIdentityAdd(edit(xmData(keys[0], keys[1])), account())],
        ["xm rollback remove", () => rollbackXmIdentityRemove(edit(xmData(keys[0], keys[1])), account())],
        ["nomis upsert", () => applyNomisIdentityUpsert(edit(scoreData(keys[0], keys[1])), account())],
        ["nomis remove", () => applyNomisIdentityRemove(edit(scoreData(keys[0], keys[1])), account())],
        ["ethos upsert", () => applyEthosIdentityUpsert(edit(scoreData(keys[0], keys[1])), account())],
        ["ethos remove", () => applyEthosIdentityRemove(edit(scoreData(keys[0], keys[1])), account())],
        [
            "pqc add",
            () => applyPqcIdentityAdd(edit([{ algorithm: name, address: "a", signature: "s", timestamp: 1 }]), account()),
        ],
        ["pqc remove", () => applyPqcIdentityRemove(edit([{ algorithm: name, address: "a" }]), account())],
    ]
}

describe("inheritedKeyRefusal", () => {
    it("refuses every name an object inherits, in the string form a lookup uses", () => {
        for (const name of INHERITED) {
            expect(inheritedKeyRefusal({ chain: name })).toBe(`chain ${JSON.stringify(name)} is a reserved name`)
        }
        expect(inheritedKeyRefusal({ chain: ["__proto__"] })).toBe("chain \"__proto__\" is a reserved name")
    })

    it("takes ordinary chain, subchain and algorithm names", () => {
        expect(inheritedKeyRefusal({ chain: "eth", subchain: "mainnet", algorithm: "falcon" })).toBeNull()
    })
})

describe("identity routines", () => {
    for (const name of INHERITED) {
        for (const at of ["chain", "subchain"] as const) {
            it(`refuse ${name} as a ${at} and leave Object.prototype as it was`, async () => {
                for (const [label, run] of runs(name, at)) {
                    const result = await run()
                    expect([label, result.success]).toEqual([label, false])
                    expect(result.message).toContain("is a reserved name")
                    expect(prototypeKeys()).toEqual(before)
                }
            })
        }
    }

    it("still links an xm identity on an ordinary chain", async () => {
        const gcr = account()
        const result = await applyXmIdentityAdd(edit(xmData("eth", "mainnet")), gcr).catch((e: Error) => ({
            success: false,
            message: e.message,
        }))
        expect(result.message ?? "").not.toContain("is a reserved name")
        expect(prototypeKeys()).toEqual(before)
    })
})
