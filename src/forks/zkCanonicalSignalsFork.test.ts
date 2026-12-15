/**
 * A ZK attestation's public signals count only in their canonical decimal
 * form. Admission refuses any other form on every fork schedule (RPC, gossip
 * and the mempool merge); block apply refuses it from `zkCanonicalSignals`,
 * which binds from the block applied on tip H. Below that, and with the fork
 * unscheduled, apply reads signals as before, so old blocks replay the same
 * way. Under the rule the context check, the nullifier and the proof check
 * read one value.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import { mockDatasource, mockLogger, mockXmLocalSdk } from "@/utilities/testSupport/coreMocks"
import type { ForkConfigByName } from "@/forks/forkConfig"
import template from "../../docs/mainnet/genesis.template.json"
import devnet from "../../testing/devnet/genesis.devnet.json"

/** The Merkle root the tree state holds, as an earlier block stored it. */
let storedRoot = "456"
/** Nullifiers the used-nullifier table holds. */
const spent = new Set<string>()

mockDatasource({
    findOne: async ({ where }: { where: { treeId?: string; nullifierHash?: string } }) => {
        if (where.treeId) return { treeId: where.treeId, rootHash: storedRoot }
        return spent.has(String(where.nullifierHash)) ? { nullifierHash: where.nullifierHash } : null
    },
})
mockLogger()
mockXmLocalSdk()

const { DEFAULT_FORK_CONFIG, cloneDefaultForkConfig } = await import("@/forks/forkConfig")
const { loadForkConfigFromGenesis } = await import("@/forks/loadForkConfig")
const { getSharedState } = await import("@/utilities/sharedState")
// The verifier class, untyped: the tests replace its private Groth16 check.
const verifierClass: any = (await import("@/features/zk/proof/ProofVerifier")).ProofVerifier
const { default: proofFixture } = await import("../tests/fixtures/valid_proof_fixture.json")
const { ATTESTATION_CONTEXT_SIGNAL, BN254_FIELD_ORDER, NON_CANONICAL_SIGNAL, attestationContextError, parseIdentityPublicSignals } =
    await import("@/features/zk/proof/publicSignals")
const { applyZkAttestationAdd } = await import("@/libs/blockchain/gcr/gcr_routines/routines/zkRoutines")
const { default: handleIdentityRequest } = await import(
    "@/libs/network/routines/transactions/handleIdentityRequest"
)
const { checkIdentityAdmission } = await import("@/libs/blockchain/validation/identityAdmission")
const { nullifierStorageKey } = await import("@/libs/network/zkMerkle")

const SENDER = "0x" + "ab".repeat(32)
const NULLIFIER = "1001"
const ROOT = "456"
const CANONICAL = [NULLIFIER, ATTESTATION_CONTEXT_SIGNAL, ROOT]

/** Each refused spelling of a canonical value `v`. */
const malformed: Record<string, (v: string) => string> = {
    "a leading space": v => ` ${v}`,
    "a trailing space": v => `${v} `,
    "a tab": v => `${v}\t`,
    "a newline": v => `${v}\n`,
    "a leading zero": v => `0${v}`,
    "a plus sign": v => `+${v}`,
    "a value raised by the field order": v => (BigInt(v) + BN254_FIELD_ORDER).toString(),
    "hex": v => "0x" + BigInt(v).toString(16),
}

/** `CANONICAL` with the signal at `position` re-spelled. */
const respelled = (position: number, spell: (v: string) => string): string[] => {
    const signals = [...CANONICAL]
    signals[position] = spell(signals[position])
    return signals
}

const edit = (publicSignals: string[]) => ({
    type: "identity",
    operation: "zk_attestationadd",
    account: SENDER,
    txhash: "cc".repeat(32),
    data: {
        nullifier_hash: NULLIFIER,
        merkle_root: ROOT,
        // Canonical in shape (admission checks it before any parse); the verifier is stubbed
        proof: structuredClone(proofFixture.proof),
        public_signals: publicSignals,
    },
})

const request = (publicSignals: string[]) =>
    ({
        content: {
            type: "identity",
            from_ed25519_address: SENDER,
            data: ["identity", { method: "zk_attestationadd", context: "zk", payload: [edit(publicSignals).data] }],
        },
    }) as any

/** The caches of one block's apply. */
const block = (): any => ({ accounts: new Map() })

