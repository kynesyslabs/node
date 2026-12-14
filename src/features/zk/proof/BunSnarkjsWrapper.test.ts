/**
 * The verifier keeps one curve for the process and runs verifications one at
 * a time. A Groth16 instance is built by hand on bn128 so the pairing holds:
 * with alpha = a·G1, beta = b·G2, gamma = delta = G2, IC = [k0·G1, k1·G1],
 * input w, and proof A·G1, B·G2, C·G1, the check is A·B = a·b + (k0 + k1·w) + C.
 */

import { describe, expect, it } from "bun:test"
import { getCurveFromName } from "ffjavascript"
import { groth16VerifyBun } from "./BunSnarkjsWrapper"
import { groth16ProofProblem } from "./groth16Shape"

async function instance() {
    const curve = await getCurveFromName("bn128", true)
    const g1 = (k: bigint) => curve.G1.toObject(curve.G1.toAffine(curve.G1.timesScalar(curve.G1.g, k)))
    const g2 = (k: bigint) => curve.G2.toObject(curve.G2.toAffine(curve.G2.timesScalar(curve.G2.g, k)))
    const text = (v: unknown): unknown => (Array.isArray(v) ? v.map(text) : String(v))
    // a = b = 1, k0 = k1 = 1, w = 1, A = 2, B = 3: C = 6 - 1 - 2 = 3
    const vk = {
        protocol: "groth16",
        curve: "bn128",
        nPublic: 1,
        vk_alpha_1: text(g1(1n)),
        vk_beta_2: text(g2(1n)),
        vk_gamma_2: text(g2(1n)),
        vk_delta_2: text(g2(1n)),
        IC: [text(g1(1n)), text(g1(1n))],
    }
    const proof = { pi_a: text(g1(2n)), pi_b: text(g2(3n)), pi_c: text(g1(3n)), protocol: "groth16", curve: "bn128" }
    const wrongC = { ...proof, pi_c: text(g1(4n)) }
    await curve.terminate()
    return { vk, proof: proof as any, wrongC: wrongC as any }
}

describe("groth16VerifyBun on the shared curve", () => {
    it("verifies again and again, concurrently, and still refuses a wrong proof", async () => {
        const { vk, proof, wrongC } = await instance()
        expect(groth16ProofProblem(proof)).toBeUndefined()
        const runs = await Promise.all(
            Array.from({ length: 6 }, (_, i) => groth16VerifyBun(vk, ["1"], i % 2 ? wrongC : proof)),
        )
        expect(runs).toEqual([true, false, true, false, true, false])
        expect(await groth16VerifyBun(vk, ["2"], proof)).toBe(false)
        expect(await groth16VerifyBun(vk, ["1"], proof)).toBe(true)
    })
})
