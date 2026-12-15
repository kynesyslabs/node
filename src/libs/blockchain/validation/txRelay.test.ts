/**
 * The relay signature tells gossip that the publishing node's broadcast
 * checks passed. The envelope's own signature, which the confirm step gives
 * the client, must never stand in for it.
 */
import { describe, expect, it, mock } from "bun:test"
import { createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify } from "node:crypto"
import { uint8ArrayToHex } from "@kynesyslabs/demosdk/encryption"
import Hashing from "src/libs/crypto/hashing"

const SPKI_ED25519 = Buffer.from("302a300506032b6570032100", "hex")

function keyPair() {
    const { privateKey, publicKey } = generateKeyPairSync("ed25519")
    const raw = publicKey.export({ format: "der", type: "spki" }).subarray(SPKI_ED25519.length)
    return { privateKey, publicHex: Buffer.from(raw).toString("hex") }
}

const node = keyPair()
const other = keyPair()
let signer = node

mock.module("src/utilities/sharedState", () => ({
    getSharedState: { signingAlgorithm: "ed25519", publicKeyHex: node.publicHex },
}))
mock.module("./txValidatorPool", () => ({
    default: {
        getInstance: () => ({
            sign: async (_algorithm: string, message: Uint8Array) => ({
                signature: new Uint8Array(sign(null, message, createPrivateKey(signer.privateKey.export({ format: "pem", type: "pkcs8" })))),
            }),
            verify: async (req: { message: Uint8Array; publicKey: Uint8Array; signature: Uint8Array }) =>
                verify(
                    null,
                    req.message,
                    createPublicKey({ key: Buffer.concat([SPKI_ED25519, Buffer.from(req.publicKey)]), format: "der", type: "spki" }),
                    req.signature,
                ),
        }),
    },
}))

const { signTxRelay, verifyTxRelay } = await import("./txRelay")

function envelope(signedBy = node) {
    const data = { valid: true, reference_block: 100, transaction: { hash: "0x" + "ab".repeat(32) } }
    // The confirm step's signature: over the envelope's digest, no domain
    const digest = new TextEncoder().encode(Hashing.sha256(JSON.stringify(data)))
    return {
        data,
        signature: { type: "ed25519", data: uint8ArrayToHex(new Uint8Array(sign(null, digest, signedBy.privateKey))) },
        rpc_public_key: { type: "ed25519", data: signedBy.publicHex },
    } as any
}

describe("tx relay signature", () => {
    it("verifies for the envelope this node relayed", async () => {
        signer = node
        const relayed = await signTxRelay(envelope())
        expect(await verifyTxRelay(relayed)).toBe(true)
    })

    it("does not verify once the envelope's data changed", async () => {
        signer = node
        const relayed = await signTxRelay(envelope())
        relayed.data = { ...relayed.data, reference_block: 101 }
        expect(await verifyTxRelay(relayed)).toBe(false)
    })

    it("is not stood in for by the envelope's own signature, which a client holds after confirm", async () => {
        const confirmed = envelope()
        expect(await verifyTxRelay({ ...confirmed, relay_signature: confirmed.signature })).toBe(false)
        expect(await verifyTxRelay(confirmed)).toBe(false)
    })

    it("refuses to relay an envelope another node signed", async () => {
        signer = node
        await expect(signTxRelay(envelope(other))).rejects.toThrow("not signed by this node")
    })

    it("does not verify when another key than the envelope's signer relayed it", async () => {
        signer = other
        const relayed = await signTxRelay(envelope(node))
        expect(await verifyTxRelay(relayed)).toBe(false)
        signer = node
    })
})
