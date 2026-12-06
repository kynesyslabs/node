/**
 * Under `zkProofBudget` a block checks at most ZK_PROOF_CHECKS_PER_BLOCK ZK
 * attestation proofs. The checks that need no pairing come first and use
 * none of the budget, a repeat of a nullifier the block has already claimed
 * among them; an attestation past the budget fails and can be sent again.
 * Below the fork height every proof is checked, so old blocks replay the
 * same way.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import { mockDatasource, mockLogger } from "@/utilities/testSupport/coreMocks"
import type { ForkConfigByName } from "@/forks/forkConfig"
import template from "../../docs/mainnet/genesis.template.json"
import devnet from "../../testing/devnet/genesis.devnet.json"

const ROOT = "456"
/** Nullifiers the used-nullifier table holds. */
const spent = new Set<string>()

// One repository for both tables the verifier reads: the tree state by
// treeId, a used nullifier by its hash.
mockDatasource({
    findOne: async ({ where }: { where: { treeId?: string; nullifierHash?: string } }) => {
        if (where.treeId) return { treeId: where.treeId, rootHash: ROOT }
        return spent.has(String(where.nullifierHash)) ? { nullifierHash: where.nullifierHash } : null
    },
})
mockLogger()

const { DEFAULT_FORK_CONFIG, cloneDefaultForkConfig } = await import("@/forks/forkConfig")
const { loadForkConfigFromGenesis } = await import("@/forks/loadForkConfig")
const { getSharedState } = await import("@/utilities/sharedState")
const { ZK_PROOF_CHECKS_PER_BLOCK } = await import("@/utilities/constants")
// The verifier class, untyped: the tests replace its private Groth16 check.
const verifierClass: any = (await import("@/features/zk/proof/ProofVerifier")).ProofVerifier
const { ATTESTATION_CONTEXT_SIGNAL } = await import("@/features/zk/proof/publicSignals")
const { applyZkAttestationAdd, ZK_NULLIFIER_CLAIMED, ZK_PROOF_BUDGET_SPENT } = await import(
    "@/libs/blockchain/gcr/gcr_routines/routines/zkRoutines"
)

const attestation = (n: number, over: { context?: string; root?: string } = {}) => ({
    type: "identity",
    operation: "zk_attestationadd",
    account: "0x" + "ab".repeat(32),
    txhash: n.toString(16).padStart(64, "0"),
    data: {
        nullifier_hash: String(1000 + n),
        merkle_root: over.root ?? ROOT,
        proof: { pi_a: [], pi_b: [], pi_c: [], protocol: "groth16" },
        public_signals: [String(1000 + n), over.context ?? ATTESTATION_CONTEXT_SIGNAL, over.root ?? ROOT],
    },
})

/** The caches of one block's apply. */
const block = (): any => ({ accounts: new Map() })

