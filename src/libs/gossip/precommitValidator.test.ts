/**
 * A gossiped precommit is added to the stored block once, held when the
 * block has not landed yet, and relayed whenever it verifies.
 */

import { beforeEach, describe, expect, it, mock, setSystemTime } from "bun:test"

const ME = "0xme"
const COMMITTEE = ["0xa", "0xb", "0xc", ME]
const HASH = "ab".repeat(32)
const ROUND = 1_800_000_000

const state: { lastBlockNumber: number; publicKeyHex: string; signingAlgorithm?: string } = {
    lastBlockNumber: 100,
    publicKeyHex: ME,
}
type Stored = { hash: string; validation_data: { round: number; signatures: Record<string, string> } }
const blocks = new Map<number, Stored>()
const bookPrecommits: Record<string, string> = {}
let verifyThrows = false

const getBlockCertificate = mock(async (n: number) => blocks.get(n) ?? null)
const addBlockSignature = mock(async (n: number, hash: string, signer: string, signature: string) => {
    const stored = blocks.get(n)
    if (!stored || stored.hash !== hash || stored.validation_data.signatures[signer]) return false
    stored.validation_data.signatures[signer] = signature
    return true
})
const countedSignatures = mock(
    async (message: string, signatures: Record<string, string>, _eligible: Set<string>, _canonical: boolean, unverified: string[]) => {
        const counted = new Map<string, string>()
        for (const [signer, signature] of Object.entries(signatures)) {
            if (verifyThrows) unverified.push(signer)
            else if (signature === sign(message, signer)) counted.set(signer, signature)
        }
        return counted
    },
)
const publishPrecommit = mock(async (_record: unknown) => true)
let ownVerdict: { kind: "ours" } | { kind: "foreign"; reason: string } = { kind: "ours" }
const checkOwnSignature = mock((_block: { number: number; hash: string; timestamp: number }) => ownVerdict)
const quiet = () => undefined
const messages = await import("src/libs/consensus/v2/commitLock/messages")

mock.module("src/utilities/logger", () => ({ default: { debug: quiet, info: quiet, warning: quiet, error: quiet } }))
mock.module("@/utilities/sharedState", () => ({ getSharedState: state }))
mock.module("src/libs/blockchain/chain", () => ({ default: { getBlockCertificate, addBlockSignature } }))
mock.module("src/libs/blockchain/validation/verifyBlock", () => ({ countedSignatures }))
const getBoundCommittee = mock(async (parent: number) => {
    if (parent > state.lastBlockNumber) throw new Error(`block ${parent} not found`)
    return COMMITTEE
})
mock.module("src/libs/consensus/v2/routines/getShard", () => ({
    getBoundCommittee,
}))
mock.module("src/libs/consensus/v2/commitLock/domain", () => ({
    ...messages,
    commitLockActive: () => true,
    isBlockHash: (v: unknown) => typeof v === "string" && v.length > 0 && v.length <= 128,
}))
mock.module("src/libs/consensus/v2/commitLock/votes", () => ({
    precommitBook: { precommitsFor: () => bookPrecommits },
}))
mock.module("@/forks/forkGates", () => ({ isForkActive: () => false }))
mock.module("src/libs/identity/foreignSignature", () => ({ checkOwnSignature }))
mock.module("./metrics", () => ({ recordVerdict: quiet }))
mock.module("./GossipManager", () => ({
    GossipManager: { isEnabled: () => true, getInstance: () => ({ publishPrecommit }) },
}))

const { validatePrecommitMessage, onBlockStored, __resetPrecommitGossip } = await import(
    "./precommits?precommit-validator-test" as "./precommits"
)
const { rememberKnownOrigin, __resetKnownOrigins } = await import("./knownOrigins")
const {
    PRECOMMITS_MAX_BYTES,
    PRECOMMITS_ORIGIN_BURST,
    PRECOMMITS_UNVERIFIED_BURST,
} = await import("./topics")

function sign(message: string, signer: string): string {
    return `signed(${message})by(${signer})`
}

function record(over: Partial<{ height: number; round: number; hash: string; signer: string; signature: string }> = {}) {
    const r = { height: 100, round: ROUND, hash: HASH, signer: "0xa", ...over }
    return {
        ...r,
        signature: over.signature ?? sign(messages.precommitMessage(r.height, r.round, r.hash), r.signer),
    }
}

const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value))
const check = async (value: unknown, origin = "peer") => (await validatePrecommitMessage(encode(value), origin)).result

function store(height: number, signers: string[], hash = HASH, round = ROUND) {
    const signatures: Record<string, string> = {}
    for (const signer of signers) signatures[signer] = sign(messages.precommitMessage(height, round, hash), signer)
    blocks.set(height, { hash, validation_data: { round, signatures } })
    return { number: height, hash, validation_data: { round, signatures } }
}

