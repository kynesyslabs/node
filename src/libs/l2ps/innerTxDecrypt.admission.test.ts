/**
 * An envelope the node is asked to take is opened on the main thread, before
 * any fee or balance check. It is bounded in size first, and one that failed
 * for a subnet is refused again without a second decryption.
 */
import { beforeEach, describe, expect, it, jest, setSystemTime } from "bun:test"
import { mockLogger } from "@/utilities/testSupport/coreMocks"

mockLogger()

const {
    decryptInnerTx,
    resetRefusedEnvelopes,
    L2PS_ENVELOPE_MAX_CHARS,
    L2PS_ENVELOPE_TOO_LARGE,
    L2PS_REFUSED_ENVELOPE_TTL_MS,
} = await import("./innerTxDecrypt")

const payload = (encrypted_data: string) => ({ l2ps_uid: "net", encrypted_data, tag: "t", nonce: "n" })
const envelope = (encrypted_data: string, kind = "l2psEncryptedTx") =>
    ({ content: { type: "l2psEncryptedTx", data: [kind, payload(encrypted_data)] } }) as never

const inner = { hash: "h", content: { from: "0xaa" } }
// A subnet instance as the SDK's L2PS: refuses a foreign outer shape before
// decrypting, opens only "GOOD", fails authentication on anything else
function subnet() {
    const decryptTx = jest.fn(async (tx: any): Promise<never> => {
        if (tx.content.data[0] !== "l2psEncryptedTx") throw new Error("Invalid encrypted transaction data type")
        if (tx.content.data[1].encrypted_data === "GOOD") return inner as never
        throw new Error("Decryption failed: bad tag")
    })
    return { decryptTx }
}

beforeEach(() => {
    resetRefusedEnvelopes()
    setSystemTime()
})

describe("L2PS envelope admission", () => {
    it("refuses an envelope over the size bound without decrypting it", async () => {
        const net = subnet()
        const big = envelope("A".repeat(L2PS_ENVELOPE_MAX_CHARS))
        await expect(decryptInnerTx(net, big, "admit")).rejects.toThrow(L2PS_ENVELOPE_TOO_LARGE)
        expect(net.decryptTx).not.toHaveBeenCalled()
        // A row the node already took is read whatever its size
        await expect(decryptInnerTx(net, big, "stored")).rejects.toThrow("bad tag")
        expect(net.decryptTx).toHaveBeenCalledTimes(1)
    })

    it("decrypts a failing envelope once, and refuses it again with the same reason", async () => {
        const net = subnet()
        for (let i = 0; i < 10; i++) {
            await expect(decryptInnerTx(net, envelope("AAAA"), "admit")).rejects.toThrow("Decryption failed: bad tag")
        }
        expect(net.decryptTx).toHaveBeenCalledTimes(1)
        // Another envelope is judged on its own
        await expect(decryptInnerTx(net, envelope("BBBB"), "admit")).rejects.toThrow("bad tag")
        expect(net.decryptTx).toHaveBeenCalledTimes(2)
    })

    it("does not remember an envelope that opened", async () => {
        const net = subnet()
        for (let i = 0; i < 3; i++) expect(await decryptInnerTx(net, envelope("GOOD"), "admit")).toBe(inner as never)
        expect(net.decryptTx).toHaveBeenCalledTimes(3)
    })

    it("does not let a forged outer shape refuse the genuine envelope with the same payload", async () => {
        const net = subnet()
        for (let i = 0; i < 5; i++) {
            await expect(decryptInnerTx(net, envelope("GOOD", "x"), "admit")).rejects.toThrow("data type")
        }
        expect(await decryptInnerTx(net, envelope("GOOD"), "admit")).toBe(inner as never)
    })

    it("keeps one subnet's refusals off another subnet instance", async () => {
        const wrong = subnet()
        wrong.decryptTx.mockRejectedValue(new Error("Transaction encrypted for different L2PS"))
        await expect(decryptInnerTx(wrong, envelope("GOOD"), "admit")).rejects.toThrow("different L2PS")
        expect(await decryptInnerTx(subnet(), envelope("GOOD"), "admit")).toBe(inner as never)
    })

    it("judges a refused envelope afresh once the refusal is old", async () => {
        const net = subnet()
        const start = Date.now()
        setSystemTime(start)
        await expect(decryptInnerTx(net, envelope("AAAA"), "admit")).rejects.toThrow("bad tag")
        setSystemTime(start + L2PS_REFUSED_ENVELOPE_TTL_MS - 1)
        await expect(decryptInnerTx(net, envelope("AAAA"), "admit")).rejects.toThrow("bad tag")
        expect(net.decryptTx).toHaveBeenCalledTimes(1)
        setSystemTime(start + L2PS_REFUSED_ENVELOPE_TTL_MS)
        await expect(decryptInnerTx(net, envelope("AAAA"), "admit")).rejects.toThrow("bad tag")
        expect(net.decryptTx).toHaveBeenCalledTimes(2)
    })
})
