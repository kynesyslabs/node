import { afterEach, describe, expect, it, mock, spyOn } from "bun:test"

// A committee member can pair a genuine proof of lock with rebuild inputs
// the proof does not cover. Inputs we refuse to sign must only rule out
// that variant, so the honest inputs reported for the same block are still
// tried.

const HEIGHT = 10
const LOCKED_HASH = "locked-hash"
const NOW = 1_800_000_000
const tried: number[] = []
let forgeError: (() => Error) | null = null
const gathered: { variants: { timestamp: number; peerlist: string[] }[] } = {
    variants: [],
}
const reporter = { identity: "a" }
/** The sources each rebuild was asked to fetch missing txs from. */
const askedSources: string[][] = []

const realCandidate = await import("src/libs/consensus/v2/commitLock/candidate")
mock.module("src/libs/consensus/v2/commitLock/candidate", () => ({
    ...realCandidate,
    gatherRetryCandidates: async () => ({
        locked: null,
        committed: [],
        options: [
            {
                origin: "pol",
                hash: LOCKED_HASH,
                round: 1,
                variants: gathered.variants,
                sources: [reporter],
            },
        ],
    }),
    rebuildTransactions: async (_h: number, _i: unknown, sources: { identity: string }[]) => {
        askedSources.push(sources.map(p => p.identity))
        return { txs: [], failedTxs: [], nonce: {}, held: [] }
    },
}))
const realPrecommit = await import("src/libs/consensus/v2/commitLock/precommit")
mock.module("src/libs/consensus/v2/commitLock/precommit", () => ({
    ...realPrecommit,
    committeePeers: (committee: string[]) => committee.map(identity => ({ identity })),
}))

const { CosignTimestampError, checkCosignTimestamp } = await import(
    "src/libs/consensus/v2/routines/cosignTimestamp"
)
const realCreateBlock = await import("src/libs/consensus/v2/routines/createBlock")
mock.module("src/libs/consensus/v2/routines/createBlock", () => ({
    ...realCreateBlock,
    createBlock: async (
        _txs: unknown,
        _seed: string,
        _previous: string,
        number: number,
        _peerlist: string[],
        timestamp: number,
    ) => {
        tried.push(timestamp)
        if (forgeError) throw forgeError()
        // The real order: the timestamp policy runs before the rebuilt
        // hash is compared, so a refused stamp never reaches that check.
        const verdict = checkCosignTimestamp(timestamp, NOW)
        if (!verdict.valid) throw new CosignTimestampError(verdict.reason!)
        return { number, hash: LOCKED_HASH, content: { timestamp } }
    },
}))

mock.module("src/libs/consensus/v2/routines/getCommonValidatorSeed", () => ({
    __esModule: true,
    default: async () => ({
        commonValidatorSeed: "seed",
        lastBlockNumber: HEIGHT - 1,
    }),
}))

const { default: Chain } = await import("src/libs/blockchain/chain")
const { default: SecretaryManager } = await import(
    "src/libs/consensus/v2/types/secretaryManager"
)
const { getSharedState } = await import("src/utilities/sharedState")
const { forgeLockedCandidate } = await import("src/libs/consensus/v2/PoRBFT")
const { FinalityCommitmentError: commitmentError } = await import(
    "src/libs/blockchain/finality/commitments"
)
const { AbortConsensusError: abortError } = await import(
    "src/libs/consensus/v2/types/secretaryManager"
)

spyOn(Chain, "getLastBlockHash").mockResolvedValue("hash-9")
spyOn(SecretaryManager, "getInstance").mockReturnValue({
    shard: { blockRef: HEIGHT },
    ourValidatorPhase: { currentPhase: 0 },
} as unknown as InstanceType<typeof SecretaryManager>)
getSharedState.lastBlockNumber = HEIGHT - 1

afterEach(() => {
    forgeError = null
    tried.length = 0
    askedSources.length = 0
    gathered.variants = []
})

describe("fetching the txs of the block to rebuild", () => {
    it("asks the members that reported it first, then the rest of the committee", async () => {
        gathered.variants = [{ timestamp: NOW - 2, peerlist: ["a"] }]
        await forgeLockedCandidate(HEIGHT, true, 2, ["a", "b", "c"])
        expect(askedSources).toEqual([["a", "b", "c"]])
    })
})

describe("rebuilding a proof-of-lock block from reported inputs", () => {
    it("skips inputs with a timestamp we will not sign and rebuilds from the honest ones", async () => {
        gathered.variants = [
            { timestamp: NOW + 3600, peerlist: ["a"] },
            { timestamp: NOW - 2, peerlist: ["a"] },
        ]
        const candidate = await forgeLockedCandidate(HEIGHT, true, 2, ["a"])
        expect(tried).toEqual([NOW + 3600, NOW - 2])
        expect(candidate?.block.hash).toBe(LOCKED_HASH)
    })

    it("falls back to a fresh block when every reported timestamp is refused", async () => {
        gathered.variants = [{ timestamp: NOW + 3600, peerlist: ["a"] }]
        const candidate = await forgeLockedCandidate(HEIGHT, true, 2, ["a"])
        expect(tried).toEqual([NOW + 3600])
        expect(candidate).toBeNull()
    })
})

describe("a rebuild this node cannot commit to", () => {
    it("ends the round instead of reaching the process exit", async () => {
        gathered.variants = [{ timestamp: NOW - 2, peerlist: ["a"] }]
        forgeError = () => new commitmentError("no stored result for tx t of block 9")

        const error = await forgeLockedCandidate(HEIGHT, true, 2, ["a"]).catch(e => e)

        expect(error).toBeInstanceOf(abortError)
        expect(error.message).toContain("no stored result")
    })
})
