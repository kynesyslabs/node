import {
    ATTESTATION_CONTEXT_SIGNAL,
    BN254_FIELD_ORDER,
    NON_CANONICAL_SIGNAL,
    attestationContextError,
    canonicalFieldElement,
    isCanonicalSignal,
    nonCanonicalSignalError,
    parseIdentityPublicSignals,
} from "./publicSignals"

/**
 * The circuit behind `verification_key_merkle.json` declares
 * `signal output nullifier` and `main {public [context, merkle_root]}`, so
 * its public signals are `[nullifier, context, merkle_root]`.
 */
const NULLIFIER = "111"
const CONTEXT = "222"
const MERKLE_ROOT = "333"

describe("parseIdentityPublicSignals", () => {
    it("reads the signals in the circuit's order", () => {
        const { signals } = parseIdentityPublicSignals([
            NULLIFIER,
            CONTEXT,
            MERKLE_ROOT,
        ])

        expect(signals).toEqual({
            nullifier: NULLIFIER,
            context: CONTEXT,
            merkleRoot: MERKLE_ROOT,
        })
    })

    it("does not mistake the context for the Merkle root", () => {
        // The old mapping read position 1 as the root. A prover chooses the
        // context freely, so setting it to the published tree root passed the
        // "is this root current" check while the real root — the statement
        // the membership proof is about — went unchecked, letting a proof
        // over a self-built tree through.
        const storedRoot = "999"
        const attackerTreeRoot = "12345"
        const { signals } = parseIdentityPublicSignals([
            NULLIFIER,
            storedRoot,
            attackerTreeRoot,
        ])

        expect(signals?.merkleRoot).toBe(attackerTreeRoot)
        expect(signals?.merkleRoot).not.toBe(storedRoot)
    })

    it("refuses a proof with no membership statement", () => {
        const { signals, reason } = parseIdentityPublicSignals([
            NULLIFIER,
            CONTEXT,
        ])

        expect(signals).toBeNull()
        expect(reason).toContain("expected 3")
    })

    it("refuses signals from another circuit", () => {
        const { signals } = parseIdentityPublicSignals([
            NULLIFIER,
            CONTEXT,
            MERKLE_ROOT,
            "extra",
        ])

        expect(signals).toBeNull()
    })

    it("refuses empty values and non-arrays", () => {
        expect(
            parseIdentityPublicSignals([NULLIFIER, "", MERKLE_ROOT]).signals,
        ).toBeNull()
        expect(parseIdentityPublicSignals(null).signals).toBeNull()
        expect(parseIdentityPublicSignals(undefined).signals).toBeNull()
    })
})

describe("canonicalFieldElement", () => {
    it("treats leading zeroes as the same element", () => {
        expect(canonicalFieldElement("042")).toBe(canonicalFieldElement("42"))
    })

    it("treats hex and decimal as the same element", () => {
        expect(canonicalFieldElement("0x2a")).toBe("42")
    })

    it("reduces a value shifted by the field order", () => {
        const shifted = (BN254_FIELD_ORDER + 42n).toString()

        expect(canonicalFieldElement(shifted)).toBe("42")
    })

    it("rejects anything that is not a number", () => {
        expect(canonicalFieldElement("nullifier")).toBeNull()
        expect(canonicalFieldElement("")).toBeNull()
        expect(canonicalFieldElement("12ab")).toBeNull()
    })
})

describe("a spent nullifier cannot be re-spelled", () => {
    it("normalises every accepted spelling to one value in the reading earlier blocks keep", () => {
        // All three verify as the same proof statement, so the used-nullifier
        // table has to see one value, or the identity attests again.
        const spellings = ["42", "042", "0x2a"]

        const parsed = spellings.map(
            spelling =>
                parseIdentityPublicSignals([spelling, "7", "9"], false).signals
                    ?.nullifier,
        )

        expect(new Set(parsed).size).toBe(1)
        expect(parsed[0]).toBe("42")
    })

    it("reads only the canonical spelling by default", () => {
        expect(parseIdentityPublicSignals(["42", "7", "9"]).signals?.nullifier).toBe("42")
        for (const spelling of ["042", "0x2a"]) {
            const { signals, reason } = parseIdentityPublicSignals([spelling, "7", "9"])
            expect(signals).toBeNull()
            expect(reason).toBe(NON_CANONICAL_SIGNAL)
        }
    })
})

describe("a ZK public signal counts only in its canonical decimal form", () => {
    const value = "2706676227265878361859323363879990891147005580244302981132320645150257"
    const refused: Record<string, string> = {
        "a leading space": ` ${value}`,
        "a trailing space": `${value} `,
        "a trailing tab": `${value}\t`,
        "a trailing newline": `${value}\n`,
        "a leading newline": `\n${value}`,
        "a leading zero": `0${value}`,
        "a plus sign": `+${value}`,
        "a minus sign": `-${value}`,
        "the field order": BN254_FIELD_ORDER.toString(),
        "a value above the field order": (BN254_FIELD_ORDER + 1n).toString(),
        "hex": "0x" + BigInt(value).toString(16),
        "an empty string": "",
        "a number instead of a string": 7 as unknown as string,
    }

    it("accepts canonical decimals, 0 and the largest field element among them", () => {
        for (const ok of ["0", "7", value, (BN254_FIELD_ORDER - 1n).toString()]) {
            expect(isCanonicalSignal(ok)).toBe(true)
        }
        expect(parseIdentityPublicSignals(["0", value, "9"]).signals).toEqual({
            nullifier: "0",
            context: value,
            merkleRoot: "9",
        })
    })

    for (const [name, spelling] of Object.entries(refused)) {
        it(`refuses ${name} in the nullifier, the context and the Merkle root`, () => {
            expect(isCanonicalSignal(spelling)).toBe(false)
            for (const position of [0, 1, 2]) {
                const signals = ["111", value, "333"]
                signals[position] = spelling
                expect(parseIdentityPublicSignals(signals).signals).toBeNull()
                expect(nonCanonicalSignalError(signals)).toBe(NON_CANONICAL_SIGNAL)
            }
        })
    }

    it("judges the context rule on the same reading", () => {
        expect(attestationContextError(["111", ATTESTATION_CONTEXT_SIGNAL, "333"])).toBeNull()
        // Unreadable here, so the proof check refuses it with the reason above.
        const nonCanonical = ["111", `${ATTESTATION_CONTEXT_SIGNAL} `, "333"]
        expect(parseIdentityPublicSignals(nonCanonical).signals).toBeNull()
        expect(nonCanonicalSignalError(nonCanonical)).toBe(NON_CANONICAL_SIGNAL)
    })

    it("leaves lists that are not arrays to the parser's own reason", () => {
        expect(nonCanonicalSignalError(undefined)).toBeNull()
        expect(nonCanonicalSignalError("111")).toBeNull()
    })
})
