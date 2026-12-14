/**
 * A block's hash commits to transaction hashes only. These checks are what
 * binds the bodies, statuses and native-table state a peer serves to it.
 */

import { afterEach, beforeEach, describe, expect, it, jest, mock } from "bun:test"
import { createHash, sign as edSign } from "node:crypto"
import { EXPIRED_TX_DEEP_WINDOW_MULTIPLIER } from "../referenceBlockWindow"
import {
    makeSignedTx,
    newAccount,
    type TestAccount,
} from "../testSupport/signedTx"

const getExistingTransactionHashes = jest.fn(
    async (_hashes: string[]) => new Set<string>(),
)
const getAccountNonces = jest.fn(
    async (_accounts: string[]) => ({}) as Record<string, number>,
)
const hashGCRTables = jest.fn(async (_height: number) => ({}) as any)
const getTransactionsFromHashes = jest.fn(async (_hashes: string[]) => [] as any[])

mock.module("../chain", () => ({
    __esModule: true,
    default: { getExistingTransactionHashes, getTransactionsFromHashes },
}))
mock.module("../gcr/gcr", () => ({
    __esModule: true,
    default: { getAccountNonces },
}))
mock.module("../gcr/gcr_routines/hashGCR", () => ({
    __esModule: true,
    default: hashGCRTables,
}))
const countStorageRootSyncMismatch = jest.fn()
mock.module("@/features/metrics/consensusMetrics", () => ({
    __esModule: true,
    countStorageRootSyncMismatch,
}))
mock.module("src/utilities/logger", () => ({
    __esModule: true,
    default: {
        debug: jest.fn(),
        info: jest.fn(),
        warn: jest.fn(),
        warning: jest.fn(),
        error: jest.fn(),
        only: jest.fn(),
    },
}))

// The pool is the node's worker pool; here it runs the same validation the
// workers run, inline and with no identity hints.
const { validateTx } = await import("../validation/txValidator")
const { unifiedCrypto: ucrypto, hexToUint8Array } = await import(
    "../../../../node_modules/@kynesyslabs/demosdk/build/encryption/unifiedCrypto.js"
)
mock.module("../validation/txValidatorPool", () => ({
    __esModule: true,
    default: {
        getInstance: () => ({
            verify: async (signed: any) => ucrypto.verify(signed),
            validate: async (txs: any[], isPostFork: boolean, domain: any) =>
                Promise.all(txs.map(tx => validateTx(tx, null, isPostFork, domain))),
        }),
    },
}))

// eslint-disable-next-line @typescript-eslint/naming-convention
const { default: Transaction } = await import("../transaction")
const { verifySystemRelayTx } = await import("../validation/systemRelayTx")
const { BATCH_SIGNATURE_DOMAIN } = await import("../../l2ps/constants")
const { getSharedState } = await import("@/utilities/sharedState")
const {
    // eslint-disable-next-line @typescript-eslint/naming-convention
    SyncBlockRejectedError,
    checkResultsAgainstNextBlock,
    localStatuses,
    pinResultCodes,
    pinFailureCodes,
    planBlockOutcome,
    statusDisagreements,
    verifyBlockTransactions,
    verifyNativeTablesHashes,
} = await import("./syncVerification")

const HEIGHT = 12

const alice = newAccount()
const bob = newAccount()
const mallory = newAccount()

interface TxOptions {
    nonce?: number
    status?: string
    attrs?: Record<string, unknown>
    signer?: TestAccount
}

// A reference block named in attrs is also the one the sender signed.
const makeTx = (sender = alice, options: TxOptions = {}) => {
    const reference = options.attrs?.reference_block
    return makeSignedTx(sender, bob, {
        ...options,
        height: HEIGHT,
        ...(typeof reference === "number" ? { referenceBlock: reference } : {}),
    })
}

function makeBlock(
    txs: any[],
    nativeTablesHashes: any = { native_subnets_txs: "a" },
    number = HEIGHT,
) {
    return {
        number,
        hash: "block-hash",
        content: {
            ordered_transactions: txs.map(tx => tx.hash),
            native_tables_hashes: nativeTablesHashes,
        },
    } as any
}

const forkConfigAtStart = structuredClone(getSharedState.forkConfig)
const chainIdAtStart = getSharedState.chainId

afterEach(() => {
    getSharedState.forkConfig = structuredClone(forkConfigAtStart)
    getSharedState.chainId = chainIdAtStart
})

beforeEach(() => {
    getExistingTransactionHashes.mockReset()
    getExistingTransactionHashes.mockResolvedValue(new Set())
    getAccountNonces.mockReset()
    getAccountNonces.mockImplementation(async (accounts: string[]) =>
        Object.fromEntries(accounts.map(a => [a, 0])),
    )
    hashGCRTables.mockReset()
    hashGCRTables.mockResolvedValue({ native_subnets_txs: "a" })
    getTransactionsFromHashes.mockReset()
    getTransactionsFromHashes.mockResolvedValue([])
})

