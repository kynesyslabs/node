/**
 * With `l2psSettlement` active. A merge (Mempool.receive) checks the proofs of
 * the first MAX_SETTLEMENT_BATCHES_PER_BLOCK settlement batches of each sender
 * it carries, by nonce and hash, so two members that receive the same batches
 * in one merge end with the same pool whichever order they arrive in. The new
 * checks this node's own merges start are counted for their sender at the tip,
 * as at intake: a batch past them waits for a merge at a later tip, and the
 * round forges the released list's batches, which a member fetches and checks
 * counted for the list. Under the schedule a node boots with, `releasedTxSet`
 * active with `l2psSettlement` (members forge from the secretary's released
 * list), the new checks one peer's merge requests start come from that peer's
 * bucket, over the HTTP and the OmniProtocol merge alike, and from one bucket
 * for all peers; a member fetches and checks the released list's batches it
 * lacks.
 * A batch a locked candidate's rebuild pools without a proof check is checked
 * once no lock binds it. The batches are signed by their producer's relay
 * rule; the proof verifier is replaced by one that accepts a proof marked as
 * verifying and counts its calls.
 */

import { afterAll, afterEach, beforeEach, describe, expect, it, mock, spyOn } from "bun:test"
import { createHash } from "node:crypto"

import { installPoolStorageMocks, installPoolValidationMocks } from "@/libs/blockchain/mempool.fixtures"
import { chainTip, mainnetForks, restoreForkConfigAfterEach, stubValidatorSet } from "@/libs/blockchain/testSupport/forkGates"
import { BATCH_SIGNATURE_DOMAIN } from "@/libs/l2ps/constants"
import { MAX_SETTLEMENT_BATCHES_PER_BLOCK as MAX } from "@/libs/l2ps/settlement/blockCap"
import { mockLogger } from "@/utilities/testSupport/coreMocks"

const inserted = installPoolStorageMocks(false)
installPoolValidationMocks()
mockLogger()
// PEER is merge-eligible, in any case, as the real check reads a sender.
mock.module("src/libs/consensus/mergePeerEligibility", () => ({
    isMergePeerEligible: async (sender: string) => sender.toLowerCase() === "0x" + "a1".repeat(32),
}))

const verifier = { calls: 0 }
mock.module("@/libs/l2ps/settlement/prover", () => ({
    proveSettlement: async () => {
        throw new Error("not used at admission")
    },
    closeSettlementProverPool: async () => {},
    verifySettlementProof: async (_signals: bigint[], proof: { verifies?: unknown }) => {
        verifier.calls++
        return proof?.verifies === true
    },
}))

const { default: GCR } = await import("@/libs/blockchain/gcr/gcr")
const { default: Mempool } = await import("@/libs/blockchain/mempool")
const { getSharedState } = await import("@/utilities/sharedState")
const { releasedTxSetActive } = await import("@/forks/releasedTxSetGate")
const { CHAIN_ID, batchTx, key, recordOf, signedTransfer } = await import(
    "@/libs/l2ps/settlement/__fixtures__/settlementKit"
)
const admission = await import("@/libs/l2ps/settlement/admission")
const editBinding = await import("@/libs/blockchain/validation/editBinding")
const { verifyAdmissionEdits } = editBinding
const originalAdmissionReads = editBinding.admissionReads
const readsSpy = spyOn(editBinding, "admissionReads").mockImplementation(options => {
    const reads = originalAdmissionReads(options)
    reads.producerFeeRefusal = async () => null
    reads.tipL2PSNonces = async signers => new Map(signers.map(signer => [signer, 0n]))
    reads.tipAccounts = async accounts =>
        new Map(accounts.map(account => [account, { balance: 1_000n * OS, l2psNonces: {} }]))
    return reads
})
const { default: log } = (await import("src/utilities/logger")) as unknown as {
    default: { error: { mock: { calls: unknown[][] }; mockClear: () => void } }
}
// The tip admission judges at: 100, as mainnetForks leaves it, unless a test moves it.
const { default: Chain } = (await import("src/libs/blockchain/chain")) as unknown as {
    default: { getLastBlockNumber: () => Promise<number> }
}
Chain.getLastBlockNumber = async () => chainTip.height

const validators = stubValidatorSet(GCR)
restoreForkConfigAfterEach()

const OS = 1_000_000_000n
const ALICE = key(1)
const BOB = key(2)
const NODE = key(200)

/**
 * A batch NODE's aggregator built and signed, for Alice's L2PS nonce
 * `nonce`: each nonce is another statement, and later batches carry higher
 * transaction nonces. `edit` changes the body before it is signed.
 */
