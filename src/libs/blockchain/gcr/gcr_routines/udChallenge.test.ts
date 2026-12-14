import { describe, expect, it } from "bun:test"
import {
    extractUdChallengeSender,
    UD_SIGNED_DATA_MAX_LENGTH,
    udSignedDataLengthRefusal,
    verifyUdChallenge,
} from "./udChallenge"

const SENDER = "0x" + "a1b2c3d4".repeat(8)
const SENDER_HEX = SENDER.slice(2)
const EVM_ADDR = "0x1234567890abcdef1234567890abcdef12345678"
const SOL_ADDR = "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU"

describe("udChallenge", () => {
    it("accepts standard EVM, Solana, and multiline UD link challenges", () => {
        const cases = [
            `Link ${EVM_ADDR} to Demos identity ${SENDER}\nTimestamp: 1700000000000\nNonce: 0123456789abcdef`,
            `Link ${SOL_ADDR} to Demos identity ${SENDER}\r\nTimestamp: 1700000000000\r\nNonce: fedcba9876543210`,
            `Link ${EVM_ADDR} to Demos identity ${SENDER_HEX}`,
            `Link ${EVM_ADDR} to Demos identity 0x${SENDER_HEX.toUpperCase()}`,
            `Demos Network\nLink ${EVM_ADDR} to Demos identity ${SENDER} (alice.crypto)\nTimestamp: 1`,
            `Link ${EVM_ADDR} to Demos identity 0xdead to Demos identity ${SENDER}`,
            `Link ${EVM_ADDR} to Demos identity ${SENDER} to Demos identity not-hex`,
        ]
        for (const msg of cases) {
            expect(verifyUdChallenge(msg, SENDER)).toEqual({ ok: true })
            expect(verifyUdChallenge(msg, SENDER_HEX.toUpperCase())).toEqual({ ok: true })
        }
    })

    it("enforces the length bound on signedData", () => {
        const prefix = `Link ${EVM_ADDR} to Demos identity ${SENDER}\n`
        const atLimit = prefix + "a".repeat(UD_SIGNED_DATA_MAX_LENGTH - prefix.length)
        const overLimit = atLimit + "a"

        expect(atLimit.length).toBe(UD_SIGNED_DATA_MAX_LENGTH)
        expect(udSignedDataLengthRefusal(atLimit)).toBeNull()
        expect(verifyUdChallenge(atLimit, SENDER)).toEqual({ ok: true })

        expect(overLimit.length).toBe(UD_SIGNED_DATA_MAX_LENGTH + 1)
        expect(udSignedDataLengthRefusal(overLimit)).toBe(
            `Challenge message is longer than ${UD_SIGNED_DATA_MAX_LENGTH} characters`,
        )
        expect(verifyUdChallenge(overLimit, SENDER).ok).toBe(false)

        for (const bad of ["", null, undefined, 123, {}, []]) {
            expect(udSignedDataLengthRefusal(bad)).toBe("Challenge message is missing or invalid")
            expect(verifyUdChallenge(bad, SENDER).ok).toBe(false)
        }
    })

    it("refuses malformed challenges and mismatched senders", () => {
        const otherSender = "0x" + "ff".repeat(32)
        const badCases = [
            `Link  to Demos identity ${SENDER}`,
            `Link ${EVM_ADDR}\n to Demos identity ${SENDER}`,
            `Link ${EVM_ADDR}\r to Demos identity ${SENDER}`,
            `Link ${EVM_ADDR}\u2028 to Demos identity ${SENDER}`,
            `Link ${EVM_ADDR}\u2029 to Demos identity ${SENDER}`,
            `Link ${EVM_ADDR} to Demos identity ${otherSender}`,
            `Link ${EVM_ADDR} to Demos identity ${SENDER}00`,
            `Link ${EVM_ADDR} to Demos identity 0x!`,
            `Link ${EVM_ADDR} to Demos identity nothex`,
            `Bind ${EVM_ADDR} to Demos identity ${SENDER}`,
        ]
        for (const msg of badCases) {
            expect(verifyUdChallenge(msg, SENDER).ok).toBe(false)
        }
        expect(verifyUdChallenge(`Link ${EVM_ADDR} to Demos identity ${SENDER}`, "")).toEqual({
            ok: false,
            message: "Challenge message does not contain correct Demos public key or format is invalid",
        })
    })

    it("parses long repeated-prefix inputs in linear time", () => {
        const longNoMatch = "Link ".repeat(49_000) + "x"
        const longNewlineMatch =
            "Link ".repeat(24_500) + `\nLink ${EVM_ADDR} to Demos identity ${SENDER}`
        const longManyMarkers = "Link " + " to Demos identity !".repeat(10_000)

        const started = performance.now()
        expect(extractUdChallengeSender(longNoMatch)).toBeNull()
        expect(extractUdChallengeSender(longNewlineMatch)).toBe(SENDER_HEX)
        expect(extractUdChallengeSender(longManyMarkers)).toBeNull()
        const elapsedMs = performance.now() - started

        expect(elapsedMs).toBeLessThan(100)
    })
})