describe("verifyBlockTransactions", () => {
    it("accepts bodies that hash to the committed hashes and carry valid signatures", async () => {
        const txs = [makeTx(alice, { nonce: 1 }), makeTx(bob, { nonce: 1 })]
        await verifyBlockTransactions(makeBlock(txs), txs)
    })

    it("rejects a body altered after the block committed to its hash", async () => {
        const tx = makeTx()
        const block = makeBlock([tx])
        tx.content.amount = "999999"
        tx.content.data[1].args[1] = "999999"

        const rejection = await verifyBlockTransactions(block, [tx]).catch(e => e)

        expect(rejection).toBeInstanceOf(SyncBlockRejectedError)
        expect(rejection.message).toContain(tx.hash)
        expect(rejection.message).toContain("not coherent")
    })

    it("rejects a transaction signed by someone other than its sender", async () => {
        const tx = makeTx(alice, { signer: mallory })
        const rejection = await verifyBlockTransactions(makeBlock([tx]), [tx]).catch(e => e)

        expect(rejection).toBeInstanceOf(SyncBlockRejectedError)
        expect(rejection.message).toContain(tx.hash)
        expect(rejection.message).toMatch(/signature/i)
    })

    it("rejects a served set that omits, adds or repeats a committed transaction", async () => {
        const [a, b] = [makeTx(alice, { nonce: 1 }), makeTx(alice, { nonce: 2 })]
        const extra = makeTx(bob, { nonce: 1 })
        const block = makeBlock([a, b])

        for (const served of [[a], [a, b, extra], [a, a]]) {
            const rejection = await verifyBlockTransactions(block, served).catch(e => e)
            expect(rejection).toBeInstanceOf(SyncBlockRejectedError)
        }
    })

    it("accepts an empty block without calling the validator", async () => {
        await verifyBlockTransactions(makeBlock([]), [])
    })
})

describe("verifyNativeTablesHashes", () => {
    it("accepts hashes equal to the local ones, computed for the block's height", async () => {
        await verifyNativeTablesHashes(makeBlock([]))
        expect(hashGCRTables).toHaveBeenCalledWith(HEIGHT)
    })

    it("rejects a table hash that differs", async () => {
        const rejection = await verifyNativeTablesHashes(
            makeBlock([], { native_subnets_txs: "tampered" }),
        ).catch(e => e)

        expect(rejection).toBeInstanceOf(SyncBlockRejectedError)
        expect(rejection.message).toContain("native_subnets_txs")
    })

    it("rejects a block missing a table the local state hashes, and the reverse", async () => {
        hashGCRTables.mockResolvedValue({ native_subnets_txs: "a", native_atomic_work: "w" })
        await expect(verifyNativeTablesHashes(makeBlock([]))).rejects.toBeInstanceOf(
            SyncBlockRejectedError,
        )

        hashGCRTables.mockResolvedValue({})
        await expect(verifyNativeTablesHashes(makeBlock([]))).rejects.toBeInstanceOf(
            SyncBlockRejectedError,
        )
    })

    it("leaves the TLSNotary entry out, whose hash carries a node-local timestamp, and compares the rest strictly", async () => {
        hashGCRTables.mockResolvedValue({
            native_subnets_txs: "a",
            native_tlsnotary: "local-clock",
        })

        await verifyNativeTablesHashes(
            makeBlock([], { native_subnets_txs: "a", native_tlsnotary: "forger-clock" }),
        )
        await verifyNativeTablesHashes(makeBlock([], { native_subnets_txs: "a" }))

        const rejection = await verifyNativeTablesHashes(
            makeBlock([], { native_subnets_txs: "b", native_tlsnotary: "local-clock" }),
        ).catch(e => e)
        expect(rejection).toBeInstanceOf(SyncBlockRejectedError)
        expect(rejection.message).toContain("native_subnets_txs")
        expect(rejection.message).not.toContain("native_tlsnotary")
    })

    it("compares the TLSNotary entry from tlsnVerified on, whose table hash carries no clock", async () => {
        getSharedState.forkConfig.tlsnVerified.activationHeight = HEIGHT
        hashGCRTables.mockResolvedValue({ native_subnets_txs: "a", native_tlsnotary: "t" })

        await verifyNativeTablesHashes(makeBlock([], { native_subnets_txs: "a", native_tlsnotary: "t" }))

        const differs = await verifyNativeTablesHashes(
            makeBlock([], { native_subnets_txs: "a", native_tlsnotary: "u" }),
        ).catch(e => e)
        expect(differs).toBeInstanceOf(SyncBlockRejectedError)
        expect(differs.message).toContain("native_tlsnotary")

        await expect(
            verifyNativeTablesHashes(makeBlock([], { native_subnets_txs: "a" })),
        ).rejects.toBeInstanceOf(SyncBlockRejectedError)
    })

    it("compares the TLSNotary proof hash from its own activation height", async () => {
        getSharedState.forkConfig.tlsnProofHash.activationHeight = HEIGHT
        hashGCRTables.mockResolvedValue({ native_subnets_txs: "a", native_tlsnotary: "t" })
        await expect(
            verifyNativeTablesHashes(makeBlock([], { native_subnets_txs: "a", native_tlsnotary: "u" })),
        ).rejects.toBeInstanceOf(SyncBlockRejectedError)
    })

    it("still leaves the TLSNotary entry out of a block before tlsnVerified activates", async () => {
        getSharedState.forkConfig.tlsnVerified.activationHeight = HEIGHT + 1
        hashGCRTables.mockResolvedValue({ native_subnets_txs: "a", native_tlsnotary: "t" })

        await verifyNativeTablesHashes(makeBlock([], { native_subnets_txs: "a", native_tlsnotary: "u" }))
    })

    it("rejects a block that carries no table hashes", async () => {
        await expect(verifyNativeTablesHashes(makeBlock([], null))).rejects.toBeInstanceOf(
            SyncBlockRejectedError,
        )
    })

    describe("storage state root", () => {
        beforeEach(() => {
            countStorageRootSyncMismatch.mockReset()
            hashGCRTables.mockResolvedValue({
                native_subnets_txs: "a",
                native_storage_programs: "local-root",
            })
        })

        it("refuses a block whose storage root differs, counting the difference", async () => {
            const rejection = await verifyNativeTablesHashes(
                makeBlock([], { native_subnets_txs: "a", native_storage_programs: "peer-root" }),
            ).catch(e => e)
            expect(rejection).toBeInstanceOf(SyncBlockRejectedError)
            expect(rejection.message).toContain("native_storage_programs")
            expect(countStorageRootSyncMismatch).toHaveBeenCalledTimes(1)
        })

        it("counts nothing when the roots agree", async () => {
            await verifyNativeTablesHashes(
                makeBlock([], { native_subnets_txs: "a", native_storage_programs: "local-root" }),
            )
            expect(countStorageRootSyncMismatch).not.toHaveBeenCalled()
        })

        it("names every table that differs", async () => {
            const rejection = await verifyNativeTablesHashes(
                makeBlock([], { native_subnets_txs: "b", native_storage_programs: "peer-root" }),
            ).catch(e => e)
            expect(rejection).toBeInstanceOf(SyncBlockRejectedError)
            expect(rejection.message).toContain("native_subnets_txs")
            expect(rejection.message).toContain("native_storage_programs")
        })

        it("rejects a storage root present on one side only: the fork schedules disagree", async () => {
            const missing = await verifyNativeTablesHashes(
                makeBlock([], { native_subnets_txs: "a" }),
            ).catch(e => e)
            expect(missing).toBeInstanceOf(SyncBlockRejectedError)
            expect(missing.message).toContain("native_storage_programs")

            hashGCRTables.mockResolvedValue({ native_subnets_txs: "a" })
            const extra = await verifyNativeTablesHashes(
                makeBlock([], { native_subnets_txs: "a", native_storage_programs: "peer-root" }),
            ).catch(e => e)
            expect(extra).toBeInstanceOf(SyncBlockRejectedError)
            expect(countStorageRootSyncMismatch).not.toHaveBeenCalled()
        })
    })
})