const batch = (nonce: bigint, verifies = true, signer = NODE, edit?: (content: Record<string, unknown>) => void) => {
    const record = recordOf([signedTransfer({ from: ALICE, to: BOB.account, amount: 5n * OS, fee: 3n * OS, nonce })])
    record.proof = verifies ? { verifies: true } : { protocol: "plonk", test: true }
    const tx = batchTx(record, { from: signer.account })
    edit?.(tx.content)
    const text = JSON.stringify(tx.content)
    tx.hash = createHash("sha256").update(text).digest("hex")
    tx.signature = {
        type: "ed25519",
        data: signer.sign(new TextEncoder().encode(`${BATCH_SIGNATURE_DOMAIN}:${text}`)),
        domain: BATCH_SIGNATURE_DOMAIN,
    }
    return tx
}

/** Validators whose aggregators each sign MAX of `spread`'s batches. */
const NODES = Array.from({ length: 11 }, (_, i) => key(210 + i))
/** `count` valid batches, from Alice's nonce `first` on, MAX for each validator of NODES in turn. */
const spread = (count: number, first: bigint) =>
    Array.from({ length: count }, (_, i) => batch(first + BigInt(i), true, NODES[Math.floor(i / MAX)]))
/** The validator handleMempool authenticated as the sender of a merge request. */
const PEER = "0x" + "a1".repeat(32)
type Batch = ReturnType<typeof batch>
const hashes = (txs: Batch[]) => txs.map(tx => tx.hash).sort()

/** The hashes this member pools, sorted. */
const pooled = () => inserted.map(row => row.hash as string).sort()

/**
 * A member from a fresh process and an empty pool that takes in `merges`, one
 * of its own merges after another, at tip 100, then `later` at tip 101: the
 * hashes it then pools.
 */
async function member(merges: Batch[][], later: Batch[][] = []): Promise<string[]> {
    inserted.length = 0
    admission.__resetSettlementProofChecks()
    chainTip.height = 100
    for (const txs of merges) await Mempool.receive(structuredClone(txs) as never, false)
    if (later.length > 0) chainTip.height = 101
    for (const txs of later) await Mempool.receive(structuredClone(txs) as never, false)
    return pooled()
}

const pool = Mempool as unknown as { repo: unknown; pooledBatchesChecked: boolean; unprovenLocked: Set<string> }
const saved = {
    repo: pool.repo,
    lockedHashes: Mempool.lockedHashes,
    chainId: getSharedState.chainId,
    networkFee: getSharedState.networkFee,
    rpcFee: getSharedState.rpcFee,
    additionalFee: getSharedState.additionalFee,
    feeDistribution: (getSharedState as any).feeDistribution,
}

beforeEach(() => {
    mainnetForks({ l2psSettlement: 0 })
    validators.keys = [NODE.account]
    verifier.calls = 0
    admission.__resetSettlementProofChecks()
    getSharedState.chainId = CHAIN_ID
    getSharedState.networkFee = 1
    getSharedState.rpcFee = 1
    getSharedState.additionalFee = 1
    ;(getSharedState as any).feeDistribution = {
        burnAddress: "0x" + "00".repeat(32),
        treasuryAddress: "0x" + "f7".repeat(32),
        networkFee: { burnPct: 50, treasuryPct: 50 },
        additionalFee: { burnPct: 50, treasuryPct: 50 },
        specialOps: { burnPct: 50, rpcPct: 25, treasuryPct: 25 },
    }
    inserted.length = 0
    // The first check of every pooled batch has run in this process.
    pool.pooledBatchesChecked = true
    pool.unprovenLocked = new Set()
    pool.repo = {
        manager: { connection: { getMetadata: () => ({ columns: [{}] }) } },
        createQueryBuilder: () => ({
            insert: () => ({ into: () => ({ values: (rows: Record<string, unknown>[]) => ({
                orIgnore: () => {},
                orUpdate: () => {},
                execute: async () => {
                    inserted.push(...rows)
                    return { identifiers: rows.map(row => ({ hash: row.hash })) }
                },
            }) }) }),
        }),
        find: async ({ where }: { where: { hash?: { value: string[] } } }) =>
            where.hash ? inserted.filter(row => where.hash!.value.includes(row.hash as string)) : [...inserted],
        delete: async ({ hash }: { hash: { value: string[] } }) => {
            const before = inserted.length
            const kept = inserted.filter(row => !hash.value.includes(row.hash as string))
            inserted.splice(0, inserted.length, ...kept)
            return { affected: before - inserted.length }
        },
        // The pool's usage, which a peer's merge is held under (Mempool.getUsage)
        query: async () => [{ count: inserted.length, bytes: 0 }],
    }
})

