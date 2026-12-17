/**
 * On the main-thread admission paths a transaction's signatures are verified
 * off the library's pure-JS code: ed25519 through node:crypto, which accepts
 * the same signatures, and a post-quantum one by the verifier passed in (the
 * verify workers). Without those options the library still decides.
 */
import { afterEach, describe, expect, it, spyOn } from "bun:test"
import { generateKeyPairSync, sign } from "node:crypto"

import { Cryptography } from "../../../../node_modules/@kynesyslabs/demosdk/build/encryption/Cryptography.js"
import { l2psTxSignaturePreimage, txSignaturePreimage } from "../../crypto/txSignaturePreimage"
import { validateTxSignature } from "./txValidator"

const { publicKey, privateKey } = generateKeyPairSync("ed25519")
const from = "0x" + publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("hex")
const hash = "ab".repeat(32)
const domain = { active: true, chainId: 7, ed25519SmallOrderRefusal: true }
const l2psDomain = { ...domain, l2psUid: "subnet-1" }
const sig = (bytes: Uint8Array) => sign(null, bytes, privateKey).toString("hex")
const good = sig(txSignaturePreimage(hash, domain.chainId, domain.active))
const goodL2ps = sig(l2psTxSignaturePreimage(hash, l2psDomain.chainId, l2psDomain.l2psUid))
const ed25519Tx = (data: string) =>
    ({ hash, content: { from, from_ed25519_address: from }, signature: { type: "ed25519", data } }) as never
const pqcTx = (coSignature: string) =>
    ({
        hash,
        content: { from: "0x" + "cd".repeat(32), from_ed25519_address: from },
        signature: { type: "ml-dsa", data: "ee".repeat(64) },
        ed25519_signature: coSignature,
    }) as never

describe("signature verification off the library's JS verify", () => {
    const spies: Array<{ mockRestore(): void }> = []
    afterEach(() => {
        while (spies.length > 0) spies.pop()!.mockRestore()
    })
    const jsVerify = () => {
        // The library's ed25519 verify (node-forge); unifiedCrypto is a Proxy, so spy beneath it.
        const spy = spyOn(Cryptography, "verify")
        spies.push(spy)
        return spy
    }

    it("judges ed25519 natively, L1 and L2PS alike, without the JS verify", async () => {
        const js = jsVerify()
        const native = { ...domain, ed25519Native: true }
        expect((await validateTxSignature(ed25519Tx(good), null, native)).valid).toBe(true)
        expect((await validateTxSignature(ed25519Tx(goodL2ps), null, { ...l2psDomain, ed25519Native: true })).valid).toBe(true)
        expect((await validateTxSignature(ed25519Tx(goodL2ps), null, native)).valid).toBe(false)
        expect((await validateTxSignature(ed25519Tx("00".repeat(64)), null, native)).valid).toBe(false)
        expect(js).not.toHaveBeenCalled()
    })

    it("agrees with the JS verify where the library decides", async () => {
        const js = jsVerify()
        expect((await validateTxSignature(ed25519Tx(good), null, domain)).valid).toBe(true)
        expect((await validateTxSignature(ed25519Tx(goodL2ps), null, domain)).valid).toBe(false)
        expect(js).toHaveBeenCalledTimes(2)
    })

    it("hands a post-quantum signature to the verifier passed in, after the native co-signature check", async () => {
        const js = jsVerify()
        const seen: string[] = []
        const elsewhere = async (signed: { algorithm: string }) => (seen.push(signed.algorithm), false)
        const native = { ...domain, ed25519Native: true }
        const refused = await validateTxSignature(pqcTx(good), null, native, elsewhere as never)
        expect(refused.valid).toBe(false)
        expect(refused.reason).toBe("Transaction signature verification failed")
        expect(seen).toEqual(["ml-dsa"])
        const badCo = await validateTxSignature(pqcTx("00".repeat(64)), null, native, elsewhere as never)
        expect(badCo.reason).toBe("Ed25519 signature verification failed")
        expect(seen).toEqual(["ml-dsa"])
        expect(js).not.toHaveBeenCalled()
    })
})