describe("planBlockOutcome", () => {
    it("applies every transaction that nothing excludes before apply, whatever status it was served with", async () => {
        const confirmed = makeTx(alice, { nonce: 1 })
        const failed = makeTx(bob, { nonce: 1, status: "failed" })

        const plan = await planBlockOutcome(makeBlock([confirmed, failed]), [confirmed, failed])

        expect(plan.toApply.map(tx => tx.hash).sort()).toEqual(
            [confirmed.hash, failed.hash].sort(),
        )
        expect(plan.failedBeforeApply.size).toBe(0)
    })

    it("rejects a status other than confirmed or failed", async () => {
        const tx = makeTx(alice, { status: "pending" })
        await expect(planBlockOutcome(makeBlock([tx]), [tx])).rejects.toBeInstanceOf(
            SyncBlockRejectedError,
        )
    })

    it("treats a stale nonce as failed before apply and refuses to see it confirmed", async () => {
        getAccountNonces.mockResolvedValue({ [alice.address]: 5 })
        const stale = makeTx(alice, { nonce: 3, status: "failed" })

        const plan = await planBlockOutcome(makeBlock([stale]), [stale])
        expect(plan.failedBeforeApply.get(stale.hash)).toBe("TX_NONCE_INVALID_LOW")
        expect(plan.toApply).toHaveLength(0)

        const claimedConfirmed = makeTx(alice, { nonce: 3, status: "confirmed" })
        await expect(
            planBlockOutcome(makeBlock([claimedConfirmed]), [claimedConfirmed]),
        ).rejects.toBeInstanceOf(SyncBlockRejectedError)
    })

    it("rejects a nonce ahead of the account, which a block cannot carry", async () => {
        const ahead = makeTx(alice, { nonce: 4 })
        await expect(planBlockOutcome(makeBlock([ahead]), [ahead])).rejects.toBeInstanceOf(
            SyncBlockRejectedError,
        )
    })

    it("counts consecutive nonces of one sender against the account nonce in order", async () => {
        const first = makeTx(alice, { nonce: 1 })
        const second = makeTx(alice, { nonce: 2 })
        const plan = await planBlockOutcome(makeBlock([first, second]), [second, first])

        expect(plan.toApply.map(tx => tx.content.nonce)).toEqual([1, 2])
    })

    it("treats an expired reference block as failed before apply", async () => {
        const expired = makeTx(alice, {
            status: "failed",
            attrs: { reference_block: HEIGHT - 4, code: "TX_EXPIRED_REFERENCE_BLOCK_OUT_OF_RANGE" },
        })
        const plan = await planBlockOutcome(makeBlock([expired]), [expired])
        expect(plan.failedBeforeApply.get(expired.hash)).toBe(
            "TX_EXPIRED_REFERENCE_BLOCK_OUT_OF_RANGE",
        )

        const claimedConfirmed = makeTx(alice, {
            attrs: { reference_block: HEIGHT - 4 },
        })
        await expect(
            planBlockOutcome(makeBlock([claimedConfirmed]), [claimedConfirmed]),
        ).rejects.toBeInstanceOf(SyncBlockRejectedError)
    })

    it("judges the signed reference block, not the attrs a peer serves", async () => {
        const expired = makeTx(alice, {
            status: "failed",
            attrs: { reference_block: HEIGHT - 4 },
        })
        // The peer claims an in-window reference block for the same body.
        expired.attrs = { reference_block: HEIGHT - 1 }
        const plan = await planBlockOutcome(makeBlock([expired]), [expired])
        expect(plan.failedBeforeApply.get(expired.hash)).toBe(
            "TX_EXPIRED_REFERENCE_BLOCK_OUT_OF_RANGE",
        )
    })

    it("rejects a block listing a transaction with no signed reference block", async () => {
        const unsigned = makeSignedTx(alice, bob, { height: HEIGHT, referenceBlock: null })
        await expect(
            planBlockOutcome(makeBlock([unsigned]), [unsigned]),
        ).rejects.toBeInstanceOf(SyncBlockRejectedError)
    })

    it("rejects a transaction older than any window the forger admits", async () => {
        const ancient = makeTx(alice, {
            status: "failed",
            attrs: { reference_block: 0 },
        })
        await expect(planBlockOutcome(makeBlock([ancient]), [ancient])).rejects.toBeInstanceOf(
            SyncBlockRejectedError,
        )
    })

    it("rejects a replay of a transaction already on chain served as confirmed", async () => {
        const replay = makeTx(alice)
        getExistingTransactionHashes.mockResolvedValue(new Set([replay.hash]))

        await expect(planBlockOutcome(makeBlock([replay]), [replay])).rejects.toBeInstanceOf(
            SyncBlockRejectedError,
        )
    })
})