let clock = 1_800_000_000_000
beforeEach(() => {
    // A fresh minute refills the origin budget.
    setSystemTime(new Date((clock += 600_000)))
    state.lastBlockNumber = 100
    delete state.signingAlgorithm
    blocks.clear()
    for (const key of Object.keys(bookPrecommits)) delete bookPrecommits[key]
    verifyThrows = false
    ownVerdict = { kind: "ours" }
    __resetPrecommitGossip()
    __resetKnownOrigins()
    for (const fn of [
        getBlockCertificate,
        addBlockSignature,
        countedSignatures,
        getBoundCommittee,
        publishPrecommit,
        checkOwnSignature,
    ]) fn.mockClear()
})

describe("precommit gossip admission", () => {
    it("adds a missing committee signature to the stored block and relays it", async () => {
        store(100, ["0xb", "0xc", ME])
        expect(await check(record())).toBe("accept")
        expect(Object.keys(blocks.get(100).validation_data.signatures).sort()).toEqual([...COMMITTEE].sort())
    })

    it("relays a signature the block already carries without storing it again", async () => {
        store(100, COMMITTEE)
        expect(await check(record())).toBe("accept")
        expect(countedSignatures).toHaveBeenCalledTimes(1)
        expect(addBlockSignature).not.toHaveBeenCalled()
    })

    it("drops a different signature from a signer the block already carries, unchecked", async () => {
        store(100, COMMITTEE)
        expect(await check(record({ signature: "another" }))).toBe("ignore")
        expect(countedSignatures).not.toHaveBeenCalled()
        expect(addBlockSignature).not.toHaveBeenCalled()
    })

    it("holds our own key's precommit against the signing record before adding it", async () => {
        store(100, ["0xa", "0xb", "0xc"])
        ownVerdict = { kind: "foreign", reason: "a second copy signed it" }
        expect(await check(record({ signer: ME }))).toBe("ignore")
        expect(checkOwnSignature).toHaveBeenCalledWith({ number: 100, hash: HASH, timestamp: ROUND })
        expect(addBlockSignature).not.toHaveBeenCalled()

        ownVerdict = { kind: "ours" }
        expect(await check(record({ signer: ME }))).toBe("accept")
        expect(blocks.get(100).validation_data.signatures[ME]).toBeDefined()
    })

    it("holds a pending precommit by our key against the signing record too", async () => {
        ownVerdict = { kind: "foreign", reason: "a second copy signed it" }
        expect(await check(record({ height: 101, signer: ME }))).toBe("ignore")
        expect(checkOwnSignature).toHaveBeenCalledTimes(1)
    })

    it("leaves other signers' precommits out of the signing record check", async () => {
        store(100, ["0xb", "0xc", ME])
        expect(await check(record())).toBe("accept")
        expect(checkOwnSignature).not.toHaveBeenCalled()
    })

    it("rejects a signer outside the committee", async () => {
        store(100, ["0xb", "0xc", ME])
        expect(await check(record({ signer: "0xstranger" }))).toBe("reject")
        expect(addBlockSignature).not.toHaveBeenCalled()
    })

    it("rejects a signature that does not verify", async () => {
        store(100, ["0xb", "0xc", ME])
        expect(await check(record({ signature: "forged" }))).toBe("reject")
        expect(addBlockSignature).not.toHaveBeenCalled()
    })

    it("ignores a signature when the check could not run", async () => {
        store(100, ["0xb", "0xc", ME])
        verifyThrows = true
        expect(await check(record())).toBe("ignore")
        expect(addBlockSignature).not.toHaveBeenCalled()
    })

    it("ignores a precommit for another block or round at that height", async () => {
        store(100, ["0xb", "0xc", ME])
        expect(await check(record({ hash: "cd".repeat(32) }))).toBe("ignore")
        expect(await check(record({ round: ROUND + 1 }))).toBe("ignore")
        expect(countedSignatures).not.toHaveBeenCalled()
    })

    it("takes heights from two behind the tip to one ahead, and no others", async () => {
        for (const height of [98, 99, 100]) store(height, ["0xb", "0xc", ME])
        expect(await check(record({ height: 97 }))).toBe("ignore")
        expect(await check(record({ height: 102 }))).toBe("ignore")
        expect(await check(record({ height: 98 }))).toBe("accept")
        expect(await check(record({ height: 101 }))).toBe("accept")
    })

    it.each([
        ["text that is not JSON", new TextEncoder().encode("{")],
        ["a record without a signature", encode({ height: 100, round: ROUND, hash: HASH, signer: "0xa" })],
        ["a height of zero", encode(record({ height: 0 }))],
        ["a round that is not a number", encode({ ...record(), round: "1" })],
        ["an oversized message", new Uint8Array(PRECOMMITS_MAX_BYTES + 1)],
        ["a record with an unknown key", encode({ ...record(), extra: "value" })],
        ["a nested value", encode({ ...record(), extra: [[[1]]] })],
        ["excess JSON padding", new TextEncoder().encode(JSON.stringify(record()) + " ".repeat(256))],
        ["an oversized signature", encode(record({ signature: "a".repeat(10 * 1024 + 1) }))],
    ])("rejects %s", async (_name, data) => {
        expect((await validatePrecommitMessage(data, "peer")).result).toBe("reject")
    })

    it("ignores a repeat of an accepted stored precommit without reading the block or checking the signature", async () => {
        store(100, COMMITTEE)
        expect(await check(record(), "peer-1")).toBe("accept")
        getBlockCertificate.mockClear()
        getBoundCommittee.mockClear()
        countedSignatures.mockClear()
        expect(await check(record(), "peer-2")).toBe("ignore")
        expect(getBlockCertificate).not.toHaveBeenCalled()
        expect(getBoundCommittee).not.toHaveBeenCalled()
        expect(countedSignatures).not.toHaveBeenCalled()
    })

    it("enforces the active signing algorithm's signature format before reading the block", async () => {
        state.signingAlgorithm = "ed25519"
        store(100, ["0xb", "0xc", ME])
        expect(await check(record({ signature: "not-hex" }), "peer-1")).toBe("reject")
        expect(await check(record({ signature: "ab".repeat(63) }), "peer-2")).toBe("reject")
        expect(getBlockCertificate).not.toHaveBeenCalled()
        expect(countedSignatures).not.toHaveBeenCalled()
    })

    it("ignores concurrent copies of the same precommit while one is in flight", async () => {
        store(100, ["0xb", "0xc", ME])
        let release!: () => void
        const gate = new Promise<void>(resolve => {
            release = resolve
        })
        countedSignatures.mockImplementationOnce(async (message, signatures) => {
            await gate
            const counted = new Map<string, string>()
            for (const [signer, sig] of Object.entries(signatures)) {
                if (sig === sign(message, signer)) counted.set(signer, sig)
            }
            return counted
        })
        const first = check(record(), "peer-1")
        const second = check(record(), "peer-2")
        release()
        expect(await Promise.all([first, second])).toEqual(["accept", "ignore"])
        expect(countedSignatures).toHaveBeenCalledTimes(1)
    })

    it("keeps a known validator's origin on its own lane when unknown origins spend their budget", async () => {
        store(100, ["0xc", ME])
        rememberKnownOrigin("0xa", "peer-a")
        const perOrigin = Math.min(PRECOMMITS_ORIGIN_BURST, 50)
        const origins = Math.ceil(PRECOMMITS_UNVERIFIED_BURST / perOrigin)
        for (let o = 0; o < origins; o++) {
            for (let i = 0; i < perOrigin; i++) {
                await check(
                    record({ signer: "0xb", hash: `${o}-${i}`.padStart(64, "c") }),
                    `stranger-${o}`,
                )
            }
        }
        expect(await check(record({ signer: "0xb" }), "stranger-extra")).toBe("ignore")
        expect(await check(record({ signer: "0xa" }), "stranger-claiming-a")).toBe("ignore")
        expect(await check(record({ signer: "0xa" }), "peer-a")).toBe("accept")
    })

    it("reuses the cached block certificate and committee across precommits for the same height", async () => {
        store(100, [ME])
        expect(await check(record({ signer: "0xa" }), "peer-1")).toBe("accept")
        expect(await check(record({ signer: "0xb" }), "peer-2")).toBe("accept")
        expect(await check(record({ signer: "0xc" }), "peer-3")).toBe("accept")
        expect(getBlockCertificate).toHaveBeenCalledTimes(1)
        expect(getBoundCommittee).toHaveBeenCalledTimes(1)
    })

    it("ignores a repeat after a held precommit is stored onto its block", async () => {
        const early = record({ height: 101 })
        expect(await check(early, "peer-1")).toBe("accept")
        state.lastBlockNumber = 101
        await onBlockStored(store(101, ["0xb", "0xc", ME]))
        getBlockCertificate.mockClear()
        getBoundCommittee.mockClear()
        countedSignatures.mockClear()
        expect(await check(early, "peer-2")).toBe("ignore")
        expect(getBlockCertificate).not.toHaveBeenCalled()
        expect(getBoundCommittee).not.toHaveBeenCalled()
        expect(countedSignatures).not.toHaveBeenCalled()
    })

    it("charges the origin budget before reading the stored block", async () => {
        store(100, ["0xb", "0xc", ME])
        for (let i = 0; i < PRECOMMITS_ORIGIN_BURST; i++) await check(record({ hash: `${i}`.padStart(64, "c") }), "flooder")
        getBlockCertificate.mockClear()
        expect(await check(record({ hash: "dd".repeat(32) }), "flooder")).toBe("ignore")
        expect(getBlockCertificate).not.toHaveBeenCalled()
    })

    it("stops checking signatures for an origin that is over its budget", async () => {
        store(100, ["0xb", "0xc", ME])
        for (let i = 0; i < PRECOMMITS_ORIGIN_BURST; i++) {
            expect(await check(record({ signature: `forged-${i}` }), "forger")).toBe("reject")
        }
        expect(await check(record({ signature: "forged-again" }), "forger")).toBe("ignore")
        expect(countedSignatures).toHaveBeenCalledTimes(PRECOMMITS_ORIGIN_BURST)
        expect(await check(record(), "honest")).toBe("accept")
    })
})

