// Run from the node repo with a built DACS SDK checkout as the sole argument.
import assert from "node:assert/strict"
import { verify } from "node:crypto"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { pathToFileURL } from "node:url"

const sdk = pathToFileURL(resolve(process.argv[2]) + "/")
const { canonicalize } = await import(new URL("dist/index.js", sdk))
const { verifyEnrollmentAnswer, parseTrustedNodePin } = await import(
    new URL("packages/dacs-client/src/host/enrollment-proof.mjs", sdk)
)
const vectors = JSON.parse(readFileSync(new URL(
    "../../src/libs/network/routines/nodecalls/__fixtures__/enrollment/vectors.json", import.meta.url,
), "utf8"))

for (const vector of vectors) {
    const { name, envelope, expected, signedBytesHex, trustedNode } = vector
    const { signature, ...unsigned } = envelope.response
    const bytes = Buffer.from(signedBytesHex, "hex")
    const { keyObject } = parseTrustedNodePin(trustedNode)
    assert(verify(null, bytes, keyObject, Buffer.from(signature, "base64url")))
    const canonical = Buffer.from("dacs-enrollment-answer/v1\n" + canonicalize(unsigned))
    assert.equal(bytes.equals(canonical), name !== "changed-entry")

    if (expected === "verified") {
        const entries = verifyEnrollmentAnswer(envelope, vector)
        assert.deepEqual(entries, unsigned.entries)
        console.log(name, "verified", entries.length, entries.length === 1 ? "entry" : "entries")
    } else {
        assert.throws(() => verifyEnrollmentAnswer(envelope, vector), { code: expected })
        console.log(name, "refused", expected)
    }
}
