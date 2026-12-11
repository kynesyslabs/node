import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test"
import { mockDatasource, mockLogger, mockXmLocalSdk } from "@/utilities/testSupport/coreMocks"

/**
 * ZK attestation admission runs its pairings under a budget: a few at once,
 * a few per second, and a failed one is not run again at the same tip.
 * The verifier's table reads come before the slot, so a refusal there costs
 * no pairing. Block apply is not held to this budget.
 */

mockDatasource({ findOne: async () => null })
mockLogger()
mockXmLocalSdk()

/** What the stubbed verifier does at its pairing. */
let pairings: string[] = []
let pairingValid = true
let gate: Promise<void> | null = null
let readsRefuse = false
let pairingThrows = false

const { ProofVerifier } = await import("@/features/zk/proof/ProofVerifier")
// The real order: table reads, then beforePairing, then the pairing
ProofVerifier.prototype.checkIdentityAttestation = async function (a: any, beforePairing?: (n: string) => string | null) {
    const [nullifier, context, merkleRoot] = a.publicSignals
    if (readsRefuse) return { valid: false, reason: "Nullifier already used (double-attestation attempt)", nullifier, context, merkleRoot }
    const refusal = beforePairing?.(nullifier) ?? null
    if (refusal !== null) return { valid: false, reason: refusal, nullifier, context, merkleRoot }
    pairings.push(nullifier)
    if (gate) await gate
    if (pairingThrows) throw new Error("Cryptographic verification system error")
    return pairingValid
        ? { valid: true, nullifier, context, merkleRoot }
        : { valid: false, reason: "Proof failed cryptographic verification", nullifier, context, merkleRoot }
}

const { default: handleIdentityRequest } = await import("@/libs/network/routines/transactions/handleIdentityRequest")
const { applyZkAttestationAdd } = await import("@/libs/blockchain/gcr/gcr_routines/routines/zkRoutines")
const { ATTESTATION_CONTEXT_SIGNAL } = await import("@/features/zk/proof/publicSignals")
const { PAIRING_BUSY, PAIRING_REFUSED, resetPairingAdmissionForTesting } = await import("./attestationAdmission")
const {
    ZK_ADMISSION_PAIRINGS_AT_ONCE,
    ZK_ADMISSION_PAIRINGS_PER_SECOND,
    ZK_ADMISSION_PAIRING_BURST,
    ZK_ADMISSION_PAIRING_CALLER_BURST,
    ZK_ADMISSION_PEER_PAIRING_BURST,
} = await import("@/utilities/constants")
const { getSharedState } = await import("@/utilities/sharedState")
const { default: proofFixture } = await import("../../../tests/fixtures/valid_proof_fixture.json")

const SENDER = "0x" + "ab".repeat(32)
const signals = (n: number) => [String(1000 + n), ATTESTATION_CONTEXT_SIGNAL, "456"]
const request = (n: number) =>
    ({
        content: {
            from_ed25519_address: SENDER,
            data: ["identity", { method: "zk_attestationadd", payload: [{ proof: structuredClone(proofFixture.proof), public_signals: signals(n) }] }],
        },
    }) as any
const { withAdmissionCaller } = await import("@/libs/network/admissionCaller")
type Caller = { kind: "client" | "peer"; id: string }
// Each call from its own client address unless a test names one, so the
// node-wide budget is what the older cases measure
let addresses = 0
const admit = (n: number, caller: Caller = { kind: "client", id: `10.0.0.${addresses++}` }) =>
    withAdmissionCaller(caller, () => handleIdentityRequest(request(n), SENDER))

let clock = 1_000_000
let savedTip: number

beforeEach(() => {
    pairings = []
    pairingValid = true
    gate = null
    readsRefuse = false
    pairingThrows = false
    clock = 1_000_000
    spyOn(performance, "now").mockImplementation(() => clock)
    savedTip = getSharedState.lastBlockNumber
    getSharedState.lastBlockNumber = 100
    resetPairingAdmissionForTesting()
})

afterEach(() => {
    ;(performance.now as any).mockRestore?.()
    getSharedState.lastBlockNumber = savedTip
})

