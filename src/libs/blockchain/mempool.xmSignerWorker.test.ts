/**
 * The signature of an xm identity proof for a chain in WORKER_XM_CHAINS (evm,
 * btc, solana, ton, xrpl, ibc, atom, near, aptos) is checked in a worker of
 * the validator pool, on its general lane (and on the consensus lane during
 * rebuilds). Proofs that finish before the deadline keep their verdict; past
 * the XM cap or a full lane they get the busy refusal. A chain left on the
 * main thread (egld) is verified one proof at a time within a budget per
 * source, and past it gets the same refusal.
 *
 * The database is stubbed; Mempool.receive, IdentityManager.verifyPayload,
 * the pool and its worker are the real ones.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it, jest, mock, spyOn } from "bun:test"
import { toBech32 } from "@cosmjs/encoding"
import bs58 from "bs58"
import { Wallet, verifyMessage } from "ethers"
import nacl from "tweetnacl"
import { mockXmLocalSdk } from "@/utilities/testSupport/coreMocks"
import {
    aptosFixture,
    btcFixture,
    evmFixture,
    ibcFixture,
    nearFixture,
    tonFixture,
    xrplFixture,
    type ChainFixture,
} from "@/libs/identity/testSupport/xmProofFixtures"

const SENDER = "0x" + "ab".repeat(32)

const logError = jest.fn()
mock.module("src/utilities/logger", () => ({
    __esModule: true,
    default: {
        debug: jest.fn(),
        info: jest.fn(),
        warning: jest.fn(),
        warn: jest.fn(),
        error: logError,
        only: jest.fn(),
        custom: jest.fn(),
    },
}))
mockXmLocalSdk()
// The real pool loads prefetchIdentities, which imports dataSource by name.
const datasource = () => ({
    __esModule: true,
    dataSource: { getRepository: jest.fn() },
    default: { getInstance: jest.fn() },
})
mock.module("@/model/datasource", datasource)
mock.module("src/model/datasource", datasource)

const { default: Mempool } = await import("./mempool")
const { default: SecretaryManager } = await import("../consensus/v2/types/secretaryManager")
Object.defineProperty(SecretaryManager, "lastBlockRef", { get: () => 100, configurable: true })
const { default: Chain } = await import("./chain")
spyOn(Chain, "getLastBlockNumber").mockResolvedValue(100)
spyOn(Chain, "getExistingTransactionHashes").mockResolvedValue(new Set<string>() as any)
const gcrEdits = await import("./validation/verifyGcrEdits")
spyOn(gcrEdits, "verifyGcrEditsMatch").mockResolvedValue({ match: true } as any)
spyOn(gcrEdits, "verifyNoUnexplainedValueEdits").mockResolvedValue({ ok: true, unexplained: [] } as any)
const txAdmission = await import("./validation/txAdmission")
spyOn(txAdmission, "checkTxAdmissible").mockResolvedValue({ ok: true } as any)
let insertedRows: Array<Record<string, unknown>> = []
const chainDb = await import("./chainDb")
spyOn(chainDb, "chunkedInsert").mockImplementation((async (_repo: unknown, _entity: unknown, rows: any[]) => {
    insertedRows.push(...rows)
    return { inserted: rows.length, skipped: 0 }
}) as any)
// An empty pool by usage: merges here are not held to the ceiling
Mempool.getUsage = async () => ({ count: 0, bytes: 0 })
const IdentityManager = (await import("./gcr/gcr_routines/identityManager")).default
const {
    default: TxValidatorPool,
    GENERAL_LANE_MAX_PENDING,
    XM_VERIFY_MAX_PENDING,
} = await import("./validation/txValidatorPool")
const admission = await import("./validation/identityAdmission")
const { __resetIdentityProofBudget } = await import("./validation/identityProofBudget")
const { getSharedState } = await import("@/utilities/sharedState")
const { cloneDefaultForkConfig } = await import("@/forks/forkConfig")
const {
    MAIN_THREAD_XM_VERIFY_MAX,
    createMainThreadXmBudgets,
    verifyWithinMainThreadBudget,
} = await import("@/libs/identity/xmMainThreadBudget")
const { PoolBusyError } = await import("./validation/txValidatorPool.errors")
const { mergeMempools } = await import("../consensus/v2/routines/mergeMempools")
const peerlistMerge = await import("../consensus/v2/routines/peerlistMerge")
const localsdk = (await import("@kynesyslabs/demosdk/xm-localsdk")) as Record<string, any>
/** The SDK class identityManager.ts maps each chain to. */
const SDK_CLASS: Record<string, string> = {
    evm: "EVM",
    btc: "BTC",
    solana: "SOLANA",
    ton: "TON",
    xrpl: "XRPL",
    atom: "IBC",
    near: "NEAR",
    aptos: "APTOS",
    egld: "MULTIVERSX",
}
const PUBLIC_KEY_CHAINS = ["xrpl", "ton", "ibc", "atom", "near", "aptos"]