describe("reference block room of the block's own tip", () => {
    const head = HEIGHT - 1
    const roomFrom = (height: number | null) => {
        getSharedState.forkConfig.referenceBlockRoom10 = { activationHeight: height }
    }
    const behind = (blocks: number, options: TxOptions = {}) =>
        makeTx(alice, { ...options, attrs: { ...options.attrs, reference_block: head - blocks } })

    it("applies a transaction 5 blocks behind once referenceBlockRoom10 is active at the tip", async () => {
        roomFrom(head)
        const tx = behind(5)
        const plan = await planBlockOutcome(makeBlock([tx]), [tx])
        expect(plan.toApply.map(t => t.hash)).toEqual([tx.hash])
        expect(plan.failedBeforeApply.size).toBe(0)
    })

    it("fails the same transaction before apply when the block's tip is below the activation height", async () => {
        roomFrom(head + 1)
        const failed = behind(5, { status: "failed" })
        const plan = await planBlockOutcome(makeBlock([failed]), [failed])
        expect(plan.failedBeforeApply.get(failed.hash)).toBe(
            "TX_EXPIRED_REFERENCE_BLOCK_OUT_OF_RANGE",
        )

        const claimedConfirmed = behind(5)
        await expect(
            planBlockOutcome(makeBlock([claimedConfirmed]), [claimedConfirmed]),
        ).rejects.toBeInstanceOf(SyncBlockRejectedError)
    })

    it("verifies an old block with the room it was forged under, whatever the local tip", async () => {
        const lastBlockNumber = getSharedState.lastBlockNumber
        try {
            getSharedState.lastBlockNumber = HEIGHT + 100
            roomFrom(HEIGHT + 50)
            const claimedConfirmed = behind(5)
            await expect(
                planBlockOutcome(makeBlock([claimedConfirmed]), [claimedConfirmed]),
            ).rejects.toBeInstanceOf(SyncBlockRejectedError)
        } finally {
            getSharedState.lastBlockNumber = lastBlockNumber
        }
    })

    it("rejects a block holding a transaction past the 50-block deep window", async () => {
        roomFrom(0)
        const deep = behind(11, { status: "failed" })
        const plan = await planBlockOutcome(makeBlock([deep]), [deep])
        expect(plan.failedBeforeApply.get(deep.hash)).toBe("TX_EXPIRED_REFERENCE_BLOCK_OUT_OF_RANGE")

        const ancient = makeTx(alice, { status: "failed", attrs: { reference_block: head - 51 } })
        await expect(planBlockOutcome(makeBlock([ancient]), [ancient])).rejects.toBeInstanceOf(
            SyncBlockRejectedError,
        )
    })
})

describe("a block under executedTxsOnly lists only what it applies", () => {
    const executedOnlyFrom = (height: number | null) => {
        getSharedState.forkConfig.executedTxsOnly = { activationHeight: height }
    }
    const expiredFailed = () =>
        makeTx(alice, {
            status: "failed",
            attrs: { reference_block: HEIGHT - 4, code: "TX_EXPIRED_REFERENCE_BLOCK_OUT_OF_RANGE" },
        })

    it("refuses a block that lists a transaction past its reference window as failed", async () => {
        executedOnlyFrom(HEIGHT)
        const expired = expiredFailed()
        await expect(planBlockOutcome(makeBlock([expired]), [expired])).rejects.toBeInstanceOf(
            SyncBlockRejectedError,
        )
    })

    it("refuses a block that lists a transaction whose nonce is already used as failed", async () => {
        executedOnlyFrom(HEIGHT)
        getAccountNonces.mockResolvedValue({ [alice.address]: 5 })
        const stale = makeTx(alice, { nonce: 3, status: "failed" })
        await expect(planBlockOutcome(makeBlock([stale]), [stale])).rejects.toBeInstanceOf(
            SyncBlockRejectedError,
        )
    })

    it("verifies a block below the activation height by the rule it was forged under", async () => {
        executedOnlyFrom(HEIGHT + 1)
        const expired = expiredFailed()
        const plan = await planBlockOutcome(makeBlock([expired]), [expired])
        expect(plan.failedBeforeApply.get(expired.hash)).toBe(
            "TX_EXPIRED_REFERENCE_BLOCK_OUT_OF_RANGE",
        )
    })

    it("still plans every transaction the block applies", async () => {
        executedOnlyFrom(0)
        const confirmed = makeTx(alice, { nonce: 1 })
        const failedInApply = makeTx(bob, { nonce: 1, status: "failed" })
        const txs = [confirmed, failedInApply]
        const plan = await planBlockOutcome(makeBlock(txs), txs)
        expect(plan.toApply).toHaveLength(2)
        expect(plan.failedBeforeApply.size).toBe(0)
    })
})

