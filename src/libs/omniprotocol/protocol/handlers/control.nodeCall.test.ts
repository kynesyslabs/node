/**
 * Unsigned NODE_CALL gcr_routine Human Passport reads must be rate-limited
 * per connection remote address (IPv6 /64), as on HTTP, rather than sharing
 * one global "" bucket across every unsigned Omni caller.
 */

import { afterEach, beforeEach, describe, expect, it, spyOn, setSystemTime } from "bun:test"
import { mockDatasource, mockLogger, mockXmLocalSdk } from "@/utilities/testSupport/coreMocks"

mockXmLocalSdk()
mockDatasource({})
mockLogger("src/utilities/logger")

const { handleNodeCall } = await import("./control")
const { encodeNodeCallRequest, decodeNodeCallResponse } = await import("../../serialization/control")
const { HumanPassportProvider } = await import("@/libs/identity/tools/humanpassport")
const IdentityManager = (await import("@/libs/blockchain/gcr/gcr_routines/identityManager")).default
const { resetHumanPassportClaimGate, CLAIM_FETCH_BURST } = await import("@/libs/identity/humanPassportClaimGate")

const evm = (i: number) => "0x" + i.toString(16).padStart(40, "0")
const reported = {
    score: 25.5,
    passingScore: true,
    threshold: 20,
    stamps: ["Google"],
    lastScoreTimestamp: "2026-10-27T10:00:00.000Z",
    expirationTimestamp: "2027-01-27T10:00:00.000Z",
}

async function omniHumanPassportClaim(address: string, remoteAddress: string) {
    const buf = await handleNodeCall({
        message: {
            payload: encodeNodeCallRequest({
                method: "gcr_routine",
                params: [{ method: "getHumanPassportClaim", params: [address] }],
            }),
        },
        context: { peerIdentity: "", isAuthenticated: false, remoteAddress },
    } as never)
    return decodeNodeCallResponse(buf)
}

describe("handleNodeCall gcr_routine Human Passport rate limit", () => {
    const spies: { mockRestore(): void }[] = []

    beforeEach(() => {
        resetHumanPassportClaimGate()
        spies.push(
            spyOn(HumanPassportProvider, "getInstance").mockReturnValue({
                verifyAddress: async (address: string) => ({ ...reported, address }),
            } as never),
            spyOn(IdentityManager, "isXmWalletLinked").mockResolvedValue(true),
        )
    })
    afterEach(() => {
        spies.splice(0).forEach(s => s.mockRestore())
        resetHumanPassportClaimGate()
    })

    it("keeps unsigned IPv4 callers in separate buckets", async () => {
        for (let i = 0; i < CLAIM_FETCH_BURST; i++) {
            const res = await omniHumanPassportClaim(evm(i), "198.51.100.1")
            expect(res.status).toBe(200)
        }
        expect((await omniHumanPassportClaim(evm(CLAIM_FETCH_BURST), "198.51.100.1")).status).toBe(429)
        expect((await omniHumanPassportClaim(evm(CLAIM_FETCH_BURST), "198.51.100.2")).status).toBe(200)
    })

    it("groups unsigned IPv6 callers by /64", async () => {
        for (let i = 0; i < CLAIM_FETCH_BURST; i++) {
            const res = await omniHumanPassportClaim(evm(16 + i), `2001:db8:1:2::${i + 1}`)
            expect(res.status).toBe(200)
        }
        expect((await omniHumanPassportClaim(evm(21), "2001:db8:1:2::9")).status).toBe(429)
        expect((await omniHumanPassportClaim(evm(21), "2001:db8:1:3::1")).status).toBe(200)
    })
})

describe("handleNodeCall validator pool merge", () => {
    it("charges the frame to the merge budget before decoding it", async () => {
        const { __resetMergeBudget, reserveMergeBytes } = await import("@/libs/network/mergeBudget")
        const serialization = await import("../../serialization/control")
        const peer = "ab".repeat(32)
        const payload = encodeNodeCallRequest({ method: "mempool", params: [{ data: [] }] })
        // The budget refills with the clock; a slow runner would earn a fresh request
        setSystemTime(new Date(1_800_000_000_000))
        __resetMergeBudget()
        for (let size = 4 * 1024 * 1024; size >= 1; size = Math.floor(size / 2)) {
            while (!reserveMergeBytes(peer, size)) {
                // spend the budget
            }
        }
        const decode = spyOn(serialization, "decodeNodeCallRequest")
        const buf = await handleNodeCall({
            message: { payload },
            context: { peerIdentity: peer, isAuthenticated: true, isProvenValidator: async () => true },
        } as never)
        decode.mockRestore()
        __resetMergeBudget()
        setSystemTime()
        expect(decodeNodeCallResponse(buf).status).toBe(429)
        expect(decode).not.toHaveBeenCalled()
    })
})