const notVerified = (chain: string) => `${chain} payload signature could not be verified`
const NOT_IN_TIME = "identity proof could not be verified in time"

async function xmTx(hash: string, f: ChainFixture = evmFixture(), signer: ChainFixture = f) {
    return {
        hash,
        status: "pending",
        reference_block: 100,
        blockNumber: 100,
        content: {
            type: "identity",
            from: SENDER,
            from_ed25519_address: SENDER,
            to: SENDER,
            amount: 0,
            timestamp: 1_800_000_000_000,
            transaction_fee: { network_fee: 0, rpc_fee: 0, additional_fee: 0 },
            gcr_edits: [],
            data: [
                "identity",
                {
                    method: "xm_identity_assign",
                    context: "xm",
                    payload: {
                        target_identity: {
                            chain: f.chain,
                            subchain: f.subchain,
                            chainId: 1,
                            isEVM: f.isEVM,
                            targetAddress: f.targetAddress,
                            ...(f.publicKey ? { publicKey: f.publicKey } : {}),
                            signedData: SENDER,
                            signature: await signer.sign(SENDER),
                        },
                    },
                },
            ],
            reference_block: 100,
        },
    } as any
}

const otherEvmSigner = (): ChainFixture => {
    const wallet = new Wallet("0x" + "22".repeat(32))
    return { ...evmFixture(), sign: m => wallet.signMessage(m) }
}

/** An ed25519 key's wallet in the form the SDK's SOLANA class verifies against. */
function solanaFixture(tag = 12): ChainFixture {
    const pair = nacl.sign.keyPair.fromSeed(new Uint8Array(32).fill(tag))
    return {
        chain: "solana",
        subchain: "mainnet",
        isEVM: false,
        targetAddress: bs58.encode(pair.publicKey),
        sign: async m =>
            Buffer.from(nacl.sign.detached(Buffer.from(m, "utf8"), pair.secretKey)).toString("base64"),
    }
}

/** An ed25519 key's erd1 address; the signature is hex, as the SDK's MULTIVERSX class reads it. */
function egldFixture(tag = 14): ChainFixture {
    const pair = nacl.sign.keyPair.fromSeed(new Uint8Array(32).fill(tag))
    return {
        chain: "egld",
        subchain: "mainnet",
        isEVM: false,
        targetAddress: toBech32("erd", pair.publicKey),
        sign: async m =>
            Buffer.from(nacl.sign.detached(Buffer.from(m, "utf8"), pair.secretKey)).toString("hex"),
    }
}

const xrplOwn = xrplFixture()
const xrplOther = xrplFixture()
const atomOwn = await ibcFixture()
const atomOther = await ibcFixture("atom", "cosmos", 10)

/** Each chain's own wallet, and another key of the same chain whose proof for that wallet does not verify. */
const chains: Record<string, { own: () => ChainFixture; other: () => ChainFixture }> = {
    evm: { own: evmFixture, other: otherEvmSigner },
    btc: { own: () => btcFixture(), other: () => btcFixture(8) },
    solana: { own: () => solanaFixture(), other: () => solanaFixture(13) },
    ton: { own: () => tonFixture(), other: () => tonFixture("mainnet", 6) },
    xrpl: { own: () => xrplOwn, other: () => xrplOther },
    atom: { own: () => atomOwn, other: () => atomOther },
    near: { own: () => nearFixture(), other: () => nearFixture(9) },
    aptos: { own: () => aptosFixture(), other: () => aptosFixture(5) },
    egld: { own: () => egldFixture(), other: () => egldFixture(15) },
}
/** The chains a worker verifies (WORKER_XM_CHAINS; ibc runs atom's code). */
const WORKER_CHAINS = ["evm", "btc", "solana", "ton", "xrpl", "atom", "near", "aptos"]

