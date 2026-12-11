/**
 * The relay's `hello` names its node key and session. Signed over the
 * client's nonce, it proves the key is this node's: a server that only claims
 * another node's key cannot produce it, so the client signs nothing for it.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test"
import { createPublicKey, verify } from "node:crypto"
import { Client, nodeIdentity, relay, resetRelay, startRelayServer, stopRelayServer } from "./relayHarness"

const { helloProofMessage, PROOF_DOMAIN } = await import("../proofs")
const { HELLO_SIGNATURES_PER_ADDRESS } = await import("../L2PSMessagingServer")

const NONCE = "3c".repeat(16)
const SPKI_ED25519 = Buffer.from("302a300506032b6570032100", "hex")

function signedByNode(nonce: string, nodeKey: string, session: string, signature: string): boolean {
    const key = createPublicKey({
        key: Buffer.concat([SPKI_ED25519, Buffer.from(nodeKey.replace(/^0x/, ""), "hex")]),
        format: "der",
        type: "spki",
    })
    return verify(null, Buffer.from(helloProofMessage(nodeKey, session, nonce)), key, Buffer.from(signature, "hex"))
}

beforeAll(() => startRelayServer())
afterAll(() => stopRelayServer())
beforeEach(() => resetRelay())

describe("the relay's hello", () => {
    test("is signed by the node key it names, over the client's nonce", async () => {
        const client = await Client.open(`?hello=${NONCE}`)
        const hello = await client.next("hello")
        client.close()

        const { nodeKey, session, proofDomain, signature } = hello.payload
        expect(nodeKey).toBe(nodeIdentity.publicKey)
        expect(session).toBe(relay.server.session)
        expect(proofDomain).toBe(PROOF_DOMAIN)
        expect(signature.type).toBe("ed25519")
        expect(signedByNode(NONCE, nodeKey, session, signature.data)).toBe(true)
        // Bound to this nonce: it proves nothing to a client that sent another
        expect(signedByNode("0".repeat(32), nodeKey, session, signature.data)).toBe(false)
    })

    test("carries no signature without a well-formed nonce", async () => {
        for (const query of ["", "?hello=short", `?hello=${NONCE.toUpperCase()}`]) {
            const client = await Client.open(query)
            const hello = await client.next("hello")
            client.close()
            expect(hello.payload.signature).toBeUndefined()
            expect(hello.payload.nodeKey).toBe(nodeIdentity.publicKey)
        }
    })

    test("goes out unsigned once an address used its signatures for the window", async () => {
        const signatures: unknown[] = []
        for (let i = 0; i <= HELLO_SIGNATURES_PER_ADDRESS; i++) {
            const client = await Client.open(`?hello=${NONCE}`)
            signatures.push((await client.next("hello")).payload.signature)
            client.close()
        }

        expect(signatures.slice(0, HELLO_SIGNATURES_PER_ADDRESS).every(s => s !== undefined)).toBe(true)
        expect(signatures[HELLO_SIGNATURES_PER_ADDRESS]).toBeUndefined()
    })
})