const listPendingBySenders = Mempool.listPendingBySenders
/** A schedule with `releasedTxSet` active, under which members forge from the secretary's released list. */
function releasedSchedule(): void {
    mainnetForks({ l2psSettlement: 0, releasedTxSet: 0, blockCaps: 0 })
    // The per-sender cap reads the pending rows of the senders it judges.
    Mempool.listPendingBySenders = (async (addresses: string[]) => {
        const senders = new Set(addresses.map(a => a.toLowerCase()))
        return inserted
            .map(row => row.content as { from: string; nonce: unknown; type: string })
            .map((content, i) => ({
                hash: inserted[i].hash as string,
                sender: content.from.toLowerCase(),
                nonce: String(content.nonce),
                type: content.type,
            }))
            .filter(slot => senders.has(slot.sender))
    }) as unknown as typeof Mempool.listPendingBySenders
}

afterEach(() => {
    Mempool.listPendingBySenders = listPendingBySenders
    pool.repo = saved.repo
    pool.pooledBatchesChecked = false
    pool.unprovenLocked = new Set()
    Mempool.lockedHashes = saved.lockedHashes
    Object.assign(getSharedState, {
        chainId: saved.chainId,
        networkFee: saved.networkFee,
        rpcFee: saved.rpcFee,
        additionalFee: saved.additionalFee,
    })
    ;(getSharedState as any).feeDistribution = saved.feeDistribution
})

afterAll(() => readsSpy.mockRestore())

describe("one sender's settlement batches in peers' merges, with releasedTxSet active", () => {
    beforeEach(releasedSchedule)

    it("pools both released-list batches served later-first with batch seats active or inactive", async () => {
        const first = batch(1n)
        const second = batch(2n)
        for (const seats of [null, 0]) {
            inserted.length = 0
            admission.__resetSettlementProofChecks()
            releasedSchedule()
            getSharedState.forkConfig.l2psBatchSeats.activationHeight = seats
            await Mempool.receive(structuredClone([second, first]) as never, false, {
                rebuild: true,
                listChecks: { started: 0 },
            })
            expect(pooled()).toEqual(hashes([first, second]))
        }
    })

    it("is a schedule under which members forge from the secretary's released list", () => {
        expect(releasedTxSetActive(100)).toBe(true)
        expect(releasedTxSetActive(101)).toBe(true)
    })

    it(`leave two members the same pool when ${MAX + 1} valid batches arrive in opposite orders, in one merge, or one merge per batch once the next tip's merge brings the rest`, async () => {
        const txs = Array.from({ length: MAX + 1 }, (_, i) => batch(BigInt(i + 1)))
        // In one merge the first MAX by nonce and hash are checked.
        const forward = await member([txs])
        expect(forward).toEqual(hashes(txs.slice(0, MAX)))
        expect(await member([[...txs].reverse()])).toEqual(forward)
        expect(verifier.calls).toBe(2 * MAX)
        // One merge per batch: the first MAX to arrive at the tip are checked, counted for their sender.
        expect(await member(txs.map(tx => [tx]))).toEqual(hashes(txs.slice(0, MAX)))
        expect(await member([...txs].reverse().map(tx => [tx]))).toEqual(hashes(txs.slice(1)))
        // The batch left out comes in with the next merge at the next tip, in either order.
        expect(await member(txs.map(tx => [tx]), [txs])).toEqual(hashes(txs))
        expect(await member([...txs].reverse().map(tx => [tx]), [txs])).toEqual(hashes(txs))
        expect(await member([[...txs].reverse()], [txs])).toEqual(hashes(txs))
    })

    it(`leave two members the same pool when ${MAX + 5} batches whose proofs fail and a valid one arrive in opposite orders, in one merge, or one merge per batch once the next tip's merge brings the valid one`, async () => {
        const failing = Array.from({ length: MAX + 5 }, (_, i) => batch(BigInt(i + 1), false))
        const valid = batch(100n)
        const txs = [...failing, valid]
        // In one merge the valid batch ranks past the first MAX, of which the first checked fails and the
        // rest are refused unchecked.
        expect(await member([txs])).toEqual([])
        expect(await member([[...txs].reverse()])).toEqual([])
        expect(verifier.calls).toBe(2)
        // One merge per batch: the first to arrive at the tip is checked; once one fails, the sender's
        // further new batches there are refused unchecked.
        expect(await member(txs.map(tx => [tx]))).toEqual([])
        expect(await member([...txs].reverse().map(tx => [tx]))).toEqual([valid.hash])
        // The valid batch the other member pools reaches it in the next merge, at the next tip.
        expect(await member(txs.map(tx => [tx]), [[valid]])).toEqual([valid.hash])
    })

    /** PEER's own bucket: a quarter of the bucket of all peers. */
    const PEER_BURST = admission.MERGE_PEER_CHECKS_BURST / admission.MERGE_PEER_SHARE
    /**
     * A member that merges `order` from PEER, MAX a request, then fetches the
     * `listed` batches it lacks, if any are given: what it pooled after each.
     */
    const peerMember = async (order: Batch[], listed?: Batch[]) => {
        inserted.length = 0
        admission.__resetSettlementProofChecks()
        for (let i = 0; i < order.length; i += MAX) {
            await Mempool.receive(structuredClone(order.slice(i, i + MAX)) as never, true, { mergePeer: PEER })
        }
        const merged = pooled()
        if (!listed) return { merged }
        const lacking = listed.filter(tx => !merged.includes(tx.hash))
        await Mempool.receive(structuredClone(lacking) as never, false, { rebuild: true, listChecks: { started: 0 } })
        return { merged, fetched: pooled() }
    }

    it(`leave two members the released list's batches when one peer's merges of ${PEER_BURST + 1} valid batches, more than its bucket holds, reach them in opposite orders`, async () => {
        validators.keys = NODES.map(node => node.account)
        const txs = spread(PEER_BURST + 1, 1n)
        const clock = spyOn(performance, "now").mockReturnValue(1_000)
        try {
            const listed = [txs[0], txs[PEER_BURST]]
            const forward = await peerMember(txs, listed)
            const reverse = await peerMember([...txs].reverse(), listed)
            // The peer's bucket had no check left for the last batch each took in.
            expect(forward.merged).toEqual(hashes(txs.slice(0, PEER_BURST)))
            expect(reverse.merged).toEqual(hashes(txs.slice(1)))
            // Each fetches and checks the listed batch it lacks.
            expect(forward.fetched).toEqual(hashes(txs))
            expect(reverse.fetched).toEqual(forward.fetched)
            expect(verifier.calls).toBe(2 * (PEER_BURST + 1))
        } finally {
            clock.mockRestore()
        }
    })
})

