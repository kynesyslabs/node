/**
 * A history request is public and its strings are hashed into the signed
 * message and echoed in the signing hint. Each is bounded first, so a body
 * of megabytes costs the node a length check, not a hash on its main thread.
 */
import { describe, expect, it } from "bun:test"


import { isRefusal, parseHistoryRequest } from "./historyRequest"
import { L2PS_UID_MAX_LENGTH } from "./settlement/encoding"

const ADDRESS = "0x" + "a1".repeat(32)
const SIGNATURE = "0x" + "b2".repeat(64)
const base = () => ({ l2psUid: "subnet-1", address: ADDRESS, signature: SIGNATURE, timestamp: String(Date.now()) })

function refusedBeforeHint(data: Record<string, unknown>) {
    let hinted = false
    const parsed = parseHistoryRequest(data, Date.now(), () => {
        hinted = true
        return {}
    })
    return { parsed, hinted }
}

describe("history request bounds", () => {
    it("takes a well-formed request", () => {
        expect(isRefusal(parseHistoryRequest(base(), Date.now(), () => ({})))).toBe(false)
    })

    it("refuses an oversized subnet uid before building the hint, even unsigned", () => {
        for (const data of [
            { ...base(), l2psUid: "x".repeat(4 * 1024 * 1024) },
            { ...base(), l2psUid: "x".repeat(L2PS_UID_MAX_LENGTH + 1), signature: undefined },
        ]) {
            const { parsed, hinted } = refusedBeforeHint(data)
            expect(parsed).toMatchObject({ result: 400 })
            expect(JSON.stringify(parsed).length).toBeLessThan(200)
            expect(hinted).toBe(false)
        }
        expect(isRefusal(parseHistoryRequest({ ...base(), l2psUid: "u".repeat(L2PS_UID_MAX_LENGTH) }, Date.now(), () => ({})))).toBe(false)
    })

    it("refuses an address that is not an ed25519 key, or not a string", () => {
        for (const address of ["0x" + "a1".repeat(4096), "0xfrom", ["0x" + "a1".repeat(32)]]) {
            const { parsed, hinted } = refusedBeforeHint({ ...base(), address, signature: undefined })
            expect(parsed).toMatchObject({ result: 400 })
            expect(hinted).toBe(false)
        }
    })

    it("refuses a signature that is not an ed25519 signature, and an oversized host", () => {
        for (const extra of [
            { signature: "0x" + "b2".repeat(1024 * 1024) },
            { signature: "0x" + "b2".repeat(63) },
            { host: "h".repeat(254) },
            { host: 7 },
        ]) {
            expect(parseHistoryRequest({ ...base(), ...extra }, Date.now(), () => ({}))).toMatchObject({ result: 400 })
        }
    })

    it("refuses padded, leading-zero and trailing-character timestamps in both v1 and v2", () => {
        const now = Date.now()
        const ts = String(now)
        const invalidTimestamps: unknown[] = [
            ts + "A".repeat(100_000),
            "0".repeat(100_000) + ts,
            "0" + ts,
            "00",
            ts + "abc",
            ts + ":1",
            ts + " ",
            " " + ts,
            "+" + ts,
            ts + ".0",
            now + 0.5,
            -now,
        ]
        for (const timestamp of invalidTimestamps) {
            for (const extra of [{}, { signatureVersion: 2, host: ADDRESS }]) {
                const { parsed, hinted } = refusedBeforeHint({ ...base(), ...extra, timestamp })
                expect(parsed).toMatchObject({ result: 400 })
                expect(hinted).toBe(false)
            }
        }
    })

    it("accepts canonical decimal string and safe-integer timestamps", () => {
        const now = Date.now()
        expect(isRefusal(parseHistoryRequest({ ...base(), timestamp: now.toString() }, now, () => ({})))).toBe(false)
        expect(isRefusal(parseHistoryRequest({ ...base(), timestamp: now }, now, () => ({})))).toBe(false)
    })
})
