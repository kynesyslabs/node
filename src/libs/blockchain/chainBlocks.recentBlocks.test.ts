import { beforeEach, expect, it, spyOn } from "bun:test"
import * as chainDb from "./chainDb"
import { getSharedState } from "src/utilities/sharedState"

const rows = new Map<number, any>()
let reads = 0
let release: (() => void) | null = null
let held: Promise<void> | null = null
const repo = {
    findOneBy: async ({ number, hash }: { number?: number; hash?: string }) => {
        reads++
        const row = hash ? [...rows.values()].find(r => r.hash === hash) : rows.get(number!)
        const found = row ? structuredClone(row) : null
        if (held) await held
        return found
    },
    query: async (_sql: string, [number, , signer, signature]: [number, string, string, string]) => {
        const row = rows.get(number)
        if (!row || row.validation_data.signatures[signer]) return [[], 0]
        row.validation_data.signatures[signer] = signature
        return [[{ id: row.id }], 1]
    },
}
spyOn(chainDb, "getBlocksRepo").mockReturnValue(repo as any)
const { addBlockSignature, forgetRecentBlocks, getBlockByHash, getBlockByNumber } = await import("./chainBlocks")

const row = (number: number) => ({
    id: number, number, hash: `h${number}`, status: "confirmed", proposer: "p", next_proposer: "n",
    content: { timestamp: number }, validation_data: { signatures: { a: "sig-a" } }, attrs: null,
})

beforeEach(() => {
    rows.clear()
    for (let n = 1; n <= 10; n++) rows.set(n, row(n))
    reads = 0
    held = null
    forgetRecentBlocks()
    getSharedState.lastBlockNumber = 10
})

it("reads each of the last three blocks once and older blocks every time", async () => {
    for (let i = 0; i < 3; i++) for (const n of [10, 9, 8]) expect((await getBlockByNumber(n)).hash).toBe(`h${n}`)
    expect(reads).toBe(3)
    await getBlockByNumber(7)
    await getBlockByNumber(7)
    expect(reads).toBe(5)
})

it("hands out copies, so a caller's change does not reach the next reader", async () => {
    const first = await getBlockByNumber(10)
    first.validation_data.signatures.x = "mine"
    const second = await getBlockByNumber(10)
    second.content.timestamp = 0
    const third = await getBlockByNumber(10)
    expect(third.validation_data.signatures).toEqual({ a: "sig-a" })
    expect(third.content.timestamp).toBe(10)
})

it("shows a signature added to a stored block on the next read", async () => {
    await getBlockByNumber(10)
    expect(await addBlockSignature(10, "h10", "b", "sig-b")).toBe(true)
    expect((await getBlockByNumber(10)).validation_data.signatures).toEqual({ a: "sig-a", b: "sig-b" })
})

it("does not keep a row that was read while a signature was being added", async () => {
    held = new Promise<void>(resolve => (release = resolve))
    const slowRead = getBlockByNumber(10)
    await Promise.resolve()
    held = null
    await addBlockSignature(10, "h10", "b", "sig-b")
    release!()
    expect((await slowRead).validation_data.signatures).toEqual({ a: "sig-a" })
    expect((await getBlockByNumber(10)).validation_data.signatures).toEqual({ a: "sig-a", b: "sig-b" })
})

it("does not keep a block above the head or a missing one", async () => {
    getSharedState.lastBlockNumber = 5
    await getBlockByNumber(9)
    await getBlockByNumber(9)
    expect(await getBlockByNumber(99)).toBeNull()
    expect(await getBlockByNumber(99)).toBeNull()
    expect(reads).toBe(4)
})

it("serves a recent block by hash from either lookup, and sees a patched signature", async () => {
    expect((await getBlockByHash("h10")).number).toBe(10)
    expect((await getBlockByNumber(10)).hash).toBe("h10")
    await getBlockByNumber(9)
    expect((await getBlockByHash("h9")).number).toBe(9)
    expect(reads).toBe(2)

    await getBlockByHash("h3")
    await getBlockByHash("h3")
    expect(await getBlockByHash("missing")).toBeNull()
    expect(reads).toBe(5)

    await addBlockSignature(10, "h10", "b", "sig-b")
    expect((await getBlockByHash("h10")).validation_data.signatures).toEqual({ a: "sig-a", b: "sig-b" })
})
