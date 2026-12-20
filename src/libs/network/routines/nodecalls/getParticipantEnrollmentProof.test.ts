import { afterAll, beforeEach, describe, expect, spyOn, test } from "bun:test"
import * as ed25519 from "@noble/ed25519"
import { createHash } from "node:crypto"
import { mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import Chain from "src/libs/blockchain/chain"
import log from "src/utilities/logger"
import { getSharedState } from "src/utilities/sharedState"
import { manageNodeCall } from "../../manageNodeCall"
import { readRpcBody } from "../../rpcBody"
import prove, { enrollmentSigningBytes } from "./getParticipantEnrollmentProof"
import { seedHex } from "./__fixtures__/enrollment/TEST-ONLY-ed25519.json"
import rows from "./__fixtures__/enrollment/registry.json"
import vectors from "./__fixtures__/enrollment/vectors.json"

const dir = mkdtempSync(join(process.cwd(), ".enrollment-"))
const path = join(dir, "registry.json")
const [current] = vectors
const { chainIdentity } = current.trustedNode
const { height: number, blockHash: hash } = current.observedBlock
const block = { number, hash } as Awaited<ReturnType<typeof Chain.getBlockByNumber>>
const previousGenesis = getSharedState.genesisBlockHash
const previousHeight = getSharedState.lastBlockNumber
const previousHash = getSharedState.lastBlockHash
const derivePublicKey = ed25519.getPublicKeyAsync
const derive = spyOn(ed25519, "getPublicKeyAsync")
const warning = spyOn(log, "warning").mockImplementation(() => {})
const info = spyOn(log, "info").mockImplementation(() => {})
const identity = new Uint8Array(32)
const genesis = spyOn(Chain, "getGenesisBlockHash")
const head = spyOn(Chain, "getBlockByNumber")
const data = { version: 1, ...current.request }
const { listingPin } = data
const nfdPin = { ...listingPin, listingId: listingPin.listingId.normalize("NFD") }
const message = "getParticipantEnrollmentProof"
const nodeCall = { message, data }
const body = JSON.stringify({ method: "nodeCall", params: [nodeCall] })
const parse = (text: string) => readRpcBody(new Request("http://node/", { method: "POST", body: text }),
    { verified: false, bodyHash: null }, 1024 * 1024)

beforeEach(() => {
    // Stub only the key comparison for positive cases. Signing and signature
    // verification still use the real TEST-ONLY fixture and Ed25519.
    derive.mockReset().mockResolvedValue(new Uint8Array(32).fill(1))
    getSharedState.keypair = { publicKey: identity, privateKey: null }
    getSharedState.genesisBlockHash = chainIdentity
    getSharedState.lastBlockNumber = number
    getSharedState.lastBlockHash = hash
    warning.mockClear()
    info.mockClear()
    genesis.mockReset().mockResolvedValue(chainIdentity)
    head.mockReset().mockResolvedValue(block)
    process.env.DACS_ENROLLMENT_ATTESTATION_KEY = seedHex
    process.env.DACS_ENROLLMENT_REGISTRY_FILE = path
    delete process.env.DACS_ENROLLMENT_PROFILE_FILE
    rmSync(path, { force: true })
    writeFileSync(path, JSON.stringify(rows))
})

afterAll(() => {
    getSharedState.keypair = null
    getSharedState.genesisBlockHash = previousGenesis
    getSharedState.lastBlockNumber = previousHeight
    getSharedState.lastBlockHash = previousHash
    derive.mockRestore()
    warning.mockRestore()
    info.mockRestore()
    head.mockRestore()
    genesis.mockRestore()
    delete process.env.DACS_ENROLLMENT_ATTESTATION_KEY
    delete process.env.DACS_ENROLLMENT_REGISTRY_FILE
    delete process.env.DACS_ENROLLMENT_PROFILE_FILE
    rmSync(dir, { recursive: true, force: true })
})

async function refused(input: unknown, status: number, reason?: string) {
    const reply = await prove(input)
    expect(reply.result).toBe(status)
    expect(reply.require_reply).toBe(false)
    expect(reply.response).toEqual({ error: reason ?? expect.any(String) })
    expect(reply.extra).toEqual({ reason: reply.response.error })
}

test("SDK body reaches the registered nodeCall and reads the published block once", async () => {
    const parsed = await parse(body)
    if (!parsed.ok) throw new Error("body refused")
    const call = (parsed.payload as { params: [typeof nodeCall] }).params[0]
    const reply = await manageNodeCall({ ...call, muid: "" }, "", "localhost")
    expect(reply).toEqual(current.envelope)
    expect(genesis).toHaveBeenCalledTimes(1)
    expect(head).toHaveBeenCalledTimes(1)
    expect(head).toHaveBeenCalledWith(number)
})

test("signs genesis while block one awaits publication, with or without a registry", async () => {
    getSharedState.lastBlockNumber = 0
    getSharedState.lastBlockHash = chainIdentity
    for (const registry of [path, ""]) {
        process.env.DACS_ENROLLMENT_REGISTRY_FILE = registry
        head.mockResolvedValueOnce({ number: 0, hash: chainIdentity } as typeof block)
        expect((await prove(data)).response).toMatchObject({ height: 0, blockHash: chainIdentity })
        expect(head).toHaveBeenLastCalledWith(0)
        head.mockResolvedValueOnce({ number: 1, hash: chainIdentity } as typeof block)
        await refused(data, 503, "enrollment_block_unavailable")
    }
    head.mockClear()
    getSharedState.lastBlockNumber = -1
    await refused(data, 503, "enrollment_block_unavailable")
    expect(head).not.toHaveBeenCalled()
})

test("refuses ambiguous HTTP input and extra nodeCall fields or parameters", async () => {
    for (const raw of [
        body.replace("\"version\":1", "\"version\":0,\"vers\\u0069on\":1"),
        body.replace("\"listingId\":", "\"listingId\":\"other\",\"listingId\":"),
        JSON.stringify({ method: "nodeCall", params: [{ ...nodeCall, extra: true }] }),
        JSON.stringify({ method: "nodeCall", params: [nodeCall, nodeCall] }),
    ]) expect(await parse(raw)).toMatchObject({ ok: false, status: 400 })
})

describe("closed request", () => {
    for (const [label, invalid] of Object.entries({
        null: null, array: [], string: "request", extra: { ...data, extra: true },
        version: { ...data, version: 2 }, stringVersion: { ...data, version: "1" },
        emptySeller: { ...data, sellerClaim: "" }, sellerType: { ...data, sellerClaim: {} },
        emptyParticipant: { ...data, participantClaim: "" }, participantType: { ...data, participantClaim: 1 },
        nfdSeller: { ...data, sellerClaim: "Cafe\u0301" },
        nfdParticipant: { ...data, participantClaim: "Cafe\u0301" },
        nfdListing: { ...data, listingPin: nfdPin },
        surrogate: { ...data, sellerClaim: "\ud800" }, longClaim: { ...data, sellerClaim: "a".repeat(1024 ** 2) },
        upperNonce: { ...data, nonce: "A".repeat(64) }, shortNonce: { ...data, nonce: "a".repeat(63) },
        longNonce: { ...data, nonce: "a".repeat(65) }, nonHexNonce: { ...data, nonce: "g".repeat(64) },
        nonceType: { ...data, nonce: [data.nonce] },
    })) test(label, () => refused(invalid, 400, "invalid_enrollment_request"))

    for (const field of Object.keys(data)) test("missing " + field, async () => {
        const input = { ...data }
        Reflect.deleteProperty(input, field)
        await refused(input, 400)
        expect(genesis).not.toHaveBeenCalled()
    })

    for (const field of Object.keys(listingPin)) test("missing pin " + field, async () => {
        const pin = { ...listingPin }
        Reflect.deleteProperty(pin, field)
        await refused({ ...data, listingPin: pin }, 400)
    })

    for (const [label, pin] of Object.entries({
        null: null, array: [], extra: { ...listingPin, extra: true },
        empty: { ...listingPin, listingId: "" }, type: { ...listingPin, listingId: 1 },
        long: { ...listingPin, listingId: "a".repeat(257) }, surrogate: { ...listingPin, listingId: "\udfff" },
        string: { ...listingPin, version: "1" }, zero: { ...listingPin, version: 0 },
        negative: { ...listingPin, version: -1 }, fraction: { ...listingPin, version: 1.5 },
        unsafe: { ...listingPin, version: 2 ** 53 }, hashType: { ...listingPin, contentHash: [] },
        shortHash: { ...listingPin, contentHash: "a" }, upperHash: { ...listingPin, contentHash: "B".repeat(64) },
    })) test("pin " + label, () => refused({ ...data, listingPin: pin }, 400))
})

test("missing and invalid attestation key fail before reading chain state", async () => {
    delete process.env.DACS_ENROLLMENT_ATTESTATION_KEY
    await refused(data, 503, "enrollment_attestation_key_not_configured")
    for (const invalid of ["zz".repeat(32), seedHex.slice(2), seedHex + "00"]) {
        process.env.DACS_ENROLLMENT_ATTESTATION_KEY = invalid
        await refused(data, 503, "invalid_enrollment_attestation_key")
    }
    expect(genesis).not.toHaveBeenCalled()
})

test("refuses the TEST-ONLY seed in either hex case before chain reads", async () => {
    for (const seed of [seedHex, seedHex.toUpperCase()]) {
        process.env.DACS_ENROLLMENT_ATTESTATION_KEY = seed
        derive.mockImplementationOnce(derivePublicKey)
        await refused(data, 503, "enrollment_attestation_test_key")
    }
    expect(genesis).not.toHaveBeenCalled()
})

test("refuses a matching or unavailable node identity before chain reads", async () => {
    derive.mockResolvedValueOnce(identity)
    await refused(data, 503, "enrollment_attestation_identity_key")
    getSharedState.keypair = null
    await refused(data, 503, "enrollment_identity_unavailable")
    expect(genesis).not.toHaveBeenCalled()
})

test("unapproved genesis, unavailable chain, invalid height and hash fail closed", async () => {
    genesis.mockResolvedValueOnce("00".repeat(32))
    await refused(data, 503)
    head.mockRejectedValueOnce(new Error("private diagnostic"))
    await refused(data, 503, "enrollment_unavailable")
    for (const invalid of [null, ...[-1, -0, 0, 0.1, 2 ** 53].map(number => ({ number, hash })),
        { number, hash: hash.toUpperCase() }, { number, hash: "00" }]) {
        head.mockResolvedValueOnce(invalid as typeof block)
        await refused(data, 503)
    }
    getSharedState.lastBlockNumber = 0
    head.mockResolvedValueOnce({ number: 0, hash } as typeof block)
    await refused(data, 503, "enrollment_block_unavailable")
})

const tp1 = rows[0].entry.profile
const rig = { ...tp1, chainIdentity: "ab".repeat(32), pinVersion: "rig/" + "cd".repeat(32) }
const profilePath = join(dir, "profile.json")

// Each module instance models a fresh process with its own first-use cache.
let instance = 0
async function configured(text: string) {
    writeFileSync(profilePath, text)
    process.env.DACS_ENROLLMENT_PROFILE_FILE = profilePath
    const handler = await import(`./getParticipantEnrollmentProof.ts?profile=${++instance}`)
    return handler.default as typeof prove
}

for (const registry of [path, ""]) describe(registry ? "configured registry" : "empty registry", () => {
    beforeEach(() => {
        process.env.DACS_ENROLLMENT_REGISTRY_FILE = registry
    })

    test("refuses TP-1 genesis after a private boot or without a boot genesis", async () => {
        getSharedState.lastBlockNumber = 0
        getSharedState.lastBlockHash = chainIdentity
        head.mockResolvedValue({ number: 0, hash: chainIdentity } as typeof block)
        for (const boot of [rig.chainIdentity, "", null]) {
            getSharedState.genesisBlockHash = boot
            await refused(data, 503, "enrollment_chain_unavailable")
        }
        expect(head).not.toHaveBeenCalled()
    })

    test("refuses a matching private profile and database after a TP-1 boot", async () => {
        const handler = await configured(JSON.stringify(rig))
        genesis.mockResolvedValue(rig.chainIdentity)
        getSharedState.lastBlockNumber = 0
        getSharedState.lastBlockHash = rig.chainIdentity
        head.mockResolvedValue({ number: 0, hash: rig.chainIdentity } as typeof block)
        writeFileSync(path, JSON.stringify([{ ...rows[0], entry: { ...rows[0].entry, profile: rig } }]))
        expect(await handler(data)).toMatchObject({ result: 503, response: { error: "enrollment_chain_unavailable" } })
        expect(head).not.toHaveBeenCalled()
    })

    test("refuses an unavailable database genesis before reading the head", async () => {
        genesis.mockRejectedValueOnce(new Error("database offline"))
        await refused(data, 503, "enrollment_chain_unavailable")
        expect(head).not.toHaveBeenCalled()
    })

    test("refuses a different hash at the published height", async () => {
        head.mockResolvedValueOnce({ number, hash: "ef".repeat(32) } as typeof block)
        await refused(data, 503, "enrollment_block_unavailable")
        expect(head).toHaveBeenCalledWith(number)
    })

    test("refuses a missing published hash before reading the head", async () => {
        getSharedState.lastBlockHash = ""
        await refused(data, 503, "enrollment_block_unavailable")
        expect(head).not.toHaveBeenCalled()
    })

    test("uses the number and hash published together before the lookup", async () => {
        head.mockImplementationOnce(async () => {
            getSharedState.lastBlockNumber = number + 1
            getSharedState.lastBlockHash = "ef".repeat(32)
            return block
        })
        expect((await prove(data)).response).toMatchObject({ height: number, blockHash: hash })
    })
})

test("pins one canonical rig profile, checks genesis and every row, and signs the matching entry", async () => {
    const handler = await configured(JSON.stringify(rig))
    getSharedState.genesisBlockHash = rig.chainIdentity
    expect(await handler(data)).toMatchObject({ result: 503, response: { error: "enrollment_chain_unavailable" } })
    expect(head).not.toHaveBeenCalled()
    genesis.mockResolvedValue(rig.chainIdentity)
    rmSync(profilePath)
    const entry = { ...rows[0].entry, profile: rig }
    const row = { ...rows[0], entry }
    writeFileSync(path, JSON.stringify([row, rows[1]]))
    expect((await handler(data)).result).toBe(503)
    writeFileSync(path, JSON.stringify([row]))
    const reply = await handler(data)
    expect(reply).toMatchObject({ result: 200, response: { chainIdentity: rig.chainIdentity, entries: [entry] } })
    const { signature, ...unsigned } = reply.response
    const key = await derivePublicKey(Buffer.from(seedHex, "hex"))
    expect(await ed25519.verifyAsync(Buffer.from(signature, "base64url"), enrollmentSigningBytes(unsigned), key)).toBe(true)
    const digest = createHash("sha256").update(JSON.stringify(rig, Object.keys(rig).sort())).digest("hex")
    expect(info.mock.calls).toEqual([[`[getParticipantEnrollmentProof] profile sha256=${digest}`]])
})

test("invalid profiles and TP-1 relabels refuse even an empty registry until restart", async () => {
    delete process.env.DACS_ENROLLMENT_REGISTRY_FILE
    for (const text of [
        "{", "null", "[]", JSON.stringify({ ...rig, modules: rows[0].entry.modules }),
        JSON.stringify(rig).replace("{", "{\"id\":\"other\","),
        ...[{ chainIdentity: "AA".repeat(32) }, { chainIdentity: "ab" }, { pinVersion: "rig/00" },
            { pinVersion: "Cafe\u0301" }, { base: "ab".repeat(20) }, { id: undefined },
        ].map(change => JSON.stringify({ ...rig, ...change })),
        ...[{ id: "other" }, { revision: "other" }, { pinVersion: rig.pinVersion }]
            .map(change => JSON.stringify({ ...tp1, ...change })),
    ]) {
        const handler = await configured(text)
        expect(await handler(data)).toMatchObject({ result: 503, response: { error: "enrollment_profile_unavailable" } })
        writeFileSync(profilePath, JSON.stringify(tp1))
        expect((await handler(data)).result).toBe(503)
    }
    expect(genesis).not.toHaveBeenCalled()
    expect(info).not.toHaveBeenCalled()
})

test("a missing profile cannot fall back to TP-1, but an explicit TP-1 file preserves the vector", async () => {
    const text = JSON.stringify(tp1)
    const missing = await configured(text)
    rmSync(profilePath)
    expect(await missing(data)).toMatchObject({ result: 503, response: { error: "enrollment_profile_unavailable" } })
    const explicit = await configured(text)
    expect(await explicit(data)).toEqual(current.envelope)
})

for (const vector of vectors) test("signed vector " + vector.name, async () => {
    const { envelope, trustedNode, request, name, signedBytesHex } = vector
    const key = await derivePublicKey(Buffer.from(seedHex, "hex"))
    expect(Buffer.from(key).toString("base64url")).toBe(trustedNode.publicKey)
    const { signature, ...unsigned } = envelope.response
    const sig = Buffer.from(signature, "base64url")
    expect(await ed25519.verifyAsync(sig, Buffer.from(signedBytesHex, "hex"), key)).toBe(true)
    const bytes = enrollmentSigningBytes(unsigned)
    const intact = name !== "changed-entry"
    expect(bytes.toString("hex") === signedBytesHex).toBe(intact)
    expect(await ed25519.verifyAsync(sig, bytes, key)).toBe(intact)
    const actual = await prove({ version: 1, ...unsigned.request })
    expect(actual).toEqual(intact ? envelope : current.envelope)
    const { signature: actualSignature, ...signed } = actual.response
    expect(actualSignature).toBe(signature)
    expect(enrollmentSigningBytes(signed).toString("hex")).toBe(signedBytesHex)
    if (vector.expected === "verified") expect(unsigned.request).toEqual(request)
    else if (intact) expect(unsigned.request).not.toEqual(request)
})

test("unset registry or any mismatch signs a complete empty set", async () => {
    const empty = { result: 200, response: { entries: [], complete: true, signature: expect.any(String) } }
    for (const change of [
        { sellerClaim: data.sellerClaim + " " }, { participantClaim: "other" },
        { listingPin: { ...listingPin, listingId: listingPin.listingId + " " } },
        { listingPin: { ...listingPin, contentHash: "aa".repeat(32) } },
        { listingPin: { ...listingPin, version: 3 } },
    ]) expect(await prove({ ...data, ...change })).toMatchObject(empty)
    delete process.env.DACS_ENROLLMENT_REGISTRY_FILE
    expect(await prove(data)).toMatchObject(empty)
})

test("missing configured file or parent refuses and logs only the reason code", async () => {
    rmSync(path)
    for (const location of [path, join(dir, "missing", "registry.json")]) {
        process.env.DACS_ENROLLMENT_REGISTRY_FILE = location
        await refused(data, 503, "enrollment_registry_missing")
    }
    expect(head).not.toHaveBeenCalled()
    const message = "[getParticipantEnrollmentProof] enrollment_registry_missing"
    expect(warning.mock.calls).toEqual([[message], [message]])
})

test("refuses an NFC current row paired with an NFD revocation of the same Listing", async () => {
    const row = rows[0]
    const revoked = { ...row, listingPin: nfdPin, entry: { ...row.entry, revoked: true } }
    writeFileSync(path, JSON.stringify([row, revoked]))
    await refused(data, 503, "enrollment_unavailable")
})

test("keeps all conflicts and revoked matches up to 16, never truncates", async () => {
    const records = Array.from({ length: 16 }, (_, i) => ({
        ...rows[0], entry: { ...rows[0].entry, evidence: String(i), revoked: i % 2 === 0 },
    }))
    writeFileSync(path, JSON.stringify([...records, rows[1]]))
    expect((await prove(data)).response.entries).toEqual(records.map(row => row.entry))
    writeFileSync(path, JSON.stringify([...records, ...rows]))
    await refused(data, 503, "enrollment_answer_too_large")
})

test("any bad row refuses the whole registry, even for an unrelated claim", async () => {
    const row = rows[1]
    const { entry } = row
    for (const invalid of [
        null, { ...row, extra: 1 }, { ...row, sellerClaim: "" }, { ...row, listingPin: {} },
        { ...row, sellerClaim: "Cafe\u0301" }, { ...row, listingPin: nfdPin },
        ...[null, { ...entry, extra: 1 }, { ...entry, claim: "" }, { ...entry, evidence: "" },
            { ...entry, claim: "Cafe\u0301" }, { ...entry, evidence: "Cafe\u0301" },
            { ...entry, evidence: "\ud800" }, { ...entry, revoked: 0 }, { ...entry, modules: [] },
            { ...entry, profile: { ...entry.profile, revision: "other" } },
            { ...entry, modules: { ...entry.modules, CORE: "other" } },
        ].map(entry => ({ ...row, entry })),
    ]) {
        writeFileSync(path, JSON.stringify([rows[0], invalid]))
        await refused(data, 503)
    }
})

test("rejects malformed, ambiguous, invalid UTF-8 and oversized files", async () => {
    for (const content of ["", "{}", "[", JSON.stringify(rows).replace("\"entry\":", "\"entry\":{},\"entry\":"),
        Buffer.from([91, 34, 255, 34, 93]), "[]".padEnd(1024 ** 2 + 1)]) {
        writeFileSync(path, content)
        await refused(data, 503)
    }
})

test("bounds the encoded response even when file and request each fit", async () => {
    const claim = "s".repeat(1024 ** 2 - 750)
    writeFileSync(path, JSON.stringify([{ ...rows[0], sellerClaim: claim }]))
    await refused({ ...data, sellerClaim: claim }, 503, "enrollment_answer_too_large")
})

test("rejects directories, linked files, broken links and linked parents", async () => {
    symlinkSync(path, join(dir, "link"))
    symlinkSync(dir, join(dir, "parent"))
    symlinkSync(join(dir, "missing"), join(dir, "broken"))
    for (const location of [dir, join(dir, "link"), join(dir, "broken"), join(dir, "parent/registry.json")]) {
        process.env.DACS_ENROLLMENT_REGISTRY_FILE = location
        await refused(data, 503)
    }
})

test("replacement during the head read refuses the snapshot", async () => {
    head.mockImplementationOnce(async () => {
        writeFileSync(path + ".next", "[]")
        renameSync(path + ".next", path)
        return block
    })
    await refused(data, 503)
})

test("a registry disappearing during the head read refuses the snapshot", async () => {
    head.mockImplementationOnce(async () => {
        rmSync(path)
        return block
    })
    await refused(data, 503, "enrollment_registry_missing")
})

test("preserves literal replacement characters but refuses invalid UTF-8", async () => {
    const raw = Buffer.from(body)
    raw[raw.indexOf("test-seller")] = 0xff
    const req = new Request("http://node/", { method: "POST", body: raw })
    expect(await readRpcBody(req, { verified: false, bodyHash: null }, 1024 ** 2))
        .toMatchObject({ ok: false, status: 400 })
    expect(await parse(body.replace("test-seller", "\ufffd"))).toMatchObject({ ok: true })

    const file = Buffer.from(JSON.stringify(rows))
    file[file.indexOf("test-seller")] = 0xff
    writeFileSync(path, file)
    await refused(data, 503)
})