describe("precommits that arrive before their block", () => {
    it("are held, relayed once, and added when the block is stored", async () => {
        const early = record({ height: 101 })
        expect(await check(early)).toBe("accept")
        expect(await check(early)).toBe("ignore")
        expect(addBlockSignature).not.toHaveBeenCalled()

        state.lastBlockNumber = 101
        await onBlockStored(store(101, ["0xb", "0xc", ME]))
        expect(blocks.get(101).validation_data.signatures["0xa"]).toBe(early.signature)
    })

    it("are dropped when another block lands at that height", async () => {
        expect(await check(record({ height: 101 }))).toBe("accept")
        state.lastBlockNumber = 101
        await onBlockStored(store(101, ["0xb", "0xc", ME], "cd".repeat(32)))
        expect(addBlockSignature).not.toHaveBeenCalled()
        expect(blocks.get(101).validation_data.signatures["0xa"]).toBeUndefined()
    })

    it("from an earlier round do not displace the committed round's", async () => {
        expect(await check(record({ height: 101, round: ROUND - 1 }))).toBe("accept")
        const winning = record({ height: 101 })
        expect(await check(winning)).toBe("accept")

        state.lastBlockNumber = 101
        await onBlockStored(store(101, ["0xb", "0xc", ME]))
        expect(blocks.get(101).validation_data.signatures["0xa"]).toBe(winning.signature)
    })

    it("from one signer cannot take the room of the other members", async () => {
        const results = []
        for (let i = 1; i <= 6; i++) results.push(await check(record({ height: 101, round: ROUND - i })))
        expect(results).toEqual(["accept", "accept", "accept", "accept", "ignore", "ignore"])
        expect(await check(record({ height: 101, signer: "0xb" }))).toBe("accept")
    })

    it("are checked against the committee before they are held", async () => {
        expect(await check(record({ height: 101, signer: "0xstranger" }))).toBe("reject")
        expect(await check(record({ height: 101, signature: "forged" }))).toBe("reject")
    })
})