describe("local statuses", () => {
    it("derives confirmed from apply success or a skipped type, failed from the rest", async () => {
        const ok = makeTx(alice, { nonce: 1 })
        const skipped = makeTx(bob, { nonce: 1 })
        const bad = makeTx(mallory, { nonce: 1 })
        const txs = [ok, skipped, bad]
        const plan = await planBlockOutcome(makeBlock(txs), txs)

        const local = localStatuses(plan, {
            successfulTxs: [ok.hash],
            skippedTxs: [skipped.hash],
            failedTxs: [bad.hash],
        })

        expect(local.get(ok.hash)).toBe("confirmed")
        expect(local.get(skipped.hash)).toBe("confirmed")
        expect(local.get(bad.hash)).toBe("failed")
    })

    it("reports a transaction whose served status differs, in both directions", async () => {
        const wrongConfirmed = makeTx(alice, { nonce: 1, status: "confirmed" })
        const wrongFailed = makeTx(bob, { nonce: 1, status: "failed" })
        const right = makeTx(mallory, { nonce: 1, status: "confirmed" })
        const txs = [wrongConfirmed, wrongFailed, right]
        const plan = await planBlockOutcome(makeBlock(txs), txs)

        const local = localStatuses(plan, {
            successfulTxs: [wrongFailed.hash, right.hash],
            skippedTxs: [],
            failedTxs: [wrongConfirmed.hash],
        })

        expect(statusDisagreements(txs, local).sort()).toEqual(
            [wrongConfirmed.hash, wrongFailed.hash].sort(),
        )
    })
})

describe("failure codes", () => {
    it("takes the code of a transaction that fails before apply from the local derivation", async () => {
        getAccountNonces.mockResolvedValue({ [alice.address]: 5, [bob.address]: 0 })
        const stale = makeTx(alice, {
            nonce: 1,
            status: "failed",
            attrs: { reference_block: HEIGHT - 1, code: "SOMETHING_ELSE", message: "served" },
        })
        const applied = makeTx(bob, {
            nonce: 1,
            status: "failed",
            attrs: { reference_block: HEIGHT - 1, code: "TX_EXECUTE_FAILED" },
        })
        const txs = [stale, applied]
        const plan = await planBlockOutcome(makeBlock(txs), txs)

        pinFailureCodes(txs, plan)

        expect(stale.attrs).toMatchObject({ code: "TX_NONCE_INVALID_LOW", message: "served" })
        expect(applied.attrs).toMatchObject({ code: "TX_EXECUTE_FAILED" })
    })

    it("replaces a served code that cannot be converted to text without throwing", async () => {
        getAccountNonces.mockResolvedValue({ [alice.address]: 5 })
        const stale = makeTx(alice, {
            nonce: 1,
            status: "failed",
            attrs: { reference_block: HEIGHT - 1, code: { toString: 0, valueOf: 0 } },
        })
        const plan = await planBlockOutcome(makeBlock([stale]), [stale])

        expect(() => pinFailureCodes([stale], plan)).not.toThrow()
        expect(stale.attrs).toMatchObject({ code: "TX_NONCE_INVALID_LOW" })
    })
})

describe("result codes under finalityProofs", () => {
    it("pins a failure from apply to TX_EXECUTE_FAILED once the fork is active", async () => {
        getSharedState.forkConfig.finalityProofs.activationHeight = HEIGHT
        const applied = makeTx(bob, {
            nonce: 1,
            status: "failed",
            attrs: { reference_block: HEIGHT - 1, code: "PEER_CHOSEN", message: "served" },
        })
        const plan = await planBlockOutcome(makeBlock([applied]), [applied])

        pinResultCodes([applied], plan, HEIGHT)

        expect(applied.attrs).toMatchObject({ code: "TX_EXECUTE_FAILED", message: "served" })
    })

    it("leaves served apply-failure codes alone before the fork", async () => {
        getSharedState.forkConfig.finalityProofs.activationHeight = HEIGHT + 1
        const applied = makeTx(bob, {
            nonce: 1,
            status: "failed",
            attrs: { reference_block: HEIGHT - 1, code: "PEER_CHOSEN" },
        })
        const plan = await planBlockOutcome(makeBlock([applied]), [applied])

        pinResultCodes([applied], plan, HEIGHT)

        expect(applied.attrs).toMatchObject({ code: "PEER_CHOSEN" })
    })

    it("keeps the locally derived code of a failure before apply", async () => {
        getSharedState.forkConfig.finalityProofs.activationHeight = HEIGHT
        getAccountNonces.mockResolvedValue({ [alice.address]: 5 })
        const stale = makeTx(alice, {
            nonce: 1,
            status: "failed",
            attrs: { reference_block: HEIGHT - 1, code: "SOMETHING_ELSE" },
        })
        const plan = await planBlockOutcome(makeBlock([stale]), [stale])

        pinFailureCodes([stale], plan)
        pinResultCodes([stale], plan, HEIGHT)

        expect(stale.attrs).toMatchObject({ code: "TX_NONCE_INVALID_LOW" })
    })
})

describe("a confirmed transaction relayed with a code", () => {
    it("is stored without it, so its root matches the honest one", async () => {
        getSharedState.forkConfig.finalityProofs.activationHeight = HEIGHT
        const honest = makeTx(bob, { nonce: 1, status: "confirmed" })
        const relayed = makeTx(bob, {
            nonce: 1,
            status: "confirmed",
            attrs: { reference_block: HEIGHT - 1, code: "X" },
        })
        const block = makeBlock([relayed])
        const plan = await planBlockOutcome(block, [relayed])

        pinResultCodes([relayed], plan, HEIGHT)

        expect(relayed.attrs).not.toHaveProperty("code")
        const { projectedResultsRoot } = await import("../finality/commitments")
        expect(await projectedResultsRoot(block, [relayed])).toBe(
            await projectedResultsRoot(block, [honest]),
        )
    })
})

