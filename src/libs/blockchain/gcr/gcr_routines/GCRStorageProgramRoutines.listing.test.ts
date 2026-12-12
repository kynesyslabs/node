/**
 * Storage program lists (by owner, by name) read one bounded page of list
 * columns: the page size is clamped whatever the caller sends, program
 * bodies are never selected, and LIKE wildcards in a search term are literal.
 */

import { describe, expect, it, mock } from "bun:test"

mock.module("src/utilities/logger", () => ({
    __esModule: true,
    default: { debug: () => {}, info: () => {}, warning: () => {}, error: () => {}, only: () => {} },
}))

import { GCRStorageProgramRoutines, listWindow } from "./GCRStorageProgramRoutines"

const OWNER = "0x" + "aa".repeat(32)
const HEAVY = ["data", "metadata", "interactionTxs", "acl"]

function queryBuilder() {
    const calls: Record<string, unknown[][]> = {}
    const qb: Record<string, (...args: unknown[]) => unknown> = {}
    for (const name of ["select", "where", "andWhere", "orderBy", "take", "skip"]) {
        calls[name] = []
        qb[name] = (...args: unknown[]) => {
            calls[name].push(args)
            return qb
        }
    }
    qb.getMany = async () => []
    return { qb, calls }
}

function repository() {
    const { qb, calls } = queryBuilder()
    const finds: Array<Record<string, unknown>> = []
    const repo = {
        createQueryBuilder: () => qb,
        find: async (options: Record<string, unknown>) => {
            finds.push(options)
            return []
        },
    }
    return { repo: repo as any, calls, finds }
}

describe("storage program list paging", () => {
    it("clamps limit to [1, 200] and offset to >= 0 for any input", () => {
        const cases: Array<[unknown, unknown, number, number]> = [
            [1e9, -5, 200, 0],
            ["1000", "7", 200, 7],
            ["abc", Number.NaN, 50, 0],
            [0, 3.9, 1, 3],
            [Infinity, Infinity, 50, 0],
            [undefined, undefined, 50, 0],
        ]
        for (const [limit, offset, wantLimit, wantOffset] of cases) {
            expect(listWindow({ limit, offset }, 50)).toEqual({
                limit: wantLimit,
                offset: wantOffset,
            })
        }
    })

    it("search pages through SQL with the clamped window", async () => {
        const { repo, calls } = repository()
        await GCRStorageProgramRoutines.searchStorageProgramsByName("cfg", repo, {
            limit: 1e9,
            offset: -1,
        })
        expect(calls.take).toEqual([[200]])
        expect(calls.skip).toEqual([[0]])
    })
})

describe("storage program list columns", () => {
    it("search and both by-owner paths never select program bodies", async () => {
        const { repo, calls, finds } = repository()
        await GCRStorageProgramRoutines.searchStorageProgramsByName("cfg", repo)
        await GCRStorageProgramRoutines.getStorageProgramsByOwner(OWNER, repo)
        await GCRStorageProgramRoutines.getStorageProgramsByOwner(OWNER, repo, OWNER)

        expect(calls.select.length).toBe(2)
        for (const [columns] of calls.select as string[][][]) {
            expect(columns).toContain("sp.storageAddress")
            for (const heavy of HEAVY) expect(columns).not.toContain(`sp.${heavy}`)
        }
        expect(finds.length).toBe(1)
        const select = finds[0].select as string[]
        expect(select).toContain("storageAddress")
        for (const heavy of HEAVY) expect(select).not.toContain(heavy)
        expect(finds[0].take).toBe(200)
    })
})

describe("storage program name search", () => {
    it("matches %, _ and \\ in the term literally", async () => {
        const { repo, calls } = repository()
        await GCRStorageProgramRoutines.searchStorageProgramsByName("a%b_c\\d", repo)
        const [sql, params] = calls.where[0] as [string, { pattern: string }]
        expect(sql).toContain("ESCAPE")
        expect(params.pattern).toBe("%a\\%b\\_c\\\\d%")
    })

    it("keeps exact match as a plain equality", async () => {
        const { repo, calls } = repository()
        await GCRStorageProgramRoutines.searchStorageProgramsByName("a%b", repo, {
            exactMatch: true,
        })
        expect(calls.where[0]).toEqual(["sp.programName = :name", { name: "a%b" }])
    })
})

describe("storage read ACL predicate", () => {
    const bare = "ab".repeat(32)
    const canonical = "0x" + bare

    for (const requesterAddress of [bare, canonical, canonical.toUpperCase()]) {
        it(`binds both spellings for ${requesterAddress}`, async () => {
            const { repo, calls } = repository()
            await GCRStorageProgramRoutines.searchStorageProgramsByName("cfg", repo, { requesterAddress })
            await GCRStorageProgramRoutines.getStorageProgramsByOwner(OWNER, repo, requesterAddress)
            const predicates = calls.andWhere.filter(([, params]) => params !== undefined)
            expect(predicates).toHaveLength(2)
            for (const [, params] of predicates) {
                expect(params).toEqual({ canonicalKey: canonical, bareKey: bare })
            }
        })
    }

    it("checks containment before expanding legacy ACL arrays", async () => {
        const { repo, calls } = repository()
        await GCRStorageProgramRoutines.searchStorageProgramsByName("cfg", repo, { requesterAddress: bare })
        const sql = calls.andWhere.find(([, params]) => params !== undefined)![0] as string
        for (const list of ["sp.acl->'blacklisted'", "sp.acl->'allowed'", "def->'members'"]) {
            for (const key of ["canonicalKey", "bareKey"]) {
                expect(sql).toContain(`${list} @> to_jsonb(CAST(:${key} AS text))`)
            }
            expect(sql).toContain(`(${list})::text COLLATE "C" ~ '[A-FX]'`)
        }
    })
})
