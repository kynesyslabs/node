/**
 * An envelope the node is asked to take is opened on the main thread, before
 * any fee or balance check. It is bounded in size first, and one that failed
 * is refused again without a second decryption.
 */
import { beforeEach, describe, expect, it, jest } from "bun:test"
import { mockLogger } from "@/utilities/testSupport/coreMocks"

mockLogger()

const { decryptInnerTx, resetRefusedEnvelopes, L2PS_ENVELOPE_MAX_CHARS, L2PS_ENVELOPE_TOO_LARGE } = await import(
    "./innerTxDecrypt"
)

const envelope = (encrypted_data: string) =>
    ({ content: { type: "l2psEncryptedTx", data: ["l2psEncryptedTx", { l2ps_uid: "net", encrypted_data, tag: "t", nonce: "n" }] } }) as never

const decryptTx = jest.fn(async (_tx: unknown): Promise<never> => {
    throw new Error("Decryption failed: bad tag")
})

beforeEach(() => {
    resetRefusedEnvelopes()
    decryptTx.mockClear()
})

describe("L2PS envelope admission", () => {
    it("refuses an envelope over the size bound without decrypting it", async () => {
        const big = envelope("A".repeat(L2PS_ENVELOPE_MAX_CHARS))
        await expect(decryptInnerTx({ decryptTx }, big, "admit")).rejects.toThrow(L2PS_ENVELOPE_TOO_LARGE)
        expect(decryptTx).not.toHaveBeenCalled()
        // A row the node already took is read whatever its size
        await expect(decryptInnerTx({ decryptTx }, big, "stored")).rejects.toThrow("bad tag")
        expect(decryptTx).toHaveBeenCalledTimes(1)
    })

    it("decrypts a failing envelope once, and refuses it again with the same reason", async () => {
        const bad = envelope("AAAA")
        for (let i = 0; i < 10; i++) {
            await expect(decryptInnerTx({ decryptTx }, bad, "admit")).rejects.toThrow("Decryption failed: bad tag")
        }
        expect(decryptTx).toHaveBeenCalledTimes(1)
        // Another envelope is judged on its own
        await expect(decryptInnerTx({ decryptTx }, envelope("BBBB"), "admit")).rejects.toThrow("bad tag")
        expect(decryptTx).toHaveBeenCalledTimes(2)
    })

    it("does not remember an envelope that opened", async () => {
        const inner = { hash: "h", content: { from: "0xaa" } }
        const opens = jest.fn(async () => inner as never)
        for (let i = 0; i < 3; i++) expect(await decryptInnerTx({ decryptTx: opens }, envelope("CCCC"), "admit")).toBe(inner as never)
        expect(opens).toHaveBeenCalledTimes(3)
    })
})