/** What the main-thread check of the chain answers for a proof. */
async function mainThreadVerdict(tx: any): Promise<boolean> {
    const t = tx.content.data[1].payload.target_identity
    if (t.chain === "evm") {
        return verifyMessage(t.signedData, t.signature).toLowerCase() === t.targetAddress.toLowerCase()
    }
    const sdk = await localsdk[SDK_CLASS[t.chain]].create(null)
    const keyOrAddress = PUBLIC_KEY_CHAINS.includes(t.chain) ? t.publicKey : t.targetAddress
    return Boolean(await sdk.verifyMessage(t.signedData, t.signature, keyOrAddress))
}

/** Alternating valid and invalid proofs, `count` distinct hashes; only invalid ones when `invalidOnly`. */
async function mergeOf(chain: string, count: number, prefix = "", invalidOnly = false) {
    const own = await xmTx("0xgood", chains[chain].own())
    const bad = await xmTx("0xbad", chains[chain].own(), chains[chain].other())
    return Array.from({ length: count }, (_, i) => {
        const good = !invalidOnly && i % 2 === 0
        return { ...(good ? own : bad), hash: `0x${good ? "good" : "bad"}-${prefix}${i}` }
    })
}

/** Refusal reasons Mempool.receive logged, by tx hash. */
function refusals(): Map<string, string> {
    const out = new Map<string, string>()
    for (const [line] of logError.mock.calls) {
        const m = /^\[Mempool\.receive\] Rejecting tx (\S+): (.*)$/s.exec(String(line))
        if (m) out.set(m[1], m[2])
    }
    return out
}

/** Longest gap, in ms, between timer ticks while `work` runs. */
async function maxTimerGap(work: () => Promise<unknown>): Promise<number> {
    let last = performance.now()
    let longest = 0
    const beat = setInterval(() => {
        const now = performance.now()
        longest = Math.max(longest, now - last)
        last = now
    }, 5)
    try {
        await work()
    } finally {
        clearInterval(beat)
    }
    return Math.max(longest, performance.now() - last)
}

