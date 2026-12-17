# Signed participant enrollment

Send a JSON-RPC `nodeCall` with one plain `{message, data}` parameter, as the
DACS SDK does. The generic `demos.nodeCall()` helper adds extra fields that
the HTTP endpoint rejects. Generate a fresh 32-byte nonce for each call.

```json
{
  "method": "nodeCall",
  "params": [{
    "message": "getParticipantEnrollmentProof",
    "data": {
      "version": 1,
      "sellerClaim": "did:demos:agent:test-seller",
      "participantClaim": "did:demos:agent:current",
      "listingPin": {
        "listingId": "Café / 🍵",
        "version": 2,
        "contentHash": "abababababababababababababababababababababababababababababababab"
      },
      "nonce": "efefefefefefefefefefefefefefefefefefefefefefefefefefefefefefefef"
    }
  }]
}
```

All request and registry strings must already be in Unicode NFC, including
claims, Listing IDs and evidence. A non-NFC request returns RPC result 400.
A single non-NFC row invalidates the entire registry, even for unrelated
claims. Claims are nonempty strings compared exactly. The Listing id has 1–256 UTF-16
code units and its version is a positive safe integer. Both hex fields require
64 lowercase digits. The signed request echoes the four fields after `version`.

## Operator setup

Provision a fresh, dedicated Ed25519 seed in the node's secret environment
as `DACS_ENROLLMENT_ATTESTATION_KEY` (32 random bytes, 64 hex digits). Keep it
separate from all node identity, seller and buyer keys. Without it this read
returns 503 with `enrollment_attestation_key_not_configured`. Startup is unchanged.

The node refuses the committed test seed (`enrollment_attestation_test_key`)
and any seed that derives its own identity key (`enrollment_attestation_identity_key`).
It also refuses to sign if it cannot check the identity (`enrollment_identity_unavailable`).
All three return RPC result 503.

This command requires Node.js. With the variable set, run it from the
installed node checkout to print only the public key.

```sh
node --input-type=module <<'JS'
import { getPublicKeyAsync } from "@noble/ed25519"
const seed = process.env.DACS_ENROLLMENT_ATTESTATION_KEY
if (!/^[0-9a-fA-F]{64}$/.test(seed ?? "")) throw new Error("Invalid seed")
console.log(Buffer.from(await getPublicKeyAsync(Buffer.from(seed, "hex"))).toString("base64url"))
JS
```

Publish those 43 unpadded canonical base64url characters (32 raw public bytes)
with the endpoint and TP-1 genesis hash in your authenticated operator channel.
Sellers verify the announcement independently and pin the string as
`enrollmentAttestationKey`. Announce both old and new public keys and the
cutover time there before rotation. At cutover restart with the new seed and
have sellers explicitly update the pin. A changed key fails verification
until repinned. Never pin a key from an RPC response or a test fixture.

## Optional profile for private test networks only

Leave `DACS_ENROLLMENT_PROFILE_FILE` unset or empty for TP-1. For a private
network, generate and verify the signed SDK rig profile first. Use the same
attestation public key and genesis on both sides. Point the node setting at
a separate JSON file containing just the five fields below. Start with the
example registry's `entry.profile` and replace the two placeholders.

```json
{
  "id": "dacs-testnet-tp1",
  "revision": "TP-1",
  "base": "d45c0a292006b2fd2e40d2dbe0cd7ed518ad0f20",
  "chainIdentity": "<private genesis hash>",
  "pinVersion": "rig/<sha256 of the canonical signed SDK rig profile>"
}
```

Both hashes use 64 lowercase hex digits. Copy the SDK's digest of the exact
signed file bytes. Keep the module tuple unchanged in the registry. The node
checks the configured genesis against its own on every read and accepts the
TP-1 genesis only with the original TP-1 profile. Unknown or duplicate keys,
malformed values, non-NFC strings and a mismatched genesis yield RPC result 503.

Use the same file and mount rules as for the registry. The first use caches
the profile or its failure until restart. A successful load logs the SHA-256
of the five-field profile in canonical JSON. This local digest differs from
the signed SDK file digest in `pinVersion`. Restart after any profile change.

## Registry and snapshot

Set `DACS_ENROLLMENT_REGISTRY_FILE` to an operator-controlled local file
(relative paths start at the node working directory). Use a regular UTF-8
JSON file up to 1 MiB with no links in the path. Follow the
[registry example](../src/libs/network/routines/nodecalls/__fixtures__/enrollment/registry.json).
Each array row has exactly `sellerClaim`, `listingPin`, and `entry`.
The participant is `entry.claim`. Every row must match the selected profile
and the example's modules. Supply nonempty evidence and set `revoked` to a boolean.
The method is public. Include only information suitable for public disclosure.

With Docker Compose, set the variables in the Compose environment. Mount the
registry directory read-only under `services.node.volumes`, for example
`- /srv/dacs/registry:/registry:ro`. Set `DACS_ENROLLMENT_REGISTRY_FILE` to
the container path, for example `/registry/enrollments.json`. Mounting the
directory lets the node see atomic file replacements.

Publish updates by atomic file replacement. The node validates the entire
snapshot and checks the file identity and metadata around one published head
read. At published height zero it reads genesis even if block one is already
stored. A missing or mismatched block returns RPC result 503. The answer
includes every exact match in file order, including conflicts and
revocations. An unset or empty path, or a valid file with no matches, yields
a signed complete empty set. A missing configured file or directory returns
RPC result 503 with `enrollment_registry_missing`. The node logs the refusal
code locally. Invalid or changing data, more than 16 matches, or a reply exceeding
1 MiB yields an error. The registry is local to this operator. The signature
attests its contents at that observation and carries no consensus finality.

Success has `result: 200`, `require_reply: false`, `extra: ""` and the signed
`response`. The Ed25519 input is UTF-8 `dacs-enrollment-answer/v1`, one LF,
then SDK canonical JSON of the response without `signature`. The signature is
unpadded base64url. Verify against the pin and independently read
`getBlockByNumber` at the signed height on the same connection.
[Signed examples](../src/libs/network/routines/nodecalls/__fixtures__/enrollment/vectors.json)
include the original signed bytes even when an entry was subsequently changed.