describe("the proof checks this node's own merges start, counted for their sender at the tip, with releasedTxSet active", () => {
    beforeEach(() => {
        releasedSchedule()
        log.error.mockClear()
    })

    const UNVERIFIED = "settlement proof does not verify"
    const SENDER_SPENT = `settlement proof was not checked: this sender's batches started ${MAX} proof checks at this height`
    const SENDER_FAILED = "settlement proof was not checked: a proof of this sender's failed at this height"
    const PEER_BURST = admission.MERGE_PEER_CHECKS_BURST / admission.MERGE_PEER_SHARE
    const PEER_SPENT = `settlement proof was not checked: merges start at most ${admission.MERGE_PEER_CHECKS_PER_SECOND / admission.MERGE_PEER_SHARE} proof checks a second for each peer and ${admission.MERGE_PEER_CHECKS_PER_SECOND} for all peers; retry later`
    /** `count` batches of `signer`, each another statement, from Alice's nonce `first` on. */
    const batches = (count: number, first: bigint, verifies = true, signer = NODE) =>
        Array.from({ length: count }, (_, i) => batch(first + BigInt(i), verifies, signer))
    /** This node's own merge of its peers' replies, as mergeMempools makes it: no options. */
    const ownMerge = (txs: Batch[]) => Mempool.receive(structuredClone(txs) as never)
    /** The fetch of the released list's batches a member lacks (releasedTxSet.ts). */
    const fetchListed = (txs: Batch[]) =>
        Mempool.receive(structuredClone(txs) as never, false, { rebuild: true, listChecks: { started: 0 } })
    /** Why this member's merges last refused each of `txs`, as Mempool.receive logs it, or null. */
    const refusals = (txs: Batch[]) =>
        txs.map(tx => {
            const prefix = `[Mempool.receive] Rejecting tx ${tx.hash}: `
            const lines = log.error.mock.calls.map(call => String(call[0])).filter(line => line.startsWith(prefix))
            return lines.length > 0 ? lines[lines.length - 1].slice(prefix.length) : null
        })

    it(`start at most ${MAX} proof checks for one sender's batches at a tip: its further new batches are refused unchecked`, async () => {
        const checked = batches(MAX, 1n)
        await ownMerge(checked)
        expect(verifier.calls).toBe(MAX)
        expect(pooled()).toEqual(hashes(checked))
        const more = batches(MAX, 100n)
        await ownMerge(more)
        expect(verifier.calls).toBe(MAX)
        expect(refusals(more)).toEqual(Array(MAX).fill(SENDER_SPENT))
        expect(pooled()).toEqual(hashes(checked))
    })

    it("start one failing proof check of a sender at a tip: its further new batches there are refused unchecked, and checked once the tip moves", async () => {
        const failing = batches(MAX, 1n, false)
        await ownMerge(failing)
        expect(refusals(failing)).toEqual([UNVERIFIED, ...Array(MAX - 1).fill(SENDER_FAILED)])
        const valid = [batch(200n)]
        await ownMerge(valid)
        expect(refusals(valid)).toEqual([SENDER_FAILED])
        expect(verifier.calls).toBe(1)
        chainTip.height = 101
        await ownMerge(valid)
        expect(pooled()).toEqual(hashes(valid))
        expect(verifier.calls).toBe(2)
    })

    it("check a sender's batches again once the tip moves, the refusals at the last tip not kept", async () => {
        const checked = batches(MAX, 1n)
        await ownMerge(checked)
        const more = [...batches(MAX - 1, 100n), batch(200n, false)]
        await ownMerge(more)
        expect(refusals(more)).toEqual(Array(MAX).fill(SENDER_SPENT))
        expect(verifier.calls).toBe(MAX)
        chainTip.height = 101
        await ownMerge(more)
        expect(refusals(more.slice(MAX - 1))).toEqual([UNVERIFIED])
        expect(pooled()).toEqual(hashes([...checked, ...more.slice(0, MAX - 1)]))
        expect(verifier.calls).toBe(2 * MAX)
    })

    it("leave a peer's merge requests to the peer buckets, which do not spend the sender's checks at the tip", async () => {
        const clock = spyOn(performance, "now").mockReturnValue(1_000)
        try {
            const requested = batches(PEER_BURST, 1n)
            for (let i = 0; i < requested.length; i += MAX) {
                await Mempool.receive(structuredClone(requested.slice(i, i + MAX)) as never, true, { mergePeer: PEER })
            }
            expect(verifier.calls).toBe(PEER_BURST)
            const next = batches(1, 1000n)
            await Mempool.receive(structuredClone(next) as never, true, { mergePeer: PEER })
            expect(refusals(next)).toEqual([PEER_SPENT])
            // The sender's checks at the tip are untouched: this node's own merge checks MAX new batches.
            const own = batches(MAX, 2000n)
            await ownMerge(own)
            expect(pooled()).toEqual(hashes([...requested, ...own]))
            expect(verifier.calls).toBe(PEER_BURST + MAX)
        } finally {
            clock.mockRestore()
        }
    })

    it("leave the released list's batches of a sender whose checks at the tip are spent to be checked in its fetch, counted for the list", async () => {
        const checked = batches(MAX, 1n)
        await ownMerge(checked)
        const listed = batches(MAX, 100n)
        await ownMerge(listed)
        expect(refusals(listed)).toEqual(Array(MAX).fill(SENDER_SPENT))
        expect(verifier.calls).toBe(MAX)
        await fetchListed(listed)
        expect(pooled()).toEqual(hashes([...checked, ...listed]))
        expect(verifier.calls).toBe(2 * MAX)
    })

    it("take the verdict a statement was given at the tip, at intake, without counting it for the sender again", async () => {
        const judged = batches(MAX / 2, 1n)
        for (const tx of judged) expect(await verifyAdmissionEdits(structuredClone(tx) as never)).toEqual({ ok: true })
        const fresh = batches(MAX / 2, 100n)
        await ownMerge([...judged, ...fresh])
        expect(pooled()).toEqual(hashes([...judged, ...fresh]))
        expect(verifier.calls).toBe(MAX)
        // MAX checks are counted for the sender at the tip, MAX / 2 at intake and MAX / 2 in the merge.
        const next = [batch(1000n)]
        await ownMerge(next)
        expect(refusals(next)).toEqual([SENDER_SPENT])
        expect(verifier.calls).toBe(MAX)
    })

    describe("across a tip change", () => {
        const STALE = "settlement proof was not checked: the tip moved while the batch was judged; send it again"
        /**
         * The next merge reads tip 100; the tip then moves to 101, and `meanwhile` runs, while it reads
         * the validator set, before it judges its batches.
         */
        const tipMovesInNextMerge = (meanwhile: () => Promise<unknown> = async () => {}) => {
            chainTip.height = 100
            const read = GCR.getGCRValidatorsAtBlockOrThrow
            GCR.getGCRValidatorsAtBlockOrThrow = async (height: number) => {
                GCR.getGCRValidatorsAtBlockOrThrow = read
                chainTip.height = 101
                await meanwhile()
                return read(height)
            }
        }

        it("(g) leave a batch out of a merge judged at the tip before it moved, and out of that merge only: members that get it before and after the move, in either order, both pool it after the next merge", async () => {
            const tx = batch(1n)
            // This node's own merge of its peers' replies (mergeMempools), then a peer's merge request (handleMempool).
            for (const mergePeer of [undefined, PEER]) {
                const merge = () => Mempool.receive(structuredClone([tx]) as never, true, { mergePeer })
                /** A member from a fresh process that gets `tx` in a merge that read the tip before it moved, or after, then in the next merge. */
                const member = async (stale: boolean) => {
                    inserted.length = 0
                    admission.__resetSettlementProofChecks()
                    log.error.mockClear()
                    if (stale) tipMovesInNextMerge()
                    else chainTip.height = 101
                    const calls = verifier.calls
                    await merge()
                    const first = { pooled: pooled(), refusal: refusals([tx])[0], checks: verifier.calls - calls }
                    log.error.mockClear()
                    await merge()
                    return { first, next: pooled(), refusal: refusals([tx])[0], checks: verifier.calls - calls }
                }
                for (const order of [[true, false], [false, true]]) {
                    const [a, b] = [await member(order[0]), await member(order[1])]
                    const [stale, live] = order[0] ? [a, b] : [b, a]
                    expect(stale.first).toEqual({ pooled: [], refusal: STALE, checks: 0 })
                    expect(live.first).toEqual({ pooled: [tx.hash], refusal: null, checks: 1 })
                    for (const m of [a, b]) expect([m.next, m.refusal, m.checks]).toEqual([[tx.hash], null, 1])
                }
            }
        })

        it("(h) pool the released list's batches a fetch judged at the tip before it moved, counted for the list, and leave the checks at the new tip as they were", async () => {
            const judged = batches(MAX, 1n)
            const listed = batches(MAX, 100n)
            const listChecks = { started: 0 }
            // While the fetch reads the validator set, the tip moves and this node's own merge spends the sender's checks there.
            tipMovesInNextMerge(() => ownMerge(judged))
            await Mempool.receive(structuredClone(listed) as never, false, { rebuild: true, listChecks })
            expect(pooled()).toEqual(hashes([...judged, ...listed]))
            expect(listChecks.started).toBe(MAX)
            expect(verifier.calls).toBe(2 * MAX)
            // The checks at tip 101 are as they were: the sender's are spent, and its verdicts are kept.
            const next = [batch(1000n)]
            await ownMerge(next)
            expect(refusals(next)).toEqual([SENDER_SPENT])
            expect(await verifyAdmissionEdits(structuredClone(judged[0]) as never)).toEqual({ ok: true })
            expect(verifier.calls).toBe(2 * MAX)
        })
    })

    describe("for the same txs reaching two members in opposite orders", () => {
        const OTHER = NODES[0]
        /** NODE's MAX batches judged at intake at the tip, MAX new ones, and MAX + 1 of another validator. */
        const judged = batches(MAX, 1n)
        const fresh = batches(MAX, 100n)
        const other = batches(MAX + 1, 200n, true, OTHER)
        const arrivals = [...judged, ...fresh, ...other]
        /** The round's released list, which the secretary released from its own pool. */
        const listed = [fresh[0], other[0], other[MAX]]

        /**
         * A member from a fresh process: judges `judged` at intake at tip 100 and takes in `order`,
         * one own merge per tx; fetches the listed batches it lacks, under releasedTxSet; then takes in
         * `order` in one own merge at tip 101. What it pools after each.
         */
        const ownMember = async (order: Batch[], released: boolean) => {
            inserted.length = 0
            admission.__resetSettlementProofChecks()
            chainTip.height = 100
            for (const tx of judged) await verifyAdmissionEdits(structuredClone(tx) as never)
            for (const tx of order) await ownMerge([tx])
            const merged = pooled()
            if (released) await fetchListed(listed.filter(tx => !merged.includes(tx.hash)))
            const fetched = pooled()
            chainTip.height = 101
            await ownMerge(order)
            return { merged, fetched, later: pooled() }
        }

        beforeEach(() => {
            validators.keys = [NODE.account, OTHER.account]
        })

        it("may pool different batches at a tip, then forge the same listed batches, and pool the same after a merge at the next tip, with both forks active", async () => {
            const forward = await ownMember(arrivals, true)
            const reverse = await ownMember([...arrivals].reverse(), true)
            // NODE's checks at the tip were spent at intake: its judged batches take their verdicts,
            // its new ones wait. OTHER's first MAX to arrive are checked.
            expect(forward.merged).toEqual(hashes([...judged, ...other.slice(0, MAX)]))
            expect(reverse.merged).toEqual(hashes([...judged, ...other.slice(1)]))
            // Each fetches and checks the listed batches it lacks, counted for the list.
            for (const { fetched } of [forward, reverse]) {
                expect(listed.filter(tx => fetched.includes(tx.hash))).toEqual(listed)
            }
            expect(reverse.fetched).toEqual(forward.fetched)
            // At the next tip the batches each left out come back and are checked.
            expect(forward.later).toEqual(hashes(arrivals))
            expect(reverse.later).toEqual(forward.later)
        })

        for (const [schedule, heights] of [
            ["releasedTxSet active and l2psSettlement dormant", { l2psSettlement: 200, releasedTxSet: 0, blockCaps: 0 }],
            ["both dormant", { l2psSettlement: 300, releasedTxSet: 200, blockCaps: 200 }],
        ] as const) {
            it(`pool the same batches, with no proof check, with ${schedule}`, async () => {
                mainnetForks(heights)
                const forward = await ownMember(arrivals, false)
                const reverse = await ownMember([...arrivals].reverse(), false)
                expect(forward.merged).toEqual(hashes(arrivals))
                expect(reverse).toEqual(forward)
                expect(verifier.calls).toBe(0)
            })
        }
    })
})

