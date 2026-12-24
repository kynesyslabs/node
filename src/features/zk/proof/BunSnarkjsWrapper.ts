/**
 * Bun-Compatible snarkjs Wrapper
 *
 * PROBLEM: snarkjs.groth16.verify uses worker threads by default,
 *          which crashes on Bun due to worker thread bugs
 *
 * SOLUTION: Direct implementation using snarkjs internals with singleThread mode
 *
 * This module provides a Bun-compatible groth16.verify that:
 * - Uses single-threaded curve operations (no workers)
 * - Maintains full cryptographic security
 * - Works identically to snarkjs.groth16.verify
 */

/* eslint-disable @typescript-eslint/naming-convention */
/* eslint-disable @typescript-eslint/ban-ts-comment */
// NOTE: Variable names use snake_case to match ZK-SNARK cryptographic notation
// (pi_a, pi_b, pi_c, vk_alpha_1, etc. are standard Groth16 protocol names)

import { Scalar, utils, getCurveFromName } from "ffjavascript"
import log from "src/utilities/logger"
import { handleError } from "src/errors"
// REVIEW: HIGH FIX - Use public API instead of internal snarkjs import
// Previous: import * as curves from "node_modules/snarkjs/src/curves.js"
// Now using: getCurveFromName from ffjavascript public API

const { unstringifyBigInts } = utils

export interface ZKProof {
    pi_a: string[]
    pi_b: string[][]
    pi_c: string[]
    protocol: string
}

/**
 * Verify a Groth16 proof (Bun-compatible, single-threaded)
 *
 * @param vk_verifier - Verification key
 * @param publicSignals - Public signals array
 * @param proof - Groth16 proof object
 * @returns True if proof is valid
 */
// Building a curve takes longer than a verification, so one curve per name is
// kept for the life of the process, and verifications use it one at a time:
// they are CPU-bound on this thread, so running them in turn costs nothing.
const curves = new Map<string, Promise<any>>()
let verifying: Promise<unknown> = Promise.resolve()

function cachedCurve(name: string): Promise<any> {
    let curve = curves.get(name)
    if (!curve) {
        curve = getCurveFromName(name, true).catch((error: unknown) => {
            curves.delete(name)
            throw error
        })
        curves.set(name, curve)
    }
    return curve
}

export async function groth16VerifyBun(
    vk_verifier: any,
    publicSignals: any[],
    proof: ZKProof,
): Promise<boolean> {
    return (await groth16VerifyOutcome(vk_verifier, publicSignals, proof)) === "valid"
}

/**
 * What a verification found: "invalid" when the check ran and the proof (or
 * its inputs) failed it, "error" when the verifier itself failed (a curve
 * that would not build, an unexpected throw), which says nothing about the
 * proof.
 */
export type Groth16Outcome = "valid" | "invalid" | "error"

export async function groth16VerifyOutcome(
    vk_verifier: any,
    publicSignals: any[],
    proof: ZKProof,
): Promise<Groth16Outcome> {
    const run = verifying.then(() => verifyOnCachedCurve(vk_verifier, publicSignals, proof))
    verifying = run.catch(() => undefined)
    return run
}

