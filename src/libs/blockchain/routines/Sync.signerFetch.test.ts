/**
 * A synced block short of transactions asks its signers for the rest. The
 * signature map is not covered by the block hash, so only the signers the
 * height admits whose signature counts are asked, each once, a few at a time
 * under one deadline.
 */

import { afterEach, beforeEach, describe, expect, it, jest, mock, spyOn } from "bun:test"

mock.module("src/utilities/logger", () => ({
    __esModule: true,
    default: {
        debug: jest.fn(),
        info: jest.fn(),
        warn: jest.fn(),
        warning: jest.fn(),
        error: jest.fn(),
        only: jest.fn(),
        custom: jest.fn(),
    },
}))

let members: string[] = []
let ruleError: Error | null = null
mock.module("../validation/signerRule", () => ({
    signerRuleOf: async () => {
        if (ruleError) throw ruleError
        return { bound: true, members, threshold: 1 }
    },
}))

// Same import order as Sync.verification.test.ts: Sync and PeerManager import
// each other through the chain modules.
await import("../chain")
await import("../gcr/handleGCR")
const { default: PeerManager } = await import("@/libs/peer/PeerManager")
const { fetchMissingFromSigners, signerFetchList } = await import("./Sync")
const { default: TxValidatorPool } = await import("../validation/txValidatorPool")

// Well-formed signatures; the stubbed verify passes only the first
const GOOD = "ab".repeat(64)
const BOGUS = "cd".repeat(64)

const MEMBERS = ["0xaa", "0xbb", "0xcc"]
type FakePeer = { identity: string; longCall: (...args: unknown[]) => Promise<unknown> }

function block(signers: string[], ordered = ["t1", "t2"], bogus: string[] = []) {
    return {
        number: 10,
        hash: "h10",
        content: { ordered_transactions: ordered },
        validation_data: {
            signatures: Object.fromEntries([...signers.map(s => [s, GOOD]), ...bogus.map(s => [s, BOGUS])]),
        },
    } as never
}

function peers(longCall: (id: string) => Promise<unknown>) {
    const table = new Map<string, FakePeer>()
    spyOn(PeerManager.getInstance(), "getPeer").mockImplementation(((id: string) => {
        const key = id.toLowerCase()
        if (!table.has(key)) table.set(key, { identity: key, longCall: () => longCall(key) })
        return table.get(key)
    }) as never)
    return table
}

beforeEach(() => {
    spyOn(TxValidatorPool.getInstance(), "verify").mockImplementation((async (req: { signature: Uint8Array }) =>
        req.signature[0] === 0xab) as never)
})

afterEach(() => {
    ruleError = null
    mock.restore()
})

describe("signerFetchList", () => {
    it("asks only admitted signers, each once, never the serving peer", async () => {
        members = MEMBERS
        peers(async () => ({ result: 404 }))
        const foreign = Array.from({ length: 1000 }, (_, i) => `0x${(0x1000 + i).toString(16)}`)
        const signers = [...foreign, "0xAA", "0xaa", "0xbb", "0xcc"]
        const served = { identity: "0xcc" } as never

        const list = await signerFetchList(block(signers), served)

        expect(list.map(p => p.identity)).toEqual(["0xaa", "0xbb"])
    })

    it("asks no admitted member whose signature did not count", async () => {
        members = MEMBERS
        peers(async () => ({ result: 404 }))
        const list = await signerFetchList(block(["0xaa"], ["t1"], ["0xbb", "0xcc"]))
        expect(list.map(p => p.identity)).toEqual(["0xaa"])
    })

    it("gives up on signature checks that outlast the deadline, and starts none past it", async () => {
        members = MEMBERS
        peers(async () => ({ result: 404 }))
        spyOn(TxValidatorPool.getInstance(), "verify").mockImplementation((() => new Promise(() => {})) as never)
        const started = Date.now()
        expect(await signerFetchList(block(MEMBERS), undefined, Date.now() + 100)).toEqual([])
        expect(Date.now() - started).toBeLessThan(1000)
        expect(await signerFetchList(block(MEMBERS), undefined, Date.now() - 1)).toEqual([])
    })

    it("asks nobody when the signer set cannot be read", async () => {
        ruleError = new Error("db down")
        peers(async () => ({ result: 404 }))
        expect(await signerFetchList(block(MEMBERS))).toEqual([])
    })
})

describe("fetchMissingFromSigners", () => {
    it("returns at the deadline when signers stall", async () => {
        members = MEMBERS
        peers(() => new Promise(() => {}))
        const started = Date.now()

        const missing = await fetchMissingFromSigners(block(MEMBERS), [], undefined, Date.now() + 200)

        expect(Date.now() - started).toBeLessThan(1500)
        expect([...missing].sort()).toEqual(["t1", "t2"])
    })

    it("stops asking once a signer serves every missing tx", async () => {
        members = MEMBERS
        const asked: string[] = []
        peers(async id => {
            asked.push(id)
            return { result: 200, response: [{ hash: "t1" }, { hash: "t2" }] }
        })
        const txs: never[] = []

        const missing = await fetchMissingFromSigners(block(MEMBERS), txs, undefined, Date.now() + 5_000)

        expect(missing.size).toBe(0)
        expect((txs as { hash: string }[]).map(t => t.hash).sort()).toEqual(["t1", "t2"])
        // Up to the concurrency limit start together; none starts after the set is complete
        expect(asked.length).toBeLessThanOrEqual(MEMBERS.length)
    })
})