describe("the proof checks a merge peer's requests start, with releasedTxSet active", () => {
    beforeEach(releasedSchedule)

    it("are not spent on batches the member already pools", async () => {
        const clock = spyOn(performance, "now").mockReturnValue(1_000)
        try {
            // Pooled unchecked for a lock, so no verdict is kept for them.
            const locked = Array.from({ length: MAX }, (_, i) => batch(BigInt(i + 1), false))
            await Mempool.receive(structuredClone(locked) as never, false, { rebuild: true, lockedCandidate: true })
            for (let i = 0; i < 2 * admission.MERGE_PEER_CHECKS_BURST; i += MAX) {
                await Mempool.receive(structuredClone(locked) as never, true, { mergePeer: PEER })
            }
            expect(verifier.calls).toBe(0)
            // Had they been spent, the bucket would be empty.
            const fresh = batch(100n)
            await Mempool.receive(structuredClone([fresh]) as never, true, { mergePeer: PEER })
            expect(pooled()).toEqual(hashes([...locked, fresh]))
            expect(verifier.calls).toBe(1)
        } finally {
            clock.mockRestore()
        }
    })
})

describe("the proof checks a merge peer's requests start, over every merge transport, with releasedTxSet active", () => {
    beforeEach(releasedSchedule)
    /** PEER's own bucket: a quarter of the bucket of all peers. */
    const PEER_BURST = admission.MERGE_PEER_CHECKS_BURST / admission.MERGE_PEER_SHARE
    /** Requests of MAX new batches each, whose proofs verify or not, `count` batches in all from Alice's nonce `first` on. */
    const newRequests = (count: number, verifies: boolean, first = 1) =>
        Array.from({ length: count / MAX }, (_, r) =>
            Array.from({ length: MAX }, (_, i) => batch(BigInt(first + r * MAX + i), verifies)),
        )
    /** One OmniProtocol MEMPOOL_MERGE request on a connection authenticated as `peer`: its status. */
    const omni = async (peer: string, txs: Batch[]) => {
        const { handleMempoolMerge } = await import("@/libs/omniprotocol/protocol/handlers/sync")
        const { decodeMempoolResponse, encodeMempoolMergeRequest } = await import(
            "@/libs/omniprotocol/serialization/sync"
        )
        const payload = encodeMempoolMergeRequest({
            transactions: txs.map(tx => Buffer.from(JSON.stringify(tx))),
        })
        const reply = await handleMempoolMerge({ message: { payload }, context: { peerIdentity: peer } } as never)
        return decodeMempoolResponse(reply as Buffer).status
    }
    /** One HTTP (or omni control) `mempool` request whose signed identity names `peer`: its status. */
    const http = async (peer: string, txs: Batch[]) => {
        const { default: ServerHandlers } = await import("@/libs/network/endpointHandlers")
        return (await ServerHandlers.handleMempool(structuredClone(txs), peer)).result
    }

    let clock: ReturnType<typeof spyOn>
    beforeEach(() => {
        clock = spyOn(performance, "now").mockReturnValue(1_000)
    })
    afterEach(() => clock.mockRestore())

    it(`stop at ${PEER_BURST} for repeated omni merge requests of one peer, each with new batches`, async () => {
        for (const txs of newRequests(4 * MAX, true)) expect(await omni(PEER, txs)).toBe(200)
        expect(verifier.calls).toBe(PEER_BURST)
        expect(pooled()).toHaveLength(PEER_BURST)
    })

    it("stop at one check for repeated omni merge requests of one peer with new batches of one sender whose proofs fail", async () => {
        for (const txs of newRequests(4 * MAX, false)) expect(await omni(PEER, txs)).toBe(200)
        expect(verifier.calls).toBe(1)
        expect(pooled()).toEqual([])
    })

    it("come from one bucket for a peer's HTTP and omni merge requests, beside the bucket of all peers", async () => {
        // The HTTP sender is the key as the client wrote it in its signed
        // identity; omni derives "0x" and lowercase hex from the key itself.
        const written = PEER.toUpperCase().replace("0X", "0x")
        const OTHER = "0x" + "b2".repeat(32)
        // The peer's omni requests spend its own bucket.
        for (const txs of newRequests(3 * MAX, true)) expect(await omni(PEER, txs)).toBe(200)
        expect(verifier.calls).toBe(PEER_BURST)
        // Its HTTP request is refused while the bucket of all peers holds
        // checks, which another peer's request takes.
        expect(await http(written, [batch(2_000n)])).toBe(200)
        expect(verifier.calls).toBe(PEER_BURST)
        await Mempool.receive(structuredClone([batch(2_001n)]) as never, true, { mergePeer: OTHER })
        expect(verifier.calls).toBe(PEER_BURST + 1)
        // A fifth of a second later the peer's own bucket holds one check, which its HTTP request takes.
        clock.mockReturnValue(1_200)
        expect(await http(written, [batch(2_000n)])).toBe(200)
        expect(verifier.calls).toBe(PEER_BURST + 2)
        expect(pooled()).toHaveLength(PEER_BURST + 2)
    })
})