describe("our own precommit once a block is stored", () => {
    it("is published when the block already carries it", async () => {
        const block = store(101, COMMITTEE)
        bookPrecommits[ME] = block.validation_data.signatures[ME]
        await onBlockStored(block)
        expect(addBlockSignature).not.toHaveBeenCalled()
        expect(publishPrecommit).toHaveBeenCalledWith({
            height: 101, round: ROUND, hash: HASH, signer: ME, signature: bookPrecommits[ME],
        })
    })

    it("is added to our copy and published when the block arrived without it", async () => {
        const block = store(101, ["0xa", "0xb", "0xc"])
        bookPrecommits[ME] = sign(messages.precommitMessage(101, ROUND, HASH), ME)
        await onBlockStored(block)
        expect(blocks.get(101).validation_data.signatures[ME]).toBe(bookPrecommits[ME])
        expect(publishPrecommit).toHaveBeenCalledTimes(1)
    })

    it("is published from the value read before the save when the vote book has moved on", async () => {
        const block = store(101, ["0xa", "0xb", "0xc"])
        const own = sign(messages.precommitMessage(101, ROUND, HASH), ME)
        await onBlockStored(block, own)
        expect(blocks.get(101).validation_data.signatures[ME]).toBe(own)
        expect(publishPrecommit).toHaveBeenCalledTimes(1)
    })

    it("is not published for a block we did not precommit", async () => {
        await onBlockStored(store(101, ["0xa", "0xb", "0xc"]))
        expect(addBlockSignature).not.toHaveBeenCalled()
        expect(publishPrecommit).not.toHaveBeenCalled()
    })
})
