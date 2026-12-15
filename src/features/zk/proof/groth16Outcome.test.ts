/**
 * A curve that will not build is the verifier's failure, not the proof's:
 * it is reported as "error", never as an invalid proof, and the next
 * verification builds the curve again.
 */
import { describe, expect, it, mock } from "bun:test"

const real = await import("ffjavascript")
let builds = 0
mock.module("ffjavascript", () => ({
    ...real,
    getCurveFromName: async () => {
        builds++
        throw new Error("curve setup failed")
    },
}))
const realErrors = await import("src/errors")
mock.module("src/errors", () => ({ ...realErrors, handleError: () => undefined }))

const { groth16VerifyBun, groth16VerifyOutcome } = await import("./BunSnarkjsWrapper")

const point = ["1", "2", "1"]
const vk = { curve: "bn128", IC: [point, point], vk_alpha_1: point, vk_beta_2: [point, point], vk_gamma_2: [point, point], vk_delta_2: [point, point] }
const proof = { pi_a: point, pi_b: [point, point], pi_c: point, protocol: "groth16" } as any

describe("groth16 verification outcome", () => {
    it("reports a curve that fails to build as an error, and builds it again next time", async () => {
        expect(await groth16VerifyOutcome(vk, ["1"], proof)).toBe("error")
        expect(await groth16VerifyOutcome(vk, ["1"], proof)).toBe("error")
        expect(builds).toBe(2)
        // The boolean form used at apply answers false, as before
        expect(await groth16VerifyBun(vk, ["1"], proof)).toBe(false)
    })
})