describe("a settlement batch a member fetches for a locked candidate", () => {
    it("is refused when the body served for its hash carries another proof", async () => {
        const original = batch(1n, false)
        const swapped = structuredClone(original)
        ;(swapped.content.data[1] as { settlement: { proof: unknown } }).settlement.proof = { verifies: true }
        await Mempool.receive(structuredClone([swapped]) as never, false, { rebuild: true, lockedCandidate: true })
        expect(pooled()).toEqual([])
        await Mempool.receive(structuredClone([original]) as never, false, { rebuild: true, lockedCandidate: true })
        expect(pooled()).toEqual([original.hash])
    })
})

describe("a settlement batch a locked candidate's rebuild pools", () => {
    it("stays unchecked while the lock binds, and is checked once, at the first call after a lock on another block", async () => {
        const failing = batch(1n, false)
        const valid = batch(2n)
        await Mempool.receive(structuredClone([failing, valid]) as never, false, { rebuild: true, lockedCandidate: true })
        expect(pooled()).toEqual(hashes([failing, valid]))
        expect(verifier.calls).toBe(0)

        let locked = new Set([failing.hash, valid.hash])
        Mempool.lockedHashes = (() => locked) as typeof Mempool.lockedHashes
        expect(await Mempool.dropUnprovenBatches(101)).toBe(0)
        expect(pooled()).toEqual(hashes([failing, valid]))
        expect(verifier.calls).toBe(0)

        locked = new Set([batch(3n).hash])
        expect(await Mempool.dropUnprovenBatches(101)).toBe(1)
        expect(pooled()).toEqual([valid.hash])
        expect(verifier.calls).toBe(2)
        expect(await Mempool.dropUnprovenBatches(101)).toBe(0)
        expect(verifier.calls).toBe(2)
    })
})