describe("xm proof signatures in a consensus mempool merge, checked in a worker", () => {
    const pool = TxValidatorPool.getInstance()
    const restores: Array<() => void> = []
    let saved: { forkConfig: any; lastBlockNumber: number; identity: any }

    beforeAll(async () => {
        saved = {
            forkConfig: getSharedState.forkConfig,
            lastBlockNumber: getSharedState.lastBlockNumber,
            identity: getSharedState.identity,
        }
        getSharedState.forkConfig = cloneDefaultForkConfig()
        getSharedState.lastBlockNumber = 100
        getSharedState.identity = { masterSeed: new Uint8Array(128).fill(7) } as never
        // Slot 0 for consensus, two workers on the general lane.
        await pool.start(3)
        ;(Mempool as any).repo = { find: jest.fn(async () => []) }
        const validate = spyOn(pool, "validate").mockImplementation(async (txs: any[]) =>
            txs.map(t => ({ valid: true, hash: t.hash })),
        )
        const filter = spyOn(IdentityManager, "filterConnections").mockResolvedValue({
            success: true,
            message: "ok",
            twitterAccountConnected: true,
        } as any)
        const ids = spyOn(IdentityManager, "getIdentities").mockResolvedValue({} as any)
        restores.push(
            () => validate.mockRestore(),
            () => filter.mockRestore(),
            () => ids.mockRestore(),
        )
    })

    afterAll(async () => {
        while (restores.length) restores.pop()!()
        await pool.stop()
        getSharedState.forkConfig = saved.forkConfig
        getSharedState.lastBlockNumber = saved.lastBlockNumber
        getSharedState.identity = saved.identity
    })

    beforeEach(() => {
        insertedRows = []
        logError.mockClear()
        __resetIdentityProofBudget()
    })

    for (const chain of WORKER_CHAINS) {
        it(`matches the main-thread verdict for ${chain} proofs in a worker without creating an SDK instance on the main thread`, async () => {
            const txs = await mergeOf(chain, 200)
            expect(await mainThreadVerdict(txs[0])).toBe(true)
            expect(await mainThreadVerdict(txs[1])).toBe(false)
            const inWorker = spyOn(pool, "verifyXmSignatureUnlessBusy")
            const created = spyOn(localsdk[SDK_CLASS[chain]], "create")
            try {
                await Mempool.receive(txs, false)
                expect(inWorker).toHaveBeenCalledTimes(200)
                expect(created).not.toHaveBeenCalled()
            } finally {
                inWorker.mockRestore()
                created.mockRestore()
            }
            const goodHashes = txs.filter((_, i) => i % 2 === 0).map(tx => tx.hash)
            expect(insertedRows.map(r => r.hash)).toEqual(goodHashes)
            const refused = refusals()
            expect(refused.size).toBe(100)
            for (const [hash, reason] of refused) {
                expect(hash.startsWith("0xbad-")).toBe(true)
                expect(reason).toBe(notVerified(chain))
            }
        }, 60_000)
    }

    it("verifies a chain left on the main thread (egld) outside the pool, with the same verdicts", async () => {
        const txs = await mergeOf("egld", 2)
        expect(await mainThreadVerdict(txs[0])).toBe(true)
        expect(await mainThreadVerdict(txs[1])).toBe(false)
        const inWorker = spyOn(pool, "verifyXmSignatureUnlessBusy")
        try {
            await Mempool.receive(txs, false)
            expect(inWorker).not.toHaveBeenCalled()
        } finally {
            inWorker.mockRestore()
        }
        expect(insertedRows.map(r => r.hash)).toEqual([txs[0].hash])
        expect(refusals().get(txs[1].hash)).toBe(notVerified("egld"))
    }, 60_000)

    /** Counts egld verifies on the main thread, max in flight, and max started in one event-loop turn. */
    function watchEgldVerifies() {
        const seen = { calls: 0, inFlight: 0, most: 0, perTurn: 0, maxPerTurn: 0 }
        let turnScheduled = false
        const create = localsdk.MULTIVERSX.create.bind(localsdk.MULTIVERSX)
        const spy = spyOn(localsdk.MULTIVERSX, "create").mockImplementation(async (rpc: null) => {
            const chain = await create(rpc)
            const verify = chain.verifyMessage.bind(chain)
            chain.verifyMessage = async (...args: [string, string, string]) => {
                seen.calls++
                seen.most = Math.max(seen.most, ++seen.inFlight)
                seen.maxPerTurn = Math.max(seen.maxPerTurn, ++seen.perTurn)
                if (!turnScheduled) {
                    turnScheduled = true
                    setImmediate(() => {
                        seen.perTurn = 0
                        turnScheduled = false
                    })
                }
                try {
                    await new Promise(resolve => setTimeout(resolve, 1))
                    return await verify(...args)
                } finally {
                    seen.inFlight--
                }
            }
            return chain
        })
        return { seen, restore: () => spy.mockRestore() }
    }

    it(`runs a merge's main-thread xm verifies one at a time, at most ${MAIN_THREAD_XM_VERIFY_MAX}, and refuses the rest as not verified in time`, async () => {
        const txs = await mergeOf("egld", 120)
        const { seen, restore } = watchEgldVerifies()
        try {
            await Mempool.receive(txs, false)
        } finally {
            restore()
        }
        expect(seen.most).toBe(1)
        expect(seen.calls).toBeGreaterThan(0)
        expect(seen.calls).toBeLessThanOrEqual(MAIN_THREAD_XM_VERIFY_MAX)
        const refused = refusals()
        expect(insertedRows.length + refused.size).toBe(txs.length)
        for (const row of insertedRows) expect(String(row.hash).startsWith("0xgood-")).toBe(true)
        let busy = 0
        for (const [hash, reason] of refused) {
            if (reason === NOT_IN_TIME) busy++
            else {
                expect(hash.startsWith("0xbad-")).toBe(true)
                expect(reason).toBe(notVerified("egld"))
            }
        }
        expect(busy).toBe(txs.length - seen.calls)
    }, 60_000)

    it("serializes main-thread xm verifies across concurrent Mempool.receive calls on the shared queue", async () => {
        const batches = await Promise.all([
            mergeOf("egld", 6, "c0-"),
            mergeOf("egld", 6, "c1-"),
            mergeOf("egld", 6, "c2-"),
            mergeOf("egld", 6, "c3-"),
        ])
        const { seen, restore } = watchEgldVerifies()
        let replies: Array<{ success: boolean; mempool: unknown[] }>
        try {
            replies = await Promise.all([
                Mempool.receive(batches[0], true, { mergePeer: "0xpeer-a" }),
                Mempool.receive(batches[1], true, { mergePeer: "0xpeer-b" }),
                Mempool.receive(batches[2], true, { mergePeer: "0xpeer-c" }),
                Mempool.receive(batches[3], false),
            ])
        } finally {
            restore()
        }
        expect(replies.every(r => r.success)).toBe(true)
        expect(seen.calls).toBe(24)
        expect(seen.most).toBe(1)
        expect(seen.maxPerTurn).toBe(1)
        const allTxs = batches.flat()
        const expectedGood = allTxs.filter((_, i) => i % 2 === 0).map(tx => tx.hash).sort()
        expect(insertedRows.map(r => String(r.hash)).sort()).toEqual(expectedGood)
        const refused = refusals()
        expect(refused.size).toBe(12)
        for (const [hash, reason] of refused) {
            expect(hash.startsWith("0xbad-")).toBe(true)
            expect(reason).toBe(notVerified("egld"))
        }
    }, 60_000)

    it("keeps per-source main-thread budgets isolated on the shared queue when one concurrent receive spends its budget", async () => {
        const heavy = await mergeOf("egld", MAIN_THREAD_XM_VERIFY_MAX + 10, "heavy-")
        const sibling = await mergeOf("egld", 4, "sib-")
        const { seen, restore } = watchEgldVerifies()
        try {
            await Promise.all([
                Mempool.receive(heavy, true, { mergePeer: "0xheavy" }),
                Mempool.receive(sibling, true, { mergePeer: "0xsib" }),
            ])
        } finally {
            restore()
        }
        expect(seen.most).toBe(1)
        expect(seen.maxPerTurn).toBe(1)
        const inserted = new Set(insertedRows.map(r => String(r.hash)))
        const refused = refusals()
        for (const [i, tx] of sibling.entries()) {
            if (i % 2 === 0) {
                expect(inserted.has(tx.hash)).toBe(true)
            } else {
                expect(refused.get(tx.hash)).toBe(notVerified("egld"))
            }
        }
        const heavyBusy = heavy.filter(tx => refused.get(tx.hash) === NOT_IN_TIME).length
        expect(heavyBusy).toBeGreaterThanOrEqual(10)
    }, 60_000)

    it("verifies every voted transaction in full on rebuild (egld and worker chains, even past lane/xm caps)", async () => {
        const own = await xmTx("0xrebuild-good", chains.egld.own())
        const bad = await xmTx("0xrebuild-bad", chains.egld.own(), chains.egld.other())
        const validTxs = Array.from({ length: MAIN_THREAD_XM_VERIFY_MAX + 20 }, (_, i) => ({
            ...own,
            hash: `0xrebuild-good-${i}`,
        }))
        const txs = [...validTxs, bad]
        await Mempool.receive(txs, false, { rebuild: true })
        expect(insertedRows.map(r => r.hash)).toEqual(validTxs.map(tx => tx.hash))
        expect(refusals().size).toBe(1)
        expect(refusals().get(bad.hash)).toBe(notVerified("egld"))

        // Worker-chain proofs on rebuild bypass general-lane and XM pending caps (run on consensus lane).
        insertedRows = []
        logError.mockClear()
        const evmGood = await xmTx("0xrebuild-evm-good", chains.evm.own())
        const evmBad = await xmTx("0xrebuild-evm-bad", chains.evm.own(), chains.evm.other())
        const pendingSpy = spyOn(pool as any, "generalLanePending").mockReturnValue(GENERAL_LANE_MAX_PENDING)
        ;(pool as any).xmVerifyPending = XM_VERIFY_MAX_PENDING
        try {
            await Mempool.receive([evmGood, evmBad], false, { rebuild: true })
        } finally {
            pendingSpy.mockRestore()
            ;(pool as any).xmVerifyPending = 0
        }
        expect(insertedRows.map(r => r.hash)).toEqual([evmGood.hash])
        expect(refusals().size).toBe(1)
        expect(refusals().get(evmBad.hash)).toBe(notVerified("evm"))

        // Rebuild batches larger than XM_VERIFY_MAX_PENDING admit every valid worker-chain proof.
        insertedRows = []
        logError.mockClear()
        const total = XM_VERIFY_MAX_PENDING + 200
        const largeBatch = Array.from({ length: total }, (_, i) => ({
            ...evmGood,
            hash: `0xrebuild-evm-batch-${i}`,
        }))
        await Mempool.receive(largeBatch, false, { rebuild: true })
        expect(insertedRows).toHaveLength(total)
        expect(refusals().size).toBe(0)
    }, 60_000)

    it("keeps per-source main-thread budgets separate in mergeMempools and skips unused diff reads", async () => {
        const own = await xmTx("0xsrc-valid", chains.egld.own())
        const bad = await xmTx("0xsrc-bad", chains.egld.own(), chains.egld.other())
        // Peer 1 spends its main-thread egld budget; Peer 2 still admits its own valid tx.
        const peer1Txs = Array.from({ length: MAIN_THREAD_XM_VERIFY_MAX + 10 }, (_, i) => ({
            ...bad,
            hash: `0xsrc1-bad-${i}`,
        }))
        const peer2Valid = { ...own, hash: "0xsrc2-valid" }

        const peerReply = (identity: string, txs: any[]) =>
            ({
                identity,
                connection: { string: `http://${identity}` },
                longCall: jest.fn(async () => ({
                    result: 200,
                    response: { txs, peerlist: [] },
                    require_reply: false,
                    extra: "",
                })),
            }) as any

        const prevRepo = (Mempool as any).repo
        ;(Mempool as any).repo = { find: jest.fn(async () => insertedRows) }
        const getMempoolSpy = spyOn(Mempool, "getMempool")
        const seatSpy = spyOn(Mempool, "startSeatRejudge").mockResolvedValue(new Map())
        const localPeerlistSpy = spyOn(peerlistMerge, "localPeerlistContribution").mockResolvedValue([])
        const contributeSpy = spyOn(peerlistMerge, "contributePeerlist").mockResolvedValue(undefined as any)
        try {
            await mergeMempools(
                [],
                [peerReply("0xpeer1", peer1Txs), peerReply("0xpeer2", [peer2Valid])],
                100,
            )
            expect(insertedRows.map(r => r.hash)).toEqual([peer2Valid.hash])
            expect(refusals().has(peer2Valid.hash)).toBe(false)
            expect(getMempoolSpy).not.toHaveBeenCalled()

            // A second pull where every tx is already pooled (0 unseen) also skips getMempool.
            await mergeMempools([], [peerReply("0xpeer2", [peer2Valid])], 100)
            expect(getMempoolSpy).not.toHaveBeenCalled()

            // Inbound calls (returnDiff = true) still read getMempool when 0 txs are unseen.
            const extra = { ...own, hash: "0xsrc-extra" }
            insertedRows.push(extra)
            const inbound = await Mempool.receive([peer2Valid], true)
            expect(inbound.success).toBe(true)
            expect(getMempoolSpy).toHaveBeenCalledTimes(1)
            expect(inbound.mempool.map((t: any) => t.hash)).toEqual([extra.hash])
        } finally {
            ;(Mempool as any).repo = prevRepo
            getMempoolSpy.mockRestore()
            seatSpy.mockRestore()
            localPeerlistSpy.mockRestore()
            contributeSpy.mockRestore()
        }
    }, 60_000)

    it("rejects queued main-thread xm checks immediately once the budget is spent or the deadline passed without extra setImmediate turns", async () => {
        let immediateCalls = 0
        const origSetImmediate = globalThis.setImmediate
        ;(globalThis as any).setImmediate = ((fn: (...args: any[]) => void, ...args: any[]) => {
            immediateCalls++
            return origSetImmediate(fn, ...args)
        }) as typeof setImmediate
        let verified = 0
        let busy = 0
        try {
            const budgets = createMainThreadXmBudgets()
            await budgets.run(undefined, async () => {
                const calls = Array.from({ length: 200 }, () =>
                    verifyWithinMainThreadBudget(async () => {
                        verified++
                        return true
                    }).catch(err => {
                        if (err instanceof PoolBusyError) busy++
                        else throw err
                    }),
                )
                await Promise.all(calls)
            })
            // A call whose deadline has already passed is rejected without scheduling a turn.
            const expiredBefore = immediateCalls
            await expect(
                budgets.run("0xexpired", () => verifyWithinMainThreadBudget(async () => true), performance.now() - 1),
            ).rejects.toBeInstanceOf(PoolBusyError)
            expect(immediateCalls).toBe(expiredBefore)
        } finally {
            globalThis.setImmediate = origSetImmediate
        }
        expect(verified).toBe(MAIN_THREAD_XM_VERIFY_MAX)
        expect(busy).toBe(200 - MAIN_THREAD_XM_VERIFY_MAX)
        expect(immediateCalls).toBe(MAIN_THREAD_XM_VERIFY_MAX)
    })

    it("leaves single proofs outside a merge (RPC, gossip) unbudgeted and run at once", async () => {
        const txs = await mergeOf("egld", 2 * MAIN_THREAD_XM_VERIFY_MAX)
        const { seen, restore } = watchEgldVerifies()
        let verdicts: Array<{ ok: boolean }>
        try {
            verdicts = await Promise.all(txs.map(tx => admission.checkIdentityAdmission(tx, 30_000, "gossip")))
        } finally {
            restore()
        }
        expect(seen.calls).toBe(txs.length)
        expect(seen.most).toBeGreaterThan(1)
        expect(verdicts.map(v => v.ok)).toEqual(txs.map((_, i) => i % 2 === 0))
    }, 60_000)

    it("refuses a signature ethers cannot read with the text the main-thread check returned", async () => {
        const tx = await xmTx("0xmalformed")
        const target = tx.content.data[1].payload.target_identity
        target.signature = "0x1234"
        let expected = ""
        try {
            verifyMessage(target.signedData, target.signature)
        } catch (error) {
            expected = (error as Error).toString()
        }
        expect(expected).not.toBe("")

        await Mempool.receive([tx], false)

        expect(insertedRows).toEqual([])
        expect(refusals().get("0xmalformed")).toBe(expected)
    }, 60_000)

    const responsiveCases: Array<[string, number, boolean]> = [
        ["evm", 5_000, false],
        ["btc", 2_000, false],
        ...["solana", "ton", "near", "aptos", "egld"].map(c => [c, 2_000, true] as [string, number, boolean]),
    ]
    for (const [chain, count, invalidOnly] of responsiveCases) {
        const what = invalidOnly ? "invalid" : "distinct"
        it(`keeps timers running during a merge of ${count} ${what} ${chain} xm txs, and admits only valid proofs`, async () => {
            const alone = await mergeOf(chain, count, "own-", invalidOnly)
            const skipChecks = spyOn(admission, "checkIdentityAdmission").mockResolvedValue({ ok: true })
            let baseGap: number
            try {
                baseGap = await maxTimerGap(() => Mempool.receive(alone, false))
            } finally {
                skipChecks.mockRestore()
            }
            insertedRows = []
            logError.mockClear()

            const txs = await mergeOf(chain, count, "", invalidOnly)
            const gap = await maxTimerGap(() => Mempool.receive(txs, false))

            expect(gap - baseGap).toBeLessThan(250)
            const inserted = new Set(insertedRows.map(r => String(r.hash)))
            const refused = refusals()
            expect(inserted.size + refused.size).toBe(txs.length)
            if (invalidOnly) expect(inserted.size).toBe(0)
            for (const hash of inserted) expect(hash.startsWith("0xgood-")).toBe(true)
            let busy = 0
            for (const [hash, reason] of refused) {
                if (reason === NOT_IN_TIME) busy++
                else {
                    expect(hash.startsWith("0xbad-")).toBe(true)
                    expect(reason).toBe(notVerified(chain))
                }
            }
            if (WORKER_CHAINS.includes(chain)) {
                expect(busy).toBeLessThanOrEqual(txs.length - XM_VERIFY_MAX_PENDING)
            } else {
                expect(busy).toBeGreaterThanOrEqual(txs.length - MAIN_THREAD_XM_VERIFY_MAX)
            }
        }, 120_000)
    }

    /** Refuses `tx` while `busy` holds, and checks no worker was sent anything. */
    async function refusedAsBusy(tx: any, busy: () => () => void) {
        const posted: unknown[] = []
        const handles = (pool as any).workers as Array<{ worker: { postMessage: (m: unknown) => void } }>
        const spies = handles.map(h => spyOn(h.worker, "postMessage").mockImplementation(m => void posted.push(m)))
        const release = busy()
        try {
            await Mempool.receive([tx], false)
        } finally {
            release()
            spies.forEach(s => s.mockRestore())
        }
        expect(insertedRows).toEqual([])
        expect(refusals().get(tx.hash)).toBe(NOT_IN_TIME)
        expect(posted).toEqual([])
    }

    it("refuses an xm proof as not verified in time while the general lane is full, and sends no worker the request", async () => {
        await refusedAsBusy(await xmTx("0xbusy"), () => {
            const pending = spyOn(pool as any, "generalLanePending").mockReturnValue(GENERAL_LANE_MAX_PENDING)
            return () => pending.mockRestore()
        })
    }, 60_000)

    it("refuses an xm proof as not verified in time while XM_VERIFY_MAX_PENDING checks are in flight, and sends no worker the request", async () => {
        await refusedAsBusy(await xmTx("0xxmcap", btcFixture()), () => {
            ;(pool as any).xmVerifyPending = XM_VERIFY_MAX_PENDING
            return () => void ((pool as any).xmVerifyPending = 0)
        })
    }, 60_000)

    it("refuses an xm proof as not verified in time while the pool is not started", async () => {
        await refusedAsBusy(await xmTx("0xstopped"), () => {
            ;(pool as any).started = false
            return () => void ((pool as any).started = true)
        })
    }, 60_000)

    it("refuses non-string xm proof fields on merge before decoding or worker dispatch", async () => {
        const posted: unknown[] = []
        const handles = (pool as any).workers as Array<{ worker: { postMessage: (m: unknown) => void } }>
        const spies = handles.map(h => spyOn(h.worker, "postMessage").mockImplementation(m => void posted.push(m)))
        try {
            const arrayLike = { length: 1e8 }
            const solanaTx = await xmTx("0xnonstring-sol-sig", solanaFixture())
            solanaTx.content.data[1].payload.target_identity.signature = arrayLike

            const tonTx = await xmTx("0xnonstring-ton-sig", tonFixture())
            tonTx.content.data[1].payload.target_identity.signature = arrayLike

            const tonMsgTx = await xmTx("0xnonstring-ton-msg", tonFixture())
            tonMsgTx.content.data[1].payload.target_identity.signedData = arrayLike

            const tonKeyTx = await xmTx("0xnonstring-ton-key", tonFixture())
            tonKeyTx.content.data[1].payload.target_identity.publicKey = arrayLike

            const evmAddrTx = await xmTx("0xnonstring-evm-addr", evmFixture())
            evmAddrTx.content.data[1].payload.target_identity.targetAddress = arrayLike

            const evmDisplayTx = await xmTx("0xnonstring-evm-display", evmFixture())
            evmDisplayTx.content.data[1].payload.target_identity.displayAddress = arrayLike

            const badChainTx = await xmTx("0xnonstring-chain", evmFixture())
            badChainTx.content.data[1].payload.target_identity.chain = { toString: null }

            const badSubchainTx = await xmTx("0xnonstring-subchain", evmFixture())
            badSubchainTx.content.data[1].payload.target_identity.subchain = { toString: null }

            const cases: Array<[any, string]> = [
                [solanaTx, "signature must be a string"],
                [tonTx, "signature must be a string"],
                [tonMsgTx, "signedData must be a string"],
                [tonKeyTx, "publicKey must be a string"],
                [evmAddrTx, "targetAddress must be a string"],
                [evmDisplayTx, "displayAddress must be a string"],
                [badChainTx, "chain must be a string"],
                [badSubchainTx, "subchain must be a string"],
            ]

            for (const [tx, expectedReason] of cases) {
                const gap = await maxTimerGap(() =>
                    Mempool.receive([tx], false, { mergePeer: "0xpeer-nonstring" }),
                )
                expect(gap).toBeLessThan(100)
                expect(refusals().get(tx.hash)).toBe(expectedReason)
            }
            expect(insertedRows).toEqual([])
            expect(posted).toEqual([])
        } finally {
            spies.forEach(s => s.mockRestore())
        }
    }, 60_000)
})
