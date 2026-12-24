import { afterEach, expect, it, mock } from "bun:test"
import { createHash } from "node:crypto"

const row = {
    tokenId: "a",
    owner: "o",
    domain: "d",
    status: "stored",
    requestHeight: 1,
    expiresAtHeight: 2,
    proof: "abc",
    storageType: "onchain",
    txhash: "t",
    proofTimestamp: "3",
    attestationId: null,
    storedAtHeight: 2,
    createdAt: new Date(0),
}
const sha = (proof: string) => createHash("sha256").update(proof).digest("hex")
const project = ({ proof, createdAt, ...fields }: typeof row) => ({
    ...fields,
    proofHash: sha(proof),
})
let rows = [row]
let projected = rows.map(project)
const repo = {
    find: async ({ select }: { select?: Record<string, boolean> }) => {
        if (!select) return rows
        expect(select.proof).toBeUndefined()
        expect(select.proofHash).toBe(true)
        return projected
    },
}
mock.module("@/model/datasource", () => ({
    dataSource: { getRepository: () => repo },
    default: {
        getInstance: async () => ({
            getDataSource: () => ({ getRepository: () => repo }),
        }),
    },
}))
const { hashTLSNotaryTable } = await import("./hashGCR")
afterEach(() => {
    rows = [row]
    projected = rows.map(project)
})

it("commits to the stored proof hash with no fork scheduled", async () => {
    expect(await hashTLSNotaryTable()).toBe(
        "8a4a0c47ba658c84b5018868015a7ce36bc6361a87dd819c70afda210398b6dc",
    )
})

it("commits to 4000 proof hashes in token order across nodes", async () => {
    rows = Array.from({ length: 4000 }, (_, i) => ({
        ...row,
        tokenId: String(i),
        proof: i.toString(16).padStart(131072, "0"),
    }))
    projected = rows.map(project)
    const start = performance.now()
    const digest = await hashTLSNotaryTable()
    expect(performance.now() - start).toBeLessThan(500)
    projected = rows
        .reverse()
        .map(r => project({ ...r, createdAt: new Date(1) }))
    expect(await hashTLSNotaryTable()).toBe(digest)
    rows[1987].proof = "changed"
    projected[1987] = project(rows[1987])
    expect(await hashTLSNotaryTable()).not.toBe(digest)
    projected[1987].proofHash = ""
    await expect(hashTLSNotaryTable()).rejects.toThrow()
}, 30000)
