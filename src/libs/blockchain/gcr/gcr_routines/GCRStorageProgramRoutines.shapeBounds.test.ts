/**
 * Every stored program has a leaf in the storage state root. Under
 * `txShapeBinding` a create or write stores only data and metadata that have
 * one: nested at most 64 deep whatever the encoding, binary data as a string,
 * metadata as an object, data and metadata together within the size cap.
 * Dormant, apply judges as before, but a value of any depth is judged without
 * touching the call stack.
 */

import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test"

mock.module("src/utilities/logger", () => ({
    __esModule: true,
    default: { debug: () => {}, info: () => {}, warning: () => {}, error: () => {}, only: () => {} },
}))

import { GCRStorageProgram } from "@/model/entities/GCRv2/GCR_StorageProgram"
import { cloneDefaultForkConfig } from "@/forks/forkConfig"
import { getSharedState } from "@/utilities/sharedState"
import { storageProgramLeafHex } from "@/libs/blockchain/finality/storageRecord"
import { GCRStorageProgramRoutines, STORAGE_PROGRAM_MAX_OBJECT_MEMBERS } from "./GCRStorageProgramRoutines"
import { storagePayloadRefusal } from "@/libs/blockchain/validation/txShapeRules"

const OWNER = "0x" + "aa".repeat(32)
const ADDRESS = "stor-" + "ab".repeat(20)
const MAX = 1048576

function nested(levels: number): unknown {
    let value: unknown = 1
    for (let i = 0; i < levels; i++) value = { d: value }
    return value
}

/** Index-named members: the shape whose reads cost the most per byte. */
function sparse(members: number): Record<string, number> {
    const value: Record<string, number> = {}
    for (let i = 0; i < members; i++) value[String(i * 1000 + 7)] = 0
    return value
}

function program(): GCRStorageProgram {
    const p = new GCRStorageProgram()
    Object.assign(p, {
        storageAddress: ADDRESS, owner: OWNER, programName: "probe", encoding: "json",
        data: { n: 1 }, sizeBytes: 7, acl: { mode: "owner" }, metadata: { kept: true },
        storageLocation: "onchain", ipfsCid: null, salt: null, createdByTx: "tx_create",
        lastModifiedByTx: "tx_create", interactionTxs: ["tx_create"], totalFeesPaid: 1n,
        isDeleted: false, deletedByTx: null,
    })
    return p
}

function edit(operation: string, variables: Record<string, unknown>, metadata: unknown = null): any {
    return {
        type: "storageProgram",
        target: ADDRESS,
        isRollback: false,
        txhash: "tx_1",
        context: {
            operation,
            sender: OWNER,
            data: { variables: { operation, storageAddress: ADDRESS, programName: "probe", ...variables }, metadata },
        },
    }
}

const create = (variables: Record<string, unknown>, metadata: unknown = null) =>
    GCRStorageProgramRoutines.apply(edit("CREATE_STORAGE_PROGRAM", variables, metadata), null, false)
const write = (p: GCRStorageProgram, variables: Record<string, unknown>, metadata: unknown = null) =>
    GCRStorageProgramRoutines.apply(edit("WRITE_STORAGE", variables, metadata), p, false)

function bound(active: boolean): void {
    getSharedState.forkConfig = cloneDefaultForkConfig()
    getSharedState.forkConfig.txShapeBinding.activationHeight = active ? 0 : null
    getSharedState.lastBlockNumber = 100
}

let saved: unknown
beforeEach(() => {
    saved = getSharedState.forkConfig
})
afterEach(() => {
    getSharedState.forkConfig = saved as never
})