describe("results checked against the next block", () => {
    const sha256 = (s: string) => createHash("sha256").update(s).digest("hex")

    async function rootOf(leaves: object[]): Promise<string> {
        const { root, toHex } = await import("src/libs/crypto/merkle/rfc6962")
        const { jcsCanonicalize } = await import("src/libs/crypto/jcs")
        return toHex(
            root(leaves.map(leaf => new TextEncoder().encode(jcsCanonicalize(leaf)))),
        )
    }

    function nextBlock(block: any, parentResultsRoot: string, extra: object = {}) {
        const content = {
            ordered_transactions: [],
            previousHash: block.hash,
            native_tables_hashes: { native_subnets_txs: "a" },
            number: block.number + 1,
            parent_results_root: parentResultsRoot,
            ...extra,
        }
        return {
            number: block.number + 1,
            hash: sha256(JSON.stringify(content)),
            content,
        } as any
    }

    beforeEach(() => {
        getSharedState.forkConfig.finalityProofs.activationHeight = HEIGHT + 1
    })

    it("accepts results that give the root the next block commits to", async () => {
        const ok = makeTx(alice, { status: "confirmed" })
        const failed = makeTx(bob, {
            status: "failed",
            attrs: { code: "TX_EXECUTE_FAILED" },
        })
        const block = makeBlock([ok, failed])
        const root = await rootOf([
            { code: null, hash: ok.hash, status: "confirmed" },
            { code: "TX_EXECUTE_FAILED", hash: failed.hash, status: "failed" },
        ])

        await expect(
            checkResultsAgainstNextBlock(block, [ok, failed], nextBlock(block, root)),
        ).resolves.toBeUndefined()
    })

    it("rejects results whose failure code differs from the committed one", async () => {
        const failed = makeTx(bob, { status: "failed", attrs: { code: "OTHER" } })
        const block = makeBlock([failed])
        const root = await rootOf([
            { code: "TX_EXECUTE_FAILED", hash: failed.hash, status: "failed" },
        ])

        const error = await checkResultsAgainstNextBlock(
            block,
            [failed],
            nextBlock(block, root),
        ).catch(e => e)

        expect(error).toBeInstanceOf(SyncBlockRejectedError)
        expect(error.message).toContain(`block ${HEIGHT + 1} commits ${root}`)
    })

    it("uses the stored row of a transaction already on chain", async () => {
        const dup = makeTx(alice, { status: "confirmed" })
        getTransactionsFromHashes.mockResolvedValue([
            { hash: dup.hash, status: "confirmed", attrs: {}, blockNumber: HEIGHT - 3 },
        ])
        const block = makeBlock([dup])
        const root = await rootOf([
            { code: "TX_EXISTS", hash: dup.hash, status: "failed" },
        ])

        await expect(
            checkResultsAgainstNextBlock(block, [dup], nextBlock(block, root)),
        ).resolves.toBeUndefined()
    })

    it("has nothing to judge without a next block, or before the fork", async () => {
        const ok = makeTx(alice, { status: "confirmed" })
        const block = makeBlock([ok])
        const wrong = "0".repeat(64)

        await expect(
            checkResultsAgainstNextBlock(block, [ok], undefined),
        ).resolves.toBeUndefined()
        getSharedState.forkConfig.finalityProofs.activationHeight = HEIGHT + 2
        await expect(
            checkResultsAgainstNextBlock(block, [ok], nextBlock(block, wrong)),
        ).resolves.toBeUndefined()
    })

    it("refuses a next block that is not the one built on this block, instead of skipping the check", async () => {
        const ok = makeTx(alice, { status: "confirmed" })
        const block = makeBlock([ok])
        const wrong = "0".repeat(64)

        // Not hashing to itself, on another parent, or at another height
        const impostors = [
            { ...nextBlock(block, wrong), hash: "forged" },
            nextBlock(block, wrong, { previousHash: "elsewhere" }),
            { ...nextBlock(block, wrong), number: HEIGHT + 2 },
        ]
        for (const next of impostors) {
            const error = await checkResultsAgainstNextBlock(block, [ok], next).catch(e => e)
            expect(error).toBeInstanceOf(SyncBlockRejectedError)
            expect(error.message).toContain(`child of block ${HEIGHT}`)
        }
    })
})