describe("zkCanonicalSignals", () => {
    let saved: { forkConfig: ForkConfigByName; lastBlockNumber: number }
    /** The signals each Groth16 check was given. */
    let paired: string[][] = []
    const pairing = verifierClass.verifyCryptographically

    beforeEach(() => {
        saved = {
            forkConfig: getSharedState.forkConfig,
            lastBlockNumber: getSharedState.lastBlockNumber,
        }
        getSharedState.forkConfig = cloneDefaultForkConfig()
        getSharedState.lastBlockNumber = 10
        storedRoot = ROOT
        spent.clear()
        paired = []
        verifierClass.verifyCryptographically = async (_proof: unknown, signals: string[]) => {
            paired.push(signals)
            return true
        }
    })

    afterEach(() => {
        verifierClass.verifyCryptographically = pairing
        getSharedState.forkConfig = saved.forkConfig
        getSharedState.lastBlockNumber = saved.lastBlockNumber
    })

    const activateAt = (h: number) =>
        loadForkConfigFromGenesis({ forks: { zkCanonicalSignals: { activationHeight: h } } })

    it("ships dormant and is scheduled at 0 by the mainnet genesis template and the devnet", () => {
        expect(DEFAULT_FORK_CONFIG.zkCanonicalSignals.activationHeight).toBeNull()
        for (const genesis of [template, devnet]) {
            expect(
                (genesis.forks as Record<string, { activationHeight: unknown }>).zkCanonicalSignals,
            ).toEqual({ activationHeight: 0 })
        }
    })

    it("reads the launch context only from its canonical signal", () => {
        const nonCanonical = respelled(1, v => `${v} `)
        const passesContextRule = attestationContextError(nonCanonical) === null
        const readsLaunchContext =
            parseIdentityPublicSignals(nonCanonical).signals?.context === ATTESTATION_CONTEXT_SIGNAL
        expect(passesContextRule && readsLaunchContext).toBe(false)
    })

    describe("admission", () => {
        for (const [name, spell] of Object.entries(malformed)) {
            it(`refuses ${name} in each signal, scheduled or not, before any proof check`, async () => {
                for (const schedule of [null, 0, 1000]) {
                    if (schedule !== null) activateAt(schedule)
                    for (const position of [0, 1, 2]) {
                        const signals = respelled(position, spell)
                        const rpc = await handleIdentityRequest(request(signals), SENDER)
                        expect(rpc).toEqual({ success: false, message: NON_CANONICAL_SIGNAL })
                        for (const mode of ["ingest", "merge", "rebuild"] as const) {
                            const admitted = await checkIdentityAdmission(request(signals), 5_000, mode)
                            expect(admitted).toEqual({ ok: false, reason: NON_CANONICAL_SIGNAL })
                        }
                    }
                }
                expect(paired).toEqual([])
            })
        }

        it("accepts and verifies an honest canonical attestation, against the signals as sent", async () => {
            const rpc = await handleIdentityRequest(request(CANONICAL), SENDER)
            expect(rpc.success).toBe(true)
            expect(await checkIdentityAdmission(request(CANONICAL), 5_000, "merge")).toEqual({ ok: true })
            // The merge runs the pairing too; a rebuild leaves it to apply.
            expect(paired).toEqual([CANONICAL, CANONICAL])
            expect(await checkIdentityAdmission(request(CANONICAL), 5_000, "rebuild")).toEqual({ ok: true })
            expect(paired).toEqual([CANONICAL, CANONICAL])
        })

        it("refuses in the merge an attestation whose pairing fails; a rebuild admits it for apply to judge", async () => {
            verifierClass.verifyCryptographically = async (_proof: unknown, signals: string[]) => {
                paired.push(signals)
                return false
            }
            const merged = await checkIdentityAdmission(request(CANONICAL), 5_000, "merge")
            expect(merged.ok).toBe(false)
            expect(paired).toEqual([CANONICAL])
            expect(await checkIdentityAdmission(request(CANONICAL), 5_000, "rebuild")).toEqual({ ok: true })
            expect(paired).toEqual([CANONICAL])
        })
    })

    describe("apply", () => {
        const nonCanonical = respelled(0, v => `0${v}`)

        it("keeps the earlier verdict for block H, applied on tip H - 1", async () => {
            activateAt(10)
            getSharedState.lastBlockNumber = 9
            const r = await applyZkAttestationAdd(edit(nonCanonical), false, block())
            expect(r.success).toBe(true)
            expect(paired).toEqual([nonCanonical])
        })

        it("refuses from block H + 1, applied on tip H, before the proof check and the budget", async () => {
            loadForkConfigFromGenesis({
                forks: { zkCanonicalSignals: { activationHeight: 10 }, zkProofBudget: { activationHeight: 0 } },
            })
            getSharedState.lastBlockNumber = 10
            for (const [, spell] of Object.entries(malformed)) {
                for (const position of [0, 1, 2]) {
                    const entities = block()
                    const r = await applyZkAttestationAdd(edit(respelled(position, spell)), false, entities)
                    expect(r.success).toBe(false)
                    expect(r.message).toContain(NON_CANONICAL_SIGNAL)
                    expect(r.deferredWrite).toBeUndefined()
                    expect(entities.zkProofChecks).toBeUndefined()
                    expect(entities.zkNullifiers).toBeUndefined()
                }
            }
            expect(paired).toEqual([])
        })

        it("keeps the earlier verdict with the fork unscheduled", async () => {
            getSharedState.lastBlockNumber = 1_000_000
            const r = await applyZkAttestationAdd(edit(nonCanonical), false, block())
            expect(r.success).toBe(true)
            expect(paired).toEqual([nonCanonical])
        })

        it("applies an honest attestation under the fork, checking the proof against the values it records", async () => {
            activateAt(0)
            const entities = block()
            const r = await applyZkAttestationAdd(edit(CANONICAL), false, entities)
            expect(r.success).toBe(true)
            expect(r.deferredWrite).toBeDefined()
            expect([...entities.zkNullifiers.keys()]).toEqual([NULLIFIER])
            expect(paired).toEqual([CANONICAL])
        })

        /** The block transaction's manager: the tree root, the sender's account, no recorded nullifier. */
        const commitManager = () => {
            const inserted: { nullifierHash: string }[] = []
            const em: any = {
                getRepository: () => ({
                    findOne: async ({ where }: { where: { treeId?: string; pubkey?: string } }) => {
                        if (where.treeId) return { treeId: where.treeId, rootHash: ROOT }
                        if (where.pubkey) return { pubkey: where.pubkey, points: { breakdown: {}, totalPoints: 0 } }
                        return null
                    },
                    insert: async (row: { nullifierHash: string }) => inserted.push(row),
                }),
                save: async (row: unknown) => row,
            }
            return { em, inserted }
        }

        it("the commit step verifies block H with the reading apply used, after the tip moves", async () => {
            activateAt(10)
            getSharedState.lastBlockNumber = 9
            const r = await applyZkAttestationAdd(edit(nonCanonical), false, block())
            expect(r.success).toBe(true)
            getSharedState.lastBlockNumber = 100
            const { em, inserted } = commitManager()
            await expect(r.deferredWrite!(em)).resolves.toBeUndefined()
            expect(paired).toEqual([nonCanonical, nonCanonical])
            expect(inserted.map(row => row.nullifierHash)).toEqual([NULLIFIER])
        })

        it("the commit step verifies an honest attestation under the fork, after the tip moves", async () => {
            activateAt(0)
            const r = await applyZkAttestationAdd(edit(CANONICAL), false, block())
            expect(r.success).toBe(true)
            getSharedState.lastBlockNumber = 100
            const { em, inserted } = commitManager()
            await expect(r.deferredWrite!(em)).resolves.toBeUndefined()
            expect(paired).toEqual([CANONICAL, CANONICAL])
            expect(inserted.map(row => row.nullifierHash)).toEqual([NULLIFIER])
        })

        it("the commit-time check refuses a non-canonical signal under the rule and reads it as before below", async () => {
            const { em, inserted } = commitManager()
            const canonical = new verifierClass({ getRepository: () => ({}) }, true)
            const refused = await canonical.verifyIdentityAttestation({ proof: {}, publicSignals: nonCanonical }, em)
            expect(refused).toEqual({ valid: false, reason: NON_CANONICAL_SIGNAL })
            expect(paired).toEqual([])

            const earlier = new verifierClass({ getRepository: () => ({}) }, false)
            const kept = await earlier.verifyIdentityAttestation({ proof: {}, publicSignals: nonCanonical }, em)
            expect(kept.valid).toBe(true)
            expect(paired).toEqual([nonCanonical])
            expect(inserted).toHaveLength(1)
        })
    })

    describe("stored rows", () => {
        it("refuses a nullifier an earlier block recorded", async () => {
            activateAt(0)
            spent.add(NULLIFIER)
            const r = await applyZkAttestationAdd(edit(CANONICAL), false, block())
            expect(r.success).toBe(false)
            expect(r.message).toContain("Nullifier already used")
            expect(paired).toEqual([])
        })

        it("matches a stored Merkle root in any spelling it was written in", async () => {
            activateAt(0)
            for (const spelling of [ROOT, "0x" + BigInt(ROOT).toString(16), `00${ROOT}`]) {
                storedRoot = spelling
                const r = await applyZkAttestationAdd(edit(CANONICAL), true)
                expect(r.success).toBe(true)
            }
        })

        it("still looks up a recorded nullifier by decimal or hex", () => {
            expect(nullifierStorageKey(NULLIFIER)).toBe(NULLIFIER)
            expect(nullifierStorageKey("0x" + BigInt(NULLIFIER).toString(16).padStart(64, "0"))).toBe(NULLIFIER)
        })
    })
})
