import { afterEach, expect, it, mock } from "bun:test"
import { createHash } from "node:crypto"
import { cloneDefaultForkConfig } from "@/forks/forkConfig"
import { isForkActive } from "@/forks/forkGates"
import { loadForkConfigFromGenesis } from "@/forks/loadForkConfig"
import { getSharedState } from "@/utilities/sharedState"
import template from "../../../../../docs/mainnet/genesis.template.json"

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
    default: {
        getInstance: async () => ({
            getDataSource: () => ({ getRepository: () => repo }),
        }),
    },
}))
const { hashTLSNotaryTable } = await import("./hashGCR")
const saved = getSharedState.forkConfig
afterEach(() => {
    getSharedState.forkConfig = saved
    rows = [row]
    projected = rows.map(project)
})

it("uses the stored proof hash starting at the configured height", async () => {
    getSharedState.forkConfig = cloneDefaultForkConfig()
    expect(await hashTLSNotaryTable(99)).toBe(
        "f8613afa10e0bef4afbb60f7170b5764283e37ae697754a121815e1ac18c51ac",
    )
    getSharedState.forkConfig.tlsnVerified.activationHeight = 0
    const golden =
        "44b6b32abb0c678ff7eb4a990ec3c35668e672bd2a6373f2fcb1be3702344d4b"
    expect(await hashTLSNotaryTable(100)).toBe(golden)
    loadForkConfigFromGenesis({
        forks: { tlsnProofHash: { activationHeight: 100 } },
    })
    expect(await hashTLSNotaryTable(99)).toBe(golden)
    expect(await hashTLSNotaryTable(100)).toBe(
        "8a4a0c47ba658c84b5018868015a7ce36bc6361a87dd819c70afda210398b6dc",
    )
    loadForkConfigFromGenesis({
        forks: { tlsnProofHash: template.forks.tlsnProofHash },
    })
    expect(isForkActive("tlsnProofHash", 0)).toBe(true)
})

it("rejects a fractional proof hash activation height", () => {
    getSharedState.forkConfig = cloneDefaultForkConfig()
    expect(() =>
        loadForkConfigFromGenesis({
            forks: { tlsnProofHash: { activationHeight: 1.5 } },
        }),
    ).toThrow()
})

it("commits to 4000 proof hashes in token order across nodes", async () => {
    getSharedState.forkConfig = cloneDefaultForkConfig()
    loadForkConfigFromGenesis({
        forks: { tlsnProofHash: template.forks.tlsnProofHash },
    })
    rows = Array.from({ length: 4000 }, (_, i) => ({
        ...row,
        tokenId: String(i),
        proof: i.toString(16).padStart(131072, "0"),
    }))
    projected = rows.map(project)
    const start = performance.now()
    const digest = await hashTLSNotaryTable(1)
    expect(performance.now() - start).toBeLessThan(500)
    projected = rows
        .reverse()
        .map(r => project({ ...r, createdAt: new Date(1) }))
    expect(await hashTLSNotaryTable(1)).toBe(digest)
    rows[1987].proof = "changed"
    projected[1987] = project(rows[1987])
    expect(await hashTLSNotaryTable(1)).not.toBe(digest)
    projected[1987].proofHash = ""
    await expect(hashTLSNotaryTable(1)).rejects.toThrow()
}, 30000)