describe("storage shape bounds under txShapeBinding", () => {
    beforeEach(() => bound(true))

    it("refuses metadata nested deeper than 64 levels on create and write", async () => {
        const deep = { m: nested(64) }
        const created = await create({ data: { a: 1 } }, deep)
        expect(created.success).toBe(false)
        expect(created.message).toContain("Metadata nesting depth exceeds maximum 64")
        const p = program()
        const written = await write(p, { data: { a: 1 } }, deep)
        expect(written.success).toBe(false)
        expect(p.metadata).toEqual({ kept: true })
    })

    it("refuses binary data that is not a string, however deep", async () => {
        const flat = await create({ encoding: "binary", data: { a: 1 } })
        expect(flat.success).toBe(false)
        expect(flat.message).toContain("base64")
        const deep = await create({ encoding: "binary", data: nested(20_000) })
        expect(deep.success).toBe(false)
        expect(deep.message).toContain("nesting depth")
    })

    it("refuses metadata that is not an object", async () => {
        for (const metadata of [["a"], "text", 5]) {
            const result = await create({ data: { a: 1 } }, metadata)
            expect(result.success).toBe(false)
            expect(result.message).toBe("Storage program metadata must be an object")
        }
    })

    it("counts metadata toward the size cap, merged metadata on a write", async () => {
        const half = "x".repeat(MAX / 2)
        const created = await create({ data: { half } }, { half })
        expect(created.success).toBe(false)
        expect(created.message).toContain("Data and metadata size")

        const p = program()
        p.metadata = { first: "y".repeat(MAX / 2) }
        const written = await write(p, { data: { a: 1 } }, { second: "z".repeat(MAX / 2) })
        expect(written.success).toBe(false)
        expect(written.message).toContain("Data and metadata size")
    })

    it("stores data and metadata 64 levels deep, and they have a leaf", async () => {
        const result = await create({ data: nested(63) }, { m: nested(62) })
        expect(result.success).toBe(true)
        expect(storageProgramLeafHex(result.storageProgram!)).toMatch(/^[0-9a-f]{64}$/)
        const p = program()
        const written = await write(p, { data: { a: 1 } }, { added: 1 })
        expect(written.success).toBe(true)
        expect(p.metadata).toEqual({ kept: true, added: 1 })
    })
})

describe("storage shape bounds while dormant", () => {
    beforeEach(() => bound(false))

    it("stores what it stored before", async () => {
        const result = await create({ encoding: "binary", data: { a: 1 } }, { m: nested(70) })
        expect(result.success).toBe(true)
    })

    it("refuses deep JSON data without overflowing the stack", async () => {
        const result = await create({ data: nested(20_000) })
        expect(result.success).toBe(false)
        expect(result.message).toContain("nesting depth")
    })

    it("merges metadata on a write as before", async () => {
        const p = program()
        const written = await write(p, { data: { a: 1 } }, { added: { x: 1 } })
        expect(written.success).toBe(true)
        expect(p.metadata).toEqual({ kept: true, added: { x: 1 } })
    })
})

describe("storage metadata under storageMetadataCap", () => {
    const META_MAX = 65536
    // A JSON object of exactly `bytes` bytes once stringified.
    const metadataOf = (bytes: number) => ({ b: "x".repeat(bytes - '{"b":""}'.length) })

    function capped(active: boolean): void {
        bound(true)
        getSharedState.forkConfig.storageMetadataCap.activationHeight = active ? 0 : null
    }

    it("creates with metadata up to the cap and refuses one byte more", async () => {
        capped(true)
        expect((await create({ data: { a: 1 } }, metadataOf(META_MAX))).success).toBe(true)
        const over = await create({ data: { a: 1 } }, metadataOf(META_MAX + 1))
        expect(over.success).toBe(false)
        expect(over.message).toContain(`${META_MAX + 1} bytes`)
    })

    it("refuses a write whose merged metadata outgrows the cap, though each part fits", async () => {
        capped(true)
        const p = program()
        p.metadata = { first: "x".repeat(40_000) }
        const merged = await write(p, { data: { n: 2 } }, { second: "y".repeat(40_000) })
        expect(merged.success).toBe(false)
        expect(merged.message).toContain("stored")
        expect((await write(program(), { data: { n: 2 } }, { second: "y".repeat(40_000) })).success).toBe(true)
    })

    it("keeps the old rule while dormant: metadata only shares the 1 MiB with the data", async () => {
        capped(false)
        expect((await create({ data: { a: 1 } }, metadataOf(500_000))).success).toBe(true)
    })
})

