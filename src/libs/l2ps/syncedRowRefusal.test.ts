/**
 * A synced L2PS row is refused unless it is a transaction of the subnet it
 * was asked for, checked as a submission is before any decrypt.
 */
import { describe, expect, it, jest } from "bun:test"

const getL2PS = jest.fn(async () => null)
jest.mock("@/libs/l2ps/parallelNetworks", () => ({
    __esModule: true,
    default: { getInstance: () => ({ getL2PS, loadL2PS: async () => null }) },
}))

const { syncedL2PSRowRefusal } = await import("./syncedRowRefusal")

const row = (uid: string, original = "ab".repeat(32), hash = "cd".repeat(32)) =>
    ({ hash, content: { data: ["l2psEncryptedTx", { l2ps_uid: uid, original_hash: original }] } }) as any

describe("syncedL2PSRowRefusal", () => {
    it("refuses a row of another subnet, a malformed hash or a differing original hash before any decrypt", async () => {
        expect(await syncedL2PSRowRefusal("subnet-1", row("subnet-2"), "ab".repeat(32))).toContain("subnet")
        expect(await syncedL2PSRowRefusal("subnet-1", row("subnet-1", "ab".repeat(32), "XYZ"), "ab".repeat(32))).toContain("hash")
        expect(await syncedL2PSRowRefusal("subnet-1", row("subnet-1"), "ef".repeat(32))).toContain("original hash")
        expect(await syncedL2PSRowRefusal("subnet-1", { hash: "cd".repeat(32) } as any, "ab".repeat(32))).toContain("subnet")
        expect(getL2PS).not.toHaveBeenCalled()
    })

    it("refuses a row of a subnet this node cannot decrypt", async () => {
        expect(await syncedL2PSRowRefusal("subnet-1", row("subnet-1"), "ab".repeat(32))).toBe("subnet not joined")
    })
})
