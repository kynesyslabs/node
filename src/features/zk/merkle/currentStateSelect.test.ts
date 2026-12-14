/**
 * The newest merkle_tree_state row carries every leaf in tree_snapshot.
 * The attestation root check and the ZK RPC routes read only the root,
 * leaf count and block number, so neither read may ask for tree_snapshot.
 */

/* eslint-disable @typescript-eslint/naming-convention -- classes, read once the module mocks are in place */
import { describe, expect, it, mock, spyOn } from "bun:test"
import { mockLogger } from "@/utilities/testSupport/coreMocks"

mockLogger()

const activeDb: { dataSource?: any } = {}
const datasourceModule = () => ({
    __esModule: true,
    dataSource: { getRepository: (entity: any) => activeDb.dataSource.getRepository(entity) },
    default: { getInstance: async () => ({ getDataSource: () => activeDb.dataSource }) },
})
mock.module("src/model/datasource", datasourceModule)
mock.module("@/model/datasource", datasourceModule)

const { MerkleTreeManager } = await import("./MerkleTreeManager")
const { getCurrentMerkleTreeState } = await import("./updateMerkleTreeAfterBlock")
const { ProofVerifier } = await import("@/features/zk/proof/ProofVerifier")
const { ATTESTATION_CONTEXT_SIGNAL } = await import("@/features/zk/proof/publicSignals")
const { registerZkRoutes } = await import("@/libs/network/zkMerkle")
const { BunServer } = await import("@/libs/network/bunServer")
const { IdentityCommitment } = await import("@/model/entities/GCRv2/IdentityCommitment")
const { MerkleTreeState } = await import("@/model/entities/GCRv2/MerkleTreeState")

const SUMMARY_SELECT = { treeId: true, rootHash: true, leafCount: true, blockNumber: true }
const ROOT_SELECT = { treeId: true, rootHash: true }

/** A real tree state row as saveToDatabase writes it, with a large snapshot. */
function seedState(leafCount: number, blockNumber = 7) {
    const manager = new MerkleTreeManager({ getRepository: () => ({}) } as any, 20, "global")
    const commitments: Array<{ commitmentHash: string; blockNumber: number; leafIndex: number; timestamp: number }> = []
    for (let i = 1; i <= leafCount; i++) {
        // Stored bare-hex, as applyZkCommitmentAdd normalizes it
        const commitmentHash = i.toString(16).padStart(64, "0")
        manager.addCommitment(commitmentHash)
        commitments.push({ commitmentHash, blockNumber: 1, leafIndex: i - 1, timestamp: i })
    }
    const row = {
        treeId: "global",
        rootHash: manager.getRoot(),
        leafCount,
        blockNumber,
        treeSnapshot: { leaves: commitments.map(c => BigInt(`0x${c.commitmentHash}`).toString()) },
    }
    return { row, commitments, canonicalRoot: manager.getRoot() }
}

/** In-memory repository that honors `select` the way Postgres does. */
function fakeDatabase(row: Record<string, unknown> | null, commitments: Array<{ commitmentHash: string; leafIndex: number }> = []) {
    const reads: Array<{ select?: Record<string, boolean> }> = []
    const pick = (source: Record<string, unknown>, select?: Record<string, boolean>) => {
        if (!select) return structuredClone(source)
        const out: Record<string, unknown> = {}
        for (const key of Object.keys(select)) {
            if (key in source) out[key] = structuredClone(source[key])
        }
        return out
    }
    const repo = (entity: unknown) => {
        if (entity === IdentityCommitment) {
            return {
                find: async () => [],
                findOne: async ({ where }: any) =>
                    commitments.find(c => c.commitmentHash === where?.commitmentHash) ?? null,
            }
        }
        if (entity === MerkleTreeState) {
            return {
                findOne: async (opts: any) => {
                    reads.push(opts ?? {})
                    return row ? pick(row, opts?.select) : null
                },
            }
        }
        return { findOne: async () => null, insert: async () => ({}) }
    }
    const dataSource = {
        getRepository: repo,
        transaction: async (...args: unknown[]) =>
            (args.at(-1) as (m: unknown) => Promise<unknown>)({ getRepository: repo }),
    } as any
    return { dataSource, manager: { getRepository: repo } as any, reads }
}