describe("storage ACL key comparisons", () => {
    const bare = "ab".repeat(32)
    const key = "0x" + bare
    const read = GCRStorageProgramRoutines.checkReadPermission

    it("applies public exclusions to canonical keys", () => {
        const p = program()
        p.acl = { mode: "public", blacklisted: [key] }
        expect(read(p, key)).toBe(false)
        expect(read(p, bare)).toBe(false)
        expect(read(p, OWNER)).toBe(true)
        expect(read(p)).toBe(true)
    })

    it("matches stored readers and groups and gives exclusions precedence", () => {
        const p = program()
        p.acl = { mode: "restricted", allowed: [bare.toUpperCase()] }
        expect(read(p, key)).toBe(true)
        expect(read(p)).toBe(false)
        p.acl.allowed = []
        p.acl.groups = { team: { members: [key], permissions: ["read"] } }
        expect(read(p, bare)).toBe(true)
        p.acl.blacklisted = [bare.toUpperCase()]
        expect(read(p, key)).toBe(false)
        expect(read(p, OWNER.slice(2))).toBe(true)
    })

    for (const operation of ["WRITE_STORAGE", "DELETE_STORAGE_PROGRAM", "SET_FIELD"]) {
        for (const active of [false, true]) {
            it(`${operation} requires exact owner and group keys with txShapeBinding=${active}`, async () => {
                bound(active)
                const p = program()
                p.acl = {
                    mode: "restricted",
                    groups: { team: { members: [bare], permissions: ["write", "delete"] } },
                }
                const variables = operation === "SET_FIELD"
                    ? { field: "n", value: 2 }
                    : { data: { n: 2 } }
                for (const sender of [key, OWNER.slice(2)]) {
                    const e = edit(operation, variables)
                    e.context.sender = sender
                    const result = await GCRStorageProgramRoutines.apply(e, p, true)
                    expect(result.success).toBe(false)
                    expect(result.message).toContain("No permission")
                }
            })
        }
    }
})

describe("storage object members", () => {
    beforeEach(() => bound(true))
    const MAX_MEMBERS = STORAGE_PROGRAM_MAX_OBJECT_MEMBERS

    it("creates a program at the member bound and refuses one member more, nested or not", async () => {
        expect((await create({ data: sparse(MAX_MEMBERS) })).success).toBe(true)
        const flat = await create({ data: sparse(MAX_MEMBERS + 1) })
        expect(flat.success).toBe(false)
        expect(flat.message).toContain(`more than ${MAX_MEMBERS} object members`)
        const half = MAX_MEMBERS / 2
        const nestedOver = await create({ data: { a: sparse(half), b: [sparse(half)] } })
        expect(nestedOver.success).toBe(false)
    })

    it("refuses metadata over the bound on a write", async () => {
        const p = program()
        const written = await write(p, { data: { a: 1 } }, sparse(MAX_MEMBERS + 1))
        expect(written.success).toBe(false)
        expect(p.metadata).toEqual({ kept: true })
    })

    it("refuses a field write that takes the data past the bound", async () => {
        const p = program()
        p.data = sparse(MAX_MEMBERS)
        const result = await GCRStorageProgramRoutines.apply(edit("SET_FIELD", { field: "extra", value: 1 }), p, false)
        expect(result.success).toBe(false)
        expect(result.message).toContain("object members")
        expect(Object.keys(p.data as object)).toHaveLength(MAX_MEMBERS)
    })

    it("refuses data of many small values, empty containers or numbers", async () => {
        const empties = await create({ data: { list: Array.from({ length: 70000 }, () => ({})) } })
        expect(empties.success).toBe(false)
        expect(empties.message).toContain("more than 65536 JSON values")
        const numbers = await create({ data: { list: Array.from({ length: 70000 }, () => 0) } })
        expect(numbers.success).toBe(false)
        expect((await create({ data: { list: Array.from({ length: 60000 }, () => 0) } })).success).toBe(true)
    })

    it("is refused at admission too", () => {
        const tx = (data: unknown) => ({ content: { type: "storageProgram", data: ["storageProgram", { data }] } }) as never
        expect(storagePayloadRefusal(tx(sparse(MAX_MEMBERS)))).toBeNull()
        expect(storagePayloadRefusal(tx(sparse(MAX_MEMBERS + 1)))).toContain("object members")
        expect(storagePayloadRefusal(tx([Array.from({ length: 70000 }, () => [])]))).toContain("JSON values")
    })
})