async function verifyOnCachedCurve(
    _vk_verifier: any,
    _publicSignals: any[],
    _proof: ZKProof,
): Promise<Groth16Outcome> {
    let curve: any = null
    try {
        const vk_verifier = unstringifyBigInts(_vk_verifier)
        const proof = unstringifyBigInts(_proof)
        const publicSignals = unstringifyBigInts(_publicSignals)

        // REVIEW: Validate verification key structure to prevent cryptic errors
        if (!vk_verifier.curve || !Array.isArray(vk_verifier.IC) || vk_verifier.IC.length === 0 ||
            !vk_verifier.vk_alpha_1 || !vk_verifier.vk_beta_2 || !vk_verifier.vk_gamma_2 || !vk_verifier.vk_delta_2) {
            log.info("[CORE] ZK Verify: Invalid verification key structure - missing or invalid IC (must be non-empty array) or other required fields")
            return "invalid"
        }

        // REVIEW: Validate curve is supported
        const SUPPORTED_CURVES = ["bn128", "bls12381"]
        if (!SUPPORTED_CURVES.includes(vk_verifier.curve)) {
            log.info(`[CORE] ZK Verify: Unsupported curve ${vk_verifier.curve}`)
            return "invalid"
        }

        // REVIEW: Validate proof protocol is groth16
        if (proof.protocol && proof.protocol !== "groth16") {
            log.info(`[CORE] ZK Verify: Unsupported protocol ${proof.protocol} (expected groth16)`)
            return "invalid"
        }

        // REVIEW: HIGH FIX - Use public API (getCurveFromName from ffjavascript)
        // CRITICAL: Pass singleThread: true to avoid worker threads
        try {
            curve = await cachedCurve(vk_verifier.curve)
        } catch (error) {
            // The verifier's own failure: a later call builds the curve again
            handleError(error, "CORE", { source: "groth16VerifyBun" })
            return "error"
        }

        // REVIEW: Validate curve initialization succeeded
        if (!curve || !curve.G1 || !curve.G2) {
            log.info(`[CORE] ZK Verify: Failed to initialize curve ${vk_verifier.curve}`)
            return "error"
        }

        const IC0 = curve.G1.fromObject(vk_verifier.IC[0])

        // Validate IC length matches public signals
        if (vk_verifier.IC.length !== publicSignals.length + 1) {
            log.info("[CORE] ZK Verify: IC length mismatch with public signals")
            return "invalid"
        }

        // REVIEW: Validate reasonable bounds on public signals to prevent DoS
        // Adjust MAX_PUBLIC_SIGNALS based on circuit requirements (typical: 2-10 signals)
        const MAX_PUBLIC_SIGNALS = 1024
        if (!Array.isArray(publicSignals) || publicSignals.length > MAX_PUBLIC_SIGNALS) {
            log.info(`[CORE] ZK Verify: Public signals length ${publicSignals.length} exceeds maximum ${MAX_PUBLIC_SIGNALS}`)
            return "invalid"
        }

        const IC = new Uint8Array(curve.G1.F.n8 * 2 * publicSignals.length)
        const w = new Uint8Array(curve.Fr.n8 * publicSignals.length)

        // Validate public inputs
        if (!publicInputsAreValid(curve, publicSignals)) {
            log.info("[CORE] ZK Verify: Public inputs are not valid")
            return "invalid"
        }

        // Build the public input linear combination
        for (let i = 0; i < publicSignals.length; i++) {
            const buffP = curve.G1.fromObject(vk_verifier.IC[i + 1])
            IC.set(buffP, i * curve.G1.F.n8 * 2)
            Scalar.toRprLE(w, curve.Fr.n8 * i, publicSignals[i], curve.Fr.n8)
        }

        let cpub = await curve.G1.multiExpAffine(IC, w)
        cpub = curve.G1.add(cpub, IC0)

        const pi_a = curve.G1.fromObject(proof.pi_a)
        const pi_b = curve.G2.fromObject(proof.pi_b)
        const pi_c = curve.G1.fromObject(proof.pi_c)

        if (!isWellConstructed(curve, { pi_a, pi_b, pi_c })) {
            log.info("[CORE] ZK Verify: Proof commitments are not valid")
            return "invalid"
        }

        const vk_gamma_2 = curve.G2.fromObject(vk_verifier.vk_gamma_2)
        const vk_delta_2 = curve.G2.fromObject(vk_verifier.vk_delta_2)
        const vk_alpha_1 = curve.G1.fromObject(vk_verifier.vk_alpha_1)
        const vk_beta_2 = curve.G2.fromObject(vk_verifier.vk_beta_2)

        // Pairing check: e(pi_a, pi_b) = e(cpub, vk_gamma_2) * e(pi_c, vk_delta_2) * e(vk_alpha_1, vk_beta_2)
        const res = await curve.pairingEq(
            curve.G1.neg(pi_a),
            pi_b,
            cpub,
            vk_gamma_2,
            pi_c,
            vk_delta_2,
            vk_alpha_1,
            vk_beta_2,
        )

        if (!res) {
            log.info("[CORE] ZK Verify: Invalid proof (pairing check failed)")
            return "invalid"
        }

        return "valid"
    } catch (error) {
        // Points or signals the curve cannot read: the proof is invalid
        handleError(error, "CORE", { source: "groth16VerifyBun" })
        return "invalid"
    }
}

function isWellConstructed(curve: any, proof: any): boolean {
    const G1 = curve.G1
    const G2 = curve.G2

    return G1.isValid(proof.pi_a) && G2.isValid(proof.pi_b) && G1.isValid(proof.pi_c)
}

function publicInputsAreValid(curve: any, publicInputs: any[]): boolean {
    for (let i = 0; i < publicInputs.length; i++) {
        if (!Scalar.lt(publicInputs[i], curve.r)) {
            return false
        }
    }
    return true
}