describe("merkle_tree_state reads without tree_snapshot", () => {
    it("getCurrentMerkleTreeState selects only the summary columns and returns no snapshot", async () => {
        const { row } = seedState(1_000)
        const { dataSource, reads } = fakeDatabase(row)
        activeDb.dataSource = dataSource

        const state = await getCurrentMerkleTreeState(dataSource)

        expect(state).toEqual({
            treeId: "global",
            rootHash: row.rootHash,
            leafCount: 1_000,
            blockNumber: 7,
        })
        expect(state && "treeSnapshot" in state).toBe(false)
        expect(reads).toHaveLength(1)
        expect(reads[0].select).toEqual(SUMMARY_SELECT)
        expect(reads[0].select?.treeSnapshot).toBeUndefined()
    })

    it("ProofVerifier root checks select only rootHash on every call path and keep the same verdict", async () => {
        const { row, canonicalRoot } = seedState(500)
        // A stored root in hex still compares equal as a field element.
        row.rootHash = "0x" + BigInt(canonicalRoot).toString(16)
        const { dataSource, manager, reads } = fakeDatabase(row)
        activeDb.dataSource = dataSource

        const pairing = spyOn(ProofVerifier as any, "verifyCryptographically").mockResolvedValue(true)
        try {
            const verifier = new ProofVerifier(dataSource)
            const proof = { pi_a: [], pi_b: [], pi_c: [], protocol: "groth16" }
            const attestation = (root: string) => ({
                proof,
                publicSignals: ["100", ATTESTATION_CONTEXT_SIGNAL, root],
            })

            expect((await verifier.checkIdentityAttestation(attestation(canonicalRoot))).valid).toBe(true)
            expect(await verifier.checkIdentityAttestation(attestation("12345"))).toMatchObject({
                valid: false,
                reason: "Merkle root does not match current tree state",
            })
            expect((await verifier.verifyIdentityAttestation(attestation(canonicalRoot), manager)).valid).toBe(true)
            expect((await verifier.verifyIdentityAttestation(attestation(canonicalRoot))).valid).toBe(true)

            expect(reads).toHaveLength(4)
            for (const opts of reads) {
                expect(opts.select).toEqual(ROOT_SELECT)
                expect(opts.select?.treeSnapshot).toBeUndefined()
            }
        } finally {
            pairing.mockRestore()
        }
    })

    it("the unauthenticated /zk/merkle-root and /zk/merkle/proof/:commitment routes never select tree_snapshot", async () => {
        const { row, commitments } = seedState(1_000, 12)
        const { dataSource, reads } = fakeDatabase(row, commitments)
        activeDb.dataSource = dataSource

        const server = new BunServer(0, "127.0.0.1")
        registerZkRoutes(server)
        const get = (path: string) => (server as any).handleRequest(new Request(`http://127.0.0.1${path}`))

        const rootResponse = await get("/zk/merkle-root")
        expect(rootResponse.status).toBe(200)
        expect(await rootResponse.json()).toEqual({ rootHash: row.rootHash, blockNumber: 12, leafCount: 1_000 })

        const proofResponse = await get(`/zk/merkle/proof/${commitments[0].commitmentHash}`)
        expect(proofResponse.status).toBe(200)
        expect(await proofResponse.json()).toMatchObject({
            proof: { root: row.rootHash, leafIndex: 0 },
        })

        // Only MerkleTreeManager.initialize() rebuilds the tree from tree_snapshot;
        // the state reads made by the routes must all exclude it.
        const stateReads = reads.slice(1)
        expect(stateReads.length).toBeGreaterThanOrEqual(3)
        for (const opts of stateReads) {
            expect(opts.select).toEqual(SUMMARY_SELECT)
            expect(opts.select?.treeSnapshot).toBeUndefined()
        }
    })
})