describe("zkProofBudget", () => {
    let saved: { forkConfig: ForkConfigByName; lastBlockNumber: number }
    /** Calls of the Groth16 check, which the stub below stands in for. */
    let pairings = 0
    let proofsHold = false
    const pairing = verifierClass.verifyCryptographically

    beforeEach(() => {
        saved = {
            forkConfig: getSharedState.forkConfig,
            lastBlockNumber: getSharedState.lastBlockNumber,
        }
        getSharedState.forkConfig = cloneDefaultForkConfig()
        getSharedState.lastBlockNumber = 10
        spent.clear()
        pairings = 0
        proofsHold = false
        verifierClass.verifyCryptographically = async () => {
            pairings++
            return proofsHold
        }
    })

    afterEach(() => {
        verifierClass.verifyCryptographically = pairing
        getSharedState.forkConfig = saved.forkConfig
        getSharedState.lastBlockNumber = saved.lastBlockNumber
    })

    const activateAt = (h: number) =>
        loadForkConfigFromGenesis({ forks: { zkProofBudget: { activationHeight: h } } })

    it("ships dormant and is scheduled at 0 by the mainnet genesis template and the devnet", () => {
        expect(DEFAULT_FORK_CONFIG.zkProofBudget.activationHeight).toBeNull()
        for (const genesis of [template, devnet]) {
            expect(
                (genesis.forks as Record<string, { activationHeight: unknown }>).zkProofBudget,
            ).toEqual({ activationHeight: 0 })
        }
    })

    it("runs the pairing for no more failing proofs than the block's budget", async () => {
        activateAt(10)
        const entities = block()
        const results = []
        for (let n = 0; n < ZK_PROOF_CHECKS_PER_BLOCK + 4; n++) {
            results.push(await applyZkAttestationAdd(attestation(n), false, entities))
        }

        expect(pairings).toBe(ZK_PROOF_CHECKS_PER_BLOCK)
        expect(results.every(r => !r.success && !r.deferredWrite)).toBe(true)
        expect(results[ZK_PROOF_CHECKS_PER_BLOCK - 1].message).toContain("cryptographic verification")
        expect(results[ZK_PROOF_CHECKS_PER_BLOCK].message).toContain(ZK_PROOF_BUDGET_SPENT)
        expect(results[results.length - 1].message).toContain(ZK_PROOF_BUDGET_SPENT)
    })

    it("spends nothing on an attestation refused before the pairing", async () => {
        activateAt(10)
        const entities = block()
        spent.add("1001")
        for (const refused of [
            attestation(0, { context: "7" }),
            attestation(1), // its nullifier is already used
            attestation(2, { root: "457" }),
        ]) {
            expect((await applyZkAttestationAdd(refused, false, entities)).success).toBe(false)
        }
        expect(pairings).toBe(0)

        for (let n = 10; n < 10 + ZK_PROOF_CHECKS_PER_BLOCK; n++) {
            const r = await applyZkAttestationAdd(attestation(n), false, entities)
            expect(r.message).toContain("cryptographic verification")
        }
        expect(pairings).toBe(ZK_PROOF_CHECKS_PER_BLOCK)
    })

    it("counts a proof that holds, and refuses the next one without claiming its nullifier", async () => {
        activateAt(10)
        proofsHold = true
        const entities = block()
        for (let n = 0; n < ZK_PROOF_CHECKS_PER_BLOCK; n++) {
            const r = await applyZkAttestationAdd(attestation(n), false, entities)
            expect(r.success).toBe(true)
            expect(r.deferredWrite).toBeDefined()
        }

        const over = await applyZkAttestationAdd(attestation(99), false, entities)
        expect(over.success).toBe(false)
        expect(over.message).toContain(ZK_PROOF_BUDGET_SPENT)
        expect(over.deferredWrite).toBeUndefined()
        expect(entities.zkNullifiers.has("1099")).toBe(false)
        expect(pairings).toBe(ZK_PROOF_CHECKS_PER_BLOCK)
    })

    it("refuses a nullifier the block has already claimed without a proof check", async () => {
        activateAt(10)
        proofsHold = true
        const entities = block()
        expect((await applyZkAttestationAdd(attestation(0), false, entities)).success).toBe(true)

        // More repeats than the block has checks: none of them uses one.
        for (let n = 0; n < ZK_PROOF_CHECKS_PER_BLOCK + 2; n++) {
            const repeat = await applyZkAttestationAdd(attestation(0), false, entities)
            expect(repeat.success).toBe(false)
            expect(repeat.message).toContain(ZK_NULLIFIER_CLAIMED)
            expect(repeat.deferredWrite).toBeUndefined()
        }
        expect(pairings).toBe(1)
        expect(entities.zkProofChecks).toEqual({ used: 1 })

        // The rest of the budget is still there for other attestations.
        for (let n = 1; n < ZK_PROOF_CHECKS_PER_BLOCK; n++) {
            expect((await applyZkAttestationAdd(attestation(n), false, entities)).success).toBe(true)
        }
        expect(pairings).toBe(ZK_PROOF_CHECKS_PER_BLOCK)
        expect((await applyZkAttestationAdd(attestation(99), false, entities)).message).toContain(
            ZK_PROOF_BUDGET_SPENT,
        )
    })

    it("refuses a repeat before the pairing below the fork height too, and never in a dry run", async () => {
        activateAt(11)
        proofsHold = true
        const entities = block()
        expect((await applyZkAttestationAdd(attestation(0), false, entities)).success).toBe(true)

        const repeat = await applyZkAttestationAdd(attestation(0), false, entities)
        expect(repeat.success).toBe(false)
        expect(repeat.message).toContain(ZK_NULLIFIER_CLAIMED)
        expect(pairings).toBe(1)

        // A dry run claims nothing and is not held to the block's claims.
        expect((await applyZkAttestationAdd(attestation(0), true, entities)).success).toBe(true)
        expect(pairings).toBe(2)
        expect(entities.zkProofChecks).toBeUndefined()
    })

    it("gives every block its own budget", async () => {
        activateAt(10)
        for (const entities of [block(), block()]) {
            for (let n = 0; n < ZK_PROOF_CHECKS_PER_BLOCK; n++) {
                await applyZkAttestationAdd(attestation(n), false, entities)
            }
        }
        expect(pairings).toBe(2 * ZK_PROOF_CHECKS_PER_BLOCK)
    })

    it("meters neither a dry run nor a check outside a block", async () => {
        activateAt(10)
        const entities = block()
        for (let n = 0; n < ZK_PROOF_CHECKS_PER_BLOCK + 2; n++) {
            await applyZkAttestationAdd(attestation(n), true, entities)
            await applyZkAttestationAdd(attestation(n), false)
        }
        expect(pairings).toBe(2 * (ZK_PROOF_CHECKS_PER_BLOCK + 2))
        expect(entities.zkProofChecks).toBeUndefined()
    })

    it("checks every proof below the fork height", async () => {
        activateAt(11)
        const entities = block()
        for (let n = 0; n < ZK_PROOF_CHECKS_PER_BLOCK + 4; n++) {
            const r = await applyZkAttestationAdd(attestation(n), false, entities)
            expect(r.message).toContain("cryptographic verification")
        }
        expect(pairings).toBe(ZK_PROOF_CHECKS_PER_BLOCK + 4)
        expect(entities.zkProofChecks).toBeUndefined()
    })
})
