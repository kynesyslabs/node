/**
 * Outside HTTP header verifies fill the pool's general lane; the node's own
 * round-critical work runs on the consensus lane so such a flood cannot
 * delay it: the peerlist report every member signs before merging, block
 * and sync transaction checks, and a member's merged pool.
 */

import { describe, expect, it, mock } from "bun:test"
import { mockLogger } from "@/utilities/testSupport/coreMocks"

mockLogger()
const lanes: Record<string, unknown[]> = { sign: [], validate: [] }
const pool = {
    sign: async (_alg: unknown, _data: unknown, lane?: unknown) => {
        lanes.sign.push(lane)
        return { signature: new Uint8Array(64) }
    },
    validate: async (txs: unknown[], _p: unknown, _d: unknown, lane?: unknown) => {
        lanes.validate.push(lane)
        return txs.map(() => ({ valid: true }))
    },
}
mock.module("@/libs/blockchain/validation/txValidatorPool", () => ({
    __esModule: true,
    default: { getInstance: () => pool },
}))
mock.module("src/libs/blockchain/validation/txValidatorPool", () => ({
    __esModule: true,
    default: { getInstance: () => pool },
}))

const { signReport } = await import("./peerlistEvidence")
const { verdictsUnder } = await import("@/libs/blockchain/validation/txSignatureRules")

describe("the node's own round work", () => {
    it("signs the peerlist report on the consensus lane", async () => {
        await signReport(5, "parent", []).catch(() => {})
        expect(lanes.sign).toEqual(["consensus"])
    })

    it("checks block and sync transactions on the consensus lane", async () => {
        await verdictsUnder({ isPostFork: true, signatureDomain: undefined } as any, [{ hash: "0x1" } as any])
        expect(lanes.validate).toEqual(["consensus"])
    })
})
