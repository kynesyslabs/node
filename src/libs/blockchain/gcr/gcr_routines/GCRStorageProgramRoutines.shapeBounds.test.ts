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
import { GCRStorageProgramRoutines } from "./GCRStorageProgramRoutines"

const OWNER = "0x" + "aa".repeat(32)
const ADDRESS = "stor-" + "ab".repeat(20)
const MAX = 1048576

function nested(levels: number): unknown {
    let value: unknown = 1
    for (let i = 0; i < levels; i++) value = { d: value }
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
