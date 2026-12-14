/**
 * The shape of a Groth16 proof as snarkjs emits it, checked before any
 * library parses the proof. The parser turns every digit string at any depth
 * into a BigInt, at a cost that grows with the square of its length, so a
 * proof from a request or a transaction is checked here first: exact fields,
 * canonical decimal coordinates below the BN254 base field, points in affine
 * form, G1 points on the curve.
 */

/** BN254 base field order (the coordinates' field). */
const BASE_FIELD_ORDER =
    21888242871839275222246405745257275088696311157297823662689037894645226208583n
/** A canonical decimal of at most 78 digits: no sign, no leading zero. */
const DECIMAL = /^(0|[1-9][0-9]{0,77})$/
const PROOF_KEYS: ReadonlySet<string> = new Set(["pi_a", "pi_b", "pi_c", "protocol", "curve"])

const coordinate = (v: unknown): v is string =>
    typeof v === "string" && DECIMAL.test(v) && BigInt(v) < BASE_FIELD_ORDER

// y^2 = x^3 + 3; cofactor 1, so a point on the curve is in the pairing group
const onG1 = (x: string, y: string): boolean => {
    const X = BigInt(x)
    const Y = BigInt(y)
    return (Y * Y - X * X * X - 3n) % BASE_FIELD_ORDER === 0n
}

function g1Problem(point: unknown, name: string): string | undefined {
    if (!Array.isArray(point) || point.length !== 3) return `proof ${name} is not a G1 point`
    if (!point.every(coordinate)) return `proof ${name} has a non-canonical coordinate`
    if (point[2] !== "1") return `proof ${name} is not in affine form`
    if (!onG1(point[0], point[1])) return `proof ${name} is not on the curve`
    return undefined
}

function g2Problem(point: unknown, name: string): string | undefined {
    if (!Array.isArray(point) || point.length !== 3) return `proof ${name} is not a G2 point`
    for (const pair of point) {
        if (!Array.isArray(pair) || pair.length !== 2 || !pair.every(coordinate)) {
            return `proof ${name} has a non-canonical coordinate`
        }
    }
    if (point[2][0] !== "1" || point[2][1] !== "0") return `proof ${name} is not in affine form`
    return undefined
}

/** Why `proof` is not a canonical bn128 Groth16 proof, or undefined. */
export function groth16ProofProblem(proof: unknown): string | undefined {
    if (proof === null || typeof proof !== "object" || Array.isArray(proof)) return "proof is not an object"
    const p = proof as Record<string, unknown>
    for (const key of Object.keys(p)) if (!PROOF_KEYS.has(key)) return `proof has unknown field ${key}`
    if (p.protocol !== "groth16") return "proof is not a Groth16 proof"
    if (p.curve !== undefined && p.curve !== "bn128") return "proof is not on bn128"
    return g1Problem(p.pi_a, "pi_a") ?? g2Problem(p.pi_b, "pi_b") ?? g1Problem(p.pi_c, "pi_c")
}
