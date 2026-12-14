import { describe, expect, it } from "bun:test"
import fixture from "../../../tests/fixtures/valid_proof_fixture.json"
import { groth16ProofProblem } from "./groth16Shape"

const proof = () => structuredClone(fixture.proof) as any

describe("groth16ProofProblem", () => {
    it("takes the proof snarkjs emits, with or without its curve field", () => {
        expect(groth16ProofProblem(proof())).toBeUndefined()
        const { curve: _, ...withoutCurve } = proof()
        expect(groth16ProofProblem(withoutCurve)).toBeUndefined()
    })

    it("refuses another spelling of a coordinate", () => {
        const hex = proof()
        hex.pi_a[0] = "0x" + BigInt(hex.pi_a[0]).toString(16)
        expect(groth16ProofProblem(hex)).toContain("non-canonical")
        const padded = proof()
        padded.pi_c[1] = "0" + padded.pi_c[1]
        expect(groth16ProofProblem(padded)).toContain("non-canonical")
        const g2 = proof()
        g2.pi_b[1][0] = " " + g2.pi_b[1][0]
        expect(groth16ProofProblem(g2)).toContain("non-canonical")
    })

    it("refuses a huge digit string without parsing it", () => {
        const huge = proof()
        huge.pi_a[0] = "9".repeat(300_000)
        const started = performance.now()
        expect(groth16ProofProblem(huge)).toContain("non-canonical")
        expect(performance.now() - started).toBeLessThan(50)
    })

    it("refuses extra fields, another protocol or curve, and other shapes", () => {
        expect(groth16ProofProblem({ ...proof(), extra: ["1"] })).toBe("proof has unknown field extra")
        expect(groth16ProofProblem({ ...proof(), protocol: "plonk" })).toBe("proof is not a Groth16 proof")
        expect(groth16ProofProblem({ ...proof(), curve: "bls12381" })).toBe("proof is not on bn128")
        expect(groth16ProofProblem({ ...proof(), pi_a: ["1", "2"] })).toContain("not a G1 point")
        expect(groth16ProofProblem({ ...proof(), pi_b: [["1", "2"], ["3", "4"]] })).toContain("not a G2 point")
        for (const value of [null, "p", [], 5]) expect(groth16ProofProblem(value)).toBe("proof is not an object")
    })

    it("refuses projective or off-curve points", () => {
        const projective = proof()
        projective.pi_a[2] = "2"
        expect(groth16ProofProblem(projective)).toContain("affine")
        const g2 = proof()
        g2.pi_b[2] = ["0", "1"]
        expect(groth16ProofProblem(g2)).toContain("affine")
        const off = proof()
        off.pi_c[1] = (BigInt(off.pi_c[1]) + 1n).toString()
        expect(groth16ProofProblem(off)).toContain("not on the curve")
    })
})