describe("a settlement batch whose gcr_edits are not a list of edits, under the fee forks, with releasedTxSet active", () => {
    const PAID = { network_fee: String(OS), rpc_fee: String(OS), additional_fee: String(OS), rpc_address: null }
    beforeEach(() => {
        releasedSchedule()
        mainnetForks({
            l2psSettlement: 0,
            l2psBatchSeats: 0,
            releasedTxSet: 0,
            blockCaps: 0,
            gasFeeSeparation: 0,
            feeBinding: 0,
            uniformTxFee: 0,
        })
    })

    const receives: [string, object, boolean][] = [
        ["a peer's merge", { mergePeer: PEER }, true],
        ["a released list's fetch", { rebuild: true, listChecks: { started: 0 } }, false],
    ]
    for (const [name, options, peerMerge] of receives) {
        it(`is refused alone in ${name}, which pools the other batches`, async () => {
            const paying = batch(1n, true, NODE, content => {
                content.transaction_fee = PAID
            })
            for (const edits of [{}, "x", 5, [null]]) {
                inserted.length = 0
                admission.__resetSettlementProofChecks()
                const malformed = batch(2n, false, NODE, content => {
                    content.transaction_fee = PAID
                    content.gcr_edits = edits
                })
                await Mempool.receive(structuredClone([paying, malformed]) as never, peerMerge, options)
                expect(pooled()).toEqual([paying.hash])
            }
        })
    }
})
