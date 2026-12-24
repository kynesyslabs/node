/**
 * A synced L2PS row is refused unless it is a transaction of the subnet it
 * was asked for, checked as a submission is before any decrypt.
 */
import { describe, expect, it, jest } from "bun:test"
import { PoolBusyError } from "@/libs/blockchain/validation/txValidatorPool.errors"

const getL2PS = jest.fn(async (): Promise<unknown> => null)
jest.mock("@/libs/l2ps/parallelNetworks", () => ({
    __esModule: true,
    default: { getInstance: () => ({ getL2PS, loadL2PS: async () => null }) },
}))
const inner = { hash: "ab".repeat(32), content: { from: "0x" + "11".repeat(32) } }
let decrypt: () => Promise<unknown> = async () => inner
jest.mock("@/libs/l2ps/innerTxDecrypt", () => ({
    decryptInnerTx: async () => await decrypt(),
    innerTxSignatureDomain: () => ({ active: true, chainId: 1, l2psUid: "subnet-1" }),
}))
const signature = jest.fn(async (): Promise<{ success: boolean; message: string; busy?: boolean }> => ({
    success: true,
    message: "",
}))
jest.mock("src/libs/blockchain/transaction", () => ({
    __esModule: true,
    default: {
        structured: () => ({ valid: true, message: "" }),
        validateSignature: signature,
        isCoherent: () => true,
    },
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

    it("asks for a row again when the signature check is busy, rather than refuse it", async () => {
        getL2PS.mockImplementation(async () => ({}))
        expect(await syncedL2PSRowRefusal("subnet-1", row("subnet-1"), "ab".repeat(32))).toBeNull()
        signature.mockImplementation(async () => ({ success: false, message: "busy", busy: true }))
        await expect(syncedL2PSRowRefusal("subnet-1", row("subnet-1"), "ab".repeat(32))).rejects.toThrow("busy")
        signature.mockImplementation(async () => ({ success: false, message: "bad signature" }))
        expect(await syncedL2PSRowRefusal("subnet-1", row("subnet-1"), "ab".repeat(32))).toBe("bad signature")
        getL2PS.mockImplementation(async () => null)
    })

    it("asks for a row again when decrypting finds the verify pool full, and refuses what does not decrypt", async () => {
        getL2PS.mockImplementation(async () => ({}))
        try {
            decrypt = async () => {
                throw new PoolBusyError()
            }
            await expect(syncedL2PSRowRefusal("subnet-1", row("subnet-1"), "ab".repeat(32))).rejects.toBeInstanceOf(
                PoolBusyError,
            )
            decrypt = async () => {
                throw new Error("bad tag")
            }
            expect(await syncedL2PSRowRefusal("subnet-1", row("subnet-1"), "ab".repeat(32))).toBe("does not decrypt: bad tag")
        } finally {
            decrypt = async () => inner
            getL2PS.mockImplementation(async () => null)
        }
    })
})