describe("fork activation blocks", () => {
    const ACTIVATION = HEIGHT
    const RETENTION_WINDOW = EXPIRED_TX_DEEP_WINDOW_MULTIPLIER * 1

    function activate(fork: "osDenomination" | "signatureDomain") {
        const config = getSharedState.forkConfig
        config.osDenomination.activationHeight = null
        config.signatureDomain.activationHeight = null
        config[fork].activationHeight = ACTIVATION
        getSharedState.chainId = 7
    }

    it("accepts a transaction hashed under the pre-denomination rules only while one admitted before the fork can still be in a block", async () => {
        activate("osDenomination")
        const legacy = makeSignedTx(alice, bob, {
            height: ACTIVATION,
            hashHeight: ACTIVATION - 1,
            legacyAmounts: true,
        })

        await verifyBlockTransactions(makeBlock([legacy], undefined, ACTIVATION), [legacy])

        // A kept-back transaction reaches a block until its reference block
        // leaves the deep window
        const lastInWindow = ACTIVATION + RETENTION_WINDOW - 1
        await verifyBlockTransactions(makeBlock([legacy], undefined, lastInWindow), [legacy])

        const later = await verifyBlockTransactions(
            makeBlock([legacy], undefined, lastInWindow + 1),
            [legacy],
        ).catch(e => e)
        expect(later).toBeInstanceOf(SyncBlockRejectedError)
        expect(later.message).toContain("not coherent")
    })

    it("accepts a bare-hash signature only while one admitted before the fork can still be in a block", async () => {
        activate("signatureDomain")
        const bare = makeSignedTx(alice, bob, {
            height: ACTIVATION,
            legacyAmounts: true,
        })
        const bound = makeSignedTx(alice, bob, {
            height: ACTIVATION,
            legacyAmounts: true,
            nonce: 2,
            signatureChainId: 7,
        })

        await verifyBlockTransactions(makeBlock([bare, bound], undefined, ACTIVATION), [
            bare,
            bound,
        ])

        const lastInWindow = ACTIVATION + RETENTION_WINDOW - 1
        await verifyBlockTransactions(makeBlock([bare], undefined, lastInWindow), [bare])

        const later = await verifyBlockTransactions(
            makeBlock([bare], undefined, lastInWindow + 1),
            [bare],
        ).catch(e => e)
        expect(later).toBeInstanceOf(SyncBlockRejectedError)
        expect(later.message).toMatch(/signature/i)
    })

    it("refuses a small-order key by the block's own ed25519SmallOrderRefusal, also under the rules before another fork", async () => {
        activate("signatureDomain")
        getSharedState.forkConfig.ed25519SmallOrderRefusal.activationHeight = ACTIVATION
        const smallOrder = { address: "0x01" + "00".repeat(31), privateKey: alice.privateKey }
        const tx = makeSignedTx(smallOrder, bob, { height: ACTIVATION, legacyAmounts: true })
        tx.signature.data = "01" + "00".repeat(63)

        const rejection = await verifyBlockTransactions(
            makeBlock([tx], undefined, ACTIVATION),
            [tx],
        ).catch(e => e)
        expect(rejection).toBeInstanceOf(SyncBlockRejectedError)
        expect(rejection.message).toContain("signature verification failed")
    })

    it("refuses a served body whose amount is the DEM number its OS string hashes like, from canonicalTxAmounts' height", async () => {
        activate("osDenomination")
        getSharedState.forkConfig.canonicalTxAmounts.activationHeight = ACTIVATION
        try {
            const honest = makeSignedTx(alice, bob, {
                height: ACTIVATION,
                reshape: content => (content.amount = "1000000000000"),
            })
            const reencoded = structuredClone(honest)
            reencoded.content.amount = 1000

            await verifyBlockTransactions(makeBlock([honest], undefined, ACTIVATION), [honest])
            const rejection = await verifyBlockTransactions(
                makeBlock([reencoded], undefined, ACTIVATION),
                [reencoded],
            ).catch(e => e)
            expect(rejection).toBeInstanceOf(SyncBlockRejectedError)
            expect(rejection.message).toContain("amount is not a canonical OS decimal string")

            // Below the fork's height the served body is judged as before
            getSharedState.forkConfig.canonicalTxAmounts.activationHeight = ACTIVATION + 1
            await verifyBlockTransactions(makeBlock([reencoded], undefined, ACTIVATION), [reencoded])
        } finally {
            getSharedState.forkConfig.canonicalTxAmounts.activationHeight = null
        }
    })

    it("judges each fork against the height before its own activation", async () => {
        const config = getSharedState.forkConfig
        config.osDenomination.activationHeight = ACTIVATION
        config.signatureDomain.activationHeight = ACTIVATION + 2
        getSharedState.chainId = 7
        // Hashed under the old amounts, signed before either fork's domain
        const bare = makeSignedTx(alice, bob, {
            height: ACTIVATION,
            hashHeight: ACTIVATION - 1,
            legacyAmounts: true,
        })

        await verifyBlockTransactions(
            makeBlock([bare], undefined, ACTIVATION + 3),
            [bare],
        )
    })

    it("still rejects a tampered body in the activation block", async () => {
        activate("osDenomination")
        const legacy = makeSignedTx(alice, bob, {
            height: ACTIVATION,
            hashHeight: ACTIVATION - 1,
            legacyAmounts: true,
        })
        const block = makeBlock([legacy], undefined, ACTIVATION)
        legacy.content.amount = 999999

        await expect(verifyBlockTransactions(block, [legacy])).rejects.toBeInstanceOf(
            SyncBlockRejectedError,
        )
    })
})

