/**
 * Under `storageAclCap` a Storage Program ACL keeps its shape and bounds on
 * create and on updateAcl: at most 8 KiB and 128 entries, addresses in
 * lowercase hex. Dormant, apply stores what it stored before.
 */

import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test"

mock.module("src/utilities/logger", () => ({
    __esModule: true,
    default: { debug: () => {}, info: () => {}, warning: () => {}, error: () => {}, only: () => {} },
}))

import { storage } from "@kynesyslabs/demosdk"
import { GCRStorageProgram } from "@/model/entities/GCRv2/GCR_StorageProgram"
import { cloneDefaultForkConfig } from "@/forks/forkConfig"
import { getSharedState } from "@/utilities/sharedState"
import { GCRStorageProgramRoutines } from "./GCRStorageProgramRoutines"
import {
    STORAGE_ACL_MAX_BYTES,
    STORAGE_ACL_MAX_ENTRIES,
    STORAGE_ACL_MAX_GROUPS,
    storageAclRefusal,
} from "./storageAclRules"

const OWNER = "0x" + "aa".repeat(32)
const ADDRESS = "stor-" + "ab".repeat(20)
const address = (i: number) => "0x" + i.toString(16).padStart(64, "0")

function program(): GCRStorageProgram {
    const p = new GCRStorageProgram()
    Object.assign(p, {
        storageAddress: ADDRESS, owner: OWNER, programName: "probe", encoding: "json",
        data: { n: 1 }, sizeBytes: 7, acl: { mode: "owner" }, metadata: null,
        storageLocation: "onchain", ipfsCid: null, salt: null, createdByTx: "tx_create",
        lastModifiedByTx: "tx_create", interactionTxs: ["tx_create"], totalFeesPaid: 1n,
        isDeleted: false, deletedByTx: null,
    })
    return p
}

function edit(operation: string, variables: Record<string, unknown>): any {
    return {
        type: "storageProgram",
        target: ADDRESS,
        isRollback: false,
        txhash: "tx_1",
        context: {
            operation,
            sender: OWNER,
            data: { variables: { operation, storageAddress: ADDRESS, programName: "probe", ...variables }, metadata: null },
        },
    }
}

const create = (acl: unknown) =>
    GCRStorageProgramRoutines.apply(edit("CREATE_STORAGE_PROGRAM", { data: { a: 1 }, acl }), null, false)
const updateAcl = (acl: unknown, simulate = false) =>
    GCRStorageProgramRoutines.apply(edit("UPDATE_ACCESS_CONTROL", { acl }), program(), simulate)

function capped(active: boolean): void {
    getSharedState.forkConfig = cloneDefaultForkConfig()
    getSharedState.forkConfig.txShapeBinding.activationHeight = 0
    getSharedState.forkConfig.storageAclCap.activationHeight = active ? 0 : null
    getSharedState.lastBlockNumber = 100
}

let saved: unknown
beforeEach(() => {
    saved = getSharedState.forkConfig
})
afterEach(() => {
    getSharedState.forkConfig = saved as never
})

describe("storageAclRefusal", () => {
    it("accepts the ACLs the SDK builds", () => {
        const a = address(1)
        const b = address(2).slice(2)
        for (const acl of [
            storage.StorageProgram.publicACL(),
            storage.StorageProgram.privateACL(),
            storage.StorageProgram.blacklistACL("public", [a]),
            storage.StorageProgram.blacklistACL("restricted", [a], [b]),
            storage.StorageProgram.restrictedACL([a, b]),
            storage.StorageProgram.groupACL({
                admins: { members: [a], permissions: ["read", "write", "delete"] },
                viewers: { members: [b], permissions: ["read"] },
            }),
            JSON.parse(JSON.stringify({ mode: "public", allowed: undefined, blacklisted: [a], groups: undefined })),
        ]) {
            expect(storageAclRefusal(acl)).toBeNull()
        }
    })

    it("refuses an ACL past its bytes, entries or groups", () => {
        const many = Array.from({ length: STORAGE_ACL_MAX_ENTRIES + 1 }, (_, i) => address(i).slice(0, 34))
        expect(storageAclRefusal({ mode: "restricted", allowed: many })).toContain("entries")
        const half = many.slice(0, 70)
        expect(storageAclRefusal({ mode: "restricted", allowed: half, groups: { g: { members: half, permissions: ["read"] } } }))
            .toContain("entries")
        const wide = Array.from({ length: 40 }, (_, i) => address(i).replace(/0{60}/, "f".repeat(200)))
        expect(storageAclRefusal({ mode: "restricted", allowed: wide })).toContain(`more than ${STORAGE_ACL_MAX_BYTES}`)
        const groups = Object.fromEntries(
            Array.from({ length: STORAGE_ACL_MAX_GROUPS + 1 }, (_, i) => [`g${i}`, { members: [], permissions: ["read"] }]),
        )
        expect(storageAclRefusal({ mode: "restricted", groups })).toContain("groups")
    })

    it("refuses entries outside lowercase hex, which the lookup would expand one by one", () => {
        for (const entry of [address(1).toUpperCase(), "0X" + address(1).slice(2), "alice", "", 7, null]) {
            expect(storageAclRefusal({ mode: "public", blacklisted: [entry] })).not.toBeNull()
            expect(storageAclRefusal({ mode: "restricted", groups: { g: { members: [entry], permissions: ["read"] } } }))
                .not.toBeNull()
        }
    })

    it("refuses a malformed ACL", () => {
        for (const acl of [
            null, [], "owner", { mode: "private" }, { mode: "owner", extra: 1 },
            { mode: "restricted", allowed: "0xab" },
            { mode: "restricted", groups: [] },
            { mode: "restricted", groups: { g: { members: [], permissions: ["admin"] } } },
            { mode: "restricted", groups: { g: { members: [], permissions: ["read", "read"] } } },
            { mode: "restricted", groups: { g: { members: [], permissions: ["read"], note: "x" } } },
            { mode: "restricted", groups: { ["n".repeat(65)]: { members: [], permissions: ["read"] } } },
        ]) {
            expect(storageAclRefusal(acl)).not.toBeNull()
        }
    })
})

describe("storage ACL under storageAclCap", () => {
    const large = { mode: "restricted", allowed: Array.from({ length: 200 }, (_, i) => address(i)) }

    it("refuses a large ACL on create and on updateAcl, also when simulated for admission", async () => {
        capped(true)
        const created = await create(large)
        expect(created.success).toBe(false)
        expect(created.message).toContain("bytes")
        expect((await updateAcl(large)).success).toBe(false)
        expect((await updateAcl(large, true)).success).toBe(false)
        expect((await updateAcl({ mode: "public", blacklisted: [address(3)] })).success).toBe(true)
        expect((await create({ mode: "restricted", allowed: [address(4)] })).success).toBe(true)
    })

    it("stores what it stored before while dormant", async () => {
        capped(false)
        expect((await create(large)).success).toBe(true)
        expect((await updateAcl(large)).success).toBe(true)
    })
})