describe("ZK attestation admission pairings", () => {
    it("does not pair an attestation again at the tip its pairing failed at, and pairs it after the tip moves", async () => {
        pairingValid = false
        expect((await admit(1)).message).toBe("Proof failed cryptographic verification")
        const again = await admit(1)
        expect(again.success).toBe(false)
        expect(again.message).toBe(PAIRING_REFUSED)
        expect(pairings).toEqual(["1001"])

        getSharedState.lastBlockNumber = 101
        expect((await admit(1)).message).toBe("Proof failed cryptographic verification")
        expect(pairings).toEqual(["1001", "1001"])
    })

    it("refuses the same failed proof again whatever its field order, and with the optional curve", async () => {
        pairingValid = false
        expect((await admit(1)).message).toBe("Proof failed cryptographic verification")
        const { pi_a, pi_b, pi_c, protocol } = structuredClone(proofFixture.proof) as any
        for (const proof of [{ protocol, pi_c, pi_b, pi_a }, { pi_a, pi_b, pi_c, protocol, curve: "bn128" }]) {
            const reordered = request(1)
            reordered.content.data[1].payload[0].proof = proof
            expect((await handleIdentityRequest(reordered, SENDER)).message).toBe(PAIRING_REFUSED)
        }
        expect(pairings).toEqual(["1001"])
    })

    it("does not keep a passed pairing, nor one the table reads refused", async () => {
        expect((await admit(1)).success).toBe(true)
        expect((await admit(1)).success).toBe(true)
        readsRefuse = true
        expect((await admit(2)).success).toBe(false)
        readsRefuse = false
        expect((await admit(2)).success).toBe(true)
        expect(pairings).toEqual(["1001", "1001", "1002"])
    })

    it(`runs at most ${ZK_ADMISSION_PAIRINGS_AT_ONCE} at once and refuses more unchecked, retryable`, async () => {
        let release: () => void = () => {}
        gate = new Promise<void>(r => (release = r))
        const held = Array.from({ length: ZK_ADMISSION_PAIRINGS_AT_ONCE }, (_, i) => admit(i))
        await Promise.resolve()
        const busy = await admit(99)
        expect(busy.success).toBe(false)
        expect(busy.message).toBe(PAIRING_BUSY)
        expect(pairings).toHaveLength(ZK_ADMISSION_PAIRINGS_AT_ONCE)
        release()
        expect((await Promise.all(held)).every(r => r.success)).toBe(true)
        gate = null
        // Busy is not kept: the same attestation is paired once a slot frees
        expect((await admit(99)).success).toBe(true)
    })

    it(`starts at most ${ZK_ADMISSION_PAIRING_BURST} at once and ${ZK_ADMISSION_PAIRINGS_PER_SECOND} a second after that`, async () => {
        for (let i = 0; i < ZK_ADMISSION_PAIRING_BURST; i++) expect((await admit(i)).success).toBe(true)
        expect((await admit(50)).message).toBe(PAIRING_BUSY)
        clock += 1000 / ZK_ADMISSION_PAIRINGS_PER_SECOND
        expect((await admit(50)).success).toBe(true)
        expect((await admit(51)).message).toBe(PAIRING_BUSY)
        // A second refills that second's worth, never past the burst
        clock += 60_000
        for (let i = 0; i < ZK_ADMISSION_PAIRING_BURST; i++) expect((await admit(100 + i)).success).toBe(true)
        expect((await admit(200)).message).toBe(PAIRING_BUSY)
        expect(pairings).toHaveLength(2 * ZK_ADMISSION_PAIRING_BURST + 1)
    })

    it("spends nothing on attestations the table reads refuse", async () => {
        readsRefuse = true
        for (let i = 0; i < 3 * ZK_ADMISSION_PAIRING_BURST; i++) expect((await admit(i)).success).toBe(false)
        readsRefuse = false
        for (let i = 0; i < ZK_ADMISSION_PAIRING_BURST; i++) expect((await admit(100 + i)).success).toBe(true)
    })

    it("frees the slot and keeps nothing when the verifier throws", async () => {
        pairingThrows = true
        for (let i = 0; i < ZK_ADMISSION_PAIRINGS_AT_ONCE + 1; i++) await expect(admit(1)).rejects.toThrow()
        pairingThrows = false
        expect((await admit(1)).success).toBe(true)
    })

    it("does not hold block apply to the budget", async () => {
        for (let i = 0; i < ZK_ADMISSION_PAIRING_BURST; i++) await admit(i)
        expect((await admit(77)).message).toBe(PAIRING_BUSY)
        const applied = await applyZkAttestationAdd(
            {
                type: "identity",
                operation: "zk_attestationadd",
                account: SENDER,
                txhash: "cc".repeat(32),
                data: {
                    nullifier_hash: "1" + "d".repeat(63),
                    merkle_root: "2" + "e".repeat(63),
                    proof: structuredClone(proofFixture.proof),
                    public_signals: signals(77),
                },
            } as any,
            true,
        )
        expect(applied.success).toBe(true)
    })
})

describe("the pairing share of each source", () => {
    it("lets one client address take only its share, and another address still pairs", async () => {
        const flood: Caller = { kind: "client", id: "203.0.113.7" }
        const results = []
        for (let i = 0; i < ZK_ADMISSION_PAIRING_BURST; i++) results.push(await admit(i, flood))
        expect(results.filter(r => r.success)).toHaveLength(ZK_ADMISSION_PAIRING_CALLER_BURST)
        expect(results.filter(r => r.message === PAIRING_BUSY)).toHaveLength(ZK_ADMISSION_PAIRING_BURST - ZK_ADMISSION_PAIRING_CALLER_BURST)
        expect((await admit(100, { kind: "client", id: "198.51.100.1" })).success).toBe(true)
    })

    it("keeps a share for attestations gossip peers relay that this node's clients cannot use up", async () => {
        for (let i = 0; i < ZK_ADMISSION_PAIRING_BURST; i++) expect((await admit(i)).success).toBe(true)
        expect((await admit(50)).message).toBe(PAIRING_BUSY)
        expect((await admit(51, { kind: "peer", id: "peer-a" })).success).toBe(true)
    })

    it("lets one gossip peer take only its share of the peers' share", async () => {
        const relay: Caller = { kind: "peer", id: "peer-a" }
        for (let i = 0; i < ZK_ADMISSION_PAIRING_CALLER_BURST; i++) expect((await admit(i, relay)).success).toBe(true)
        expect((await admit(10, relay)).message).toBe(PAIRING_BUSY)
        expect(ZK_ADMISSION_PEER_PAIRING_BURST).toBeGreaterThan(ZK_ADMISSION_PAIRING_CALLER_BURST)
        expect((await admit(11, { kind: "peer", id: "peer-b" })).success).toBe(true)
    })

    it("holds an admission with no source (the consensus merge) to the node-wide share alone", async () => {
        for (let i = 0; i < ZK_ADMISSION_PAIRING_BURST; i++)
            expect((await handleIdentityRequest(request(i), SENDER)).success).toBe(true)
        expect((await handleIdentityRequest(request(50), SENDER)).message).toBe(PAIRING_BUSY)
    })
})