describe("L2PS batch transactions", () => {
    /** The shape L2PSBatchAggregator submits to its own mempool. */
    function batchTx(overrides: { signer?: TestAccount; domain?: string } = {}) {
        const content = {
            type: "l2psBatch",
            from: alice.address,
            to: alice.address,
            from_ed25519_address: alice.address,
            amount: 0,
            timestamp: 1_700_000_000_000,
            nonce: 4,
            fee: 0,
            data: ["l2psBatch", { batch_hash: "abc", transaction_count: 1 }],
            transaction_fee: {
                network_fee: 0,
                rpc_fee: 0,
                additional_fee: 0,
                rpc_address: null,
            },
        }
        const contentString = JSON.stringify(content)
        const domain = overrides.domain ?? "L2PS_BATCH_TX_V1"
        return {
            hash: createHash("sha256").update(contentString).digest("hex"),
            content,
            signature: {
                type: "ed25519",
                data: edSign(
                    null,
                    Buffer.from(`${domain}:${contentString}`),
                    (overrides.signer ?? alice).privateKey,
                ).toString("hex"),
                domain,
            },
            reference_block: 0,
            status: "confirmed",
            blockNumber: HEIGHT,
            attrs: { reference_block: 0 },
        } as any
    }

    it("drops the batch domain when storing and serving a native transaction", () => {
        const tx = batchTx()
        tx.content.type = "native"
        const row = Transaction.toRawTransaction(tx)
        const { type, data } = tx.signature
        expect(JSON.parse(row.signature)).toEqual({ type, data })
        expect(Transaction.fromRawTransaction(row).signature).toEqual({ type, data })
    })

    it("syncs a batch served by a legacy peer without a domain label", async () => {
        const tx = batchTx()
        delete tx.signature.domain
        expect((await verifySystemRelayTx(tx, true)).valid).toBe(false)
        await verifyBlockTransactions(makeBlock([tx]), [tx])
        expect(tx.signature).not.toHaveProperty("domain")
    })

    for (const legacy of [false, true]) {
        it(`verifies a stored batch ${legacy ? "without" : "with"} a domain label`, async () => {
            const tx = batchTx()
            const block = makeBlock([tx])
            const row = Transaction.toRawTransaction(tx)
            if (legacy) {
                const { type, data } = tx.signature
                row.signature = JSON.stringify({ type, data })
            } else {
                expect(JSON.parse(row.signature)).toEqual(tx.signature)
            }

            const served = Transaction.fromRawTransaction(row)
            expect((await verifySystemRelayTx(served, true)).valid).toBe(true)
            await verifyBlockTransactions(block, [served])
        })
    }

    it("keeps only the exact batch domain and refuses a different stored label", async () => {
        for (const domain of [BATCH_SIGNATURE_DOMAIN + " ", "OTHER", null, 1]) {
            const tx = batchTx()
            tx.signature.domain = domain
            const row = Transaction.toRawTransaction(tx)
            expect(JSON.parse(row.signature)).not.toHaveProperty("domain")

            row.signature = JSON.stringify(tx.signature)
            const served = Transaction.fromRawTransaction(row)
            expect((await verifySystemRelayTx(served, true)).valid).toBe(false)
            await expect(
                verifyBlockTransactions(makeBlock([served]), [served]),
            ).rejects.toBeInstanceOf(SyncBlockRejectedError)
        }
    })

    it("is not a transaction a receiving mempool accepts", async () => {
        getSharedState.forkConfig.osDenomination.activationHeight = null
        expect((await validateTx(batchTx(), null, false)).valid).toBe(false)
    })

    it("accepts a batch hashed and signed as the aggregator does", async () => {
        const tx = batchTx()
        await verifyBlockTransactions(makeBlock([tx]), [tx])
    })

    it("refuses a small-order sender with a zero S from the block's own ed25519SmallOrderRefusal height", async () => {
        getSharedState.forkConfig.ed25519SmallOrderRefusal.activationHeight = HEIGHT
        const tx = batchTx()
        tx.content.from = "0x01" + "00".repeat(31)
        tx.hash = createHash("sha256").update(JSON.stringify(tx.content)).digest("hex")
        tx.signature.data = "01" + "00".repeat(63)
        const honest = batchTx()

        // Below the height the verdict is the signature library's, as before.
        const library = await ucrypto.verify({
            algorithm: "ed25519",
            message: new TextEncoder().encode(`L2PS_BATCH_TX_V1:${JSON.stringify(tx.content)}`),
            publicKey: hexToUint8Array(tx.content.from),
            signature: hexToUint8Array(tx.signature.data),
        })
        const below = await verifyBlockTransactions(makeBlock([tx], undefined, HEIGHT - 1), [
            tx,
        ]).catch(e => e)
        expect(below instanceof SyncBlockRejectedError).toBe(!library)

        const rejection = await verifyBlockTransactions(makeBlock([tx]), [tx]).catch(e => e)
        expect(rejection).toBeInstanceOf(SyncBlockRejectedError)
        expect(rejection.message).toContain("system relay signature verification failed")
        await verifyBlockTransactions(makeBlock([honest]), [honest])
    })

    it("rejects a batch whose content was altered, or signed by another key or domain", async () => {
        const altered = batchTx()
        altered.content.data[1].batch_hash = "forged"
        const foreign = batchTx({ signer: mallory })
        const wrongDomain = batchTx({ domain: "SOMETHING_ELSE" })
        // Signed under the batch domain but labelled with another one.
        const mislabelled = batchTx()
        mislabelled.signature.domain = "SOMETHING_ELSE"

        for (const tx of [altered, foreign, wrongDomain, mislabelled]) {
            const rejection = await verifyBlockTransactions(makeBlock([tx]), [tx]).catch(e => e)
            expect(rejection).toBeInstanceOf(SyncBlockRejectedError)
        }
    })

    it("rejects the unsigned consensus summary shape", async () => {
        const tx = batchTx()
        tx.content.from = "l2ps:consensus"
        tx.signature = { type: "ed25519", data: "" }
        const served = Transaction.fromRawTransaction(Transaction.toRawTransaction(tx))
        expect(served.signature).toEqual(tx.signature)

        await expect(verifyBlockTransactions(makeBlock([tx]), [tx])).rejects.toBeInstanceOf(
            SyncBlockRejectedError,
        )
    })

    it("gives no other type the batch signature form", async () => {
        const tx = batchTx()
        tx.content.type = "native"
        tx.hash = createHash("sha256").update(JSON.stringify(tx.content)).digest("hex")

        await expect(verifyBlockTransactions(makeBlock([tx]), [tx])).rejects.toBeInstanceOf(
            SyncBlockRejectedError,
        )
    })
})
