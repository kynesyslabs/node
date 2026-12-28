/**
 * Solana read lanes and the global intake budget across intake, merge and
 * released-list seat judgements, with the real Solana read and proof layers
 * and stubbed endpoints.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, jest, mock, spyOn } from "bun:test"
import { Connection, PublicKey } from "@solana/web3.js"
import type { Transaction } from "@kynesyslabs/demosdk/types"

const quietLog = {
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    warning: jest.fn(),
    error: jest.fn(),
    only: jest.fn(),
    custom: jest.fn(),
}
const GATING_ON = { nftValidatorGating: { activationHeight: 0 } }
const sharedState: Record<string, any> = {
    lastBlockNumber: 100,
    referenceBlockRoom: 1,
    publicKeyHex: "self",
    batchSyncTxSize: 1000,
    forkConfig: GATING_ON,
}
const mockBoth = (path: string, factory: () => unknown) => {
    mock.module(`src/${path}`, factory)
    mock.module(`@/${path}`, factory)
}
mockBoth("utilities/logger", () => ({ __esModule: true, default: quietLog }))
mockBoth("utilities/sharedState", () => ({
    __esModule: true,
    default: sharedState,
    getSharedState: sharedState,
}))
mockBoth("features/metrics/MetricsService", () => ({
    getMetricsService: () => ({
        createCounter: () => undefined,
        incrementCounter: () => undefined,
    }),
}))
mockBoth("model/datasource", () => ({
    __esModule: true,
    default: { getInstance: jest.fn() },
}))
mockBoth("libs/consensus/v2/types/secretaryManager", () => ({
    __esModule: true,
    default: class {
        static lastBlockRef = 100
    },
}))

let accountNonces: Record<string, number> = {}
let validatorStatuses: Record<string, any> = {}
let validatorsByMint: Record<string, any> = {}
let activeValidators: unknown[] = []
mockBoth("libs/blockchain/gcr/gcr", () => ({
    __esModule: true,
    default: {
        getAccountNonces: jest.fn(async () => ({ ...accountNonces })),
        getGCRValidatorStatus: jest.fn(async (address: string) => validatorStatuses[address] ?? null),
        getGCRValidatorByMint: jest.fn(async (mint: string) => validatorsByMint[mint] ?? null),
        getGCRValidatorsAtBlock: jest.fn(async () => activeValidators),
    },
}))
mockBoth("libs/blockchain/chain", () => ({
    __esModule: true,
    default: {
        getLastBlockNumber: async () => 100,
        getExistingTransactionHashes: async () => new Set<string>(),
    },
}))

const { Config } = await import("src/config")
const { VALIDATOR_STATUS_ACTIVE } = await import("@/features/staking/constants")
const { setNftAllowlistForTesting } = await import("@/features/staking/nftAllowlist")
const seatAdmission = await import("@/features/staking/seatAdmission")
const {
    SEAT_TXS_JUDGED_PER_BATCH,
    resetSeatAdmissionForTesting,
    seatAdmittedHere,
} = seatAdmission
const { resetSolanaProofCacheForTesting, verifyNftProof } = await import("@/features/staking/solanaProof")
const {
    SOLANA_INTAKE_CONCURRENT_READS,
    SOLANA_MAX_CONCURRENT_READS,
    SOLANA_RPC_TIMEOUT_MS,
    askEverySolana,
    resetSolanaConnectionsForTesting,
    solanaReadLoadForTesting,
} = await import("@/features/staking/solanaRpc")
const { default: Mempool } = await import("src/libs/blockchain/mempool")
const mempoolLimits = await import("src/libs/blockchain/mempoolLimits")
const { rebuildReleasedSet } = await import("./releasedTxSet")
const { resetRoundTxs } = await import("./roundTxs")

const OWNER = "2edqWDWbFkTjkcTb4zzj3PwQBHJeXbFuiAynm4bj46yP"
const HEIGHT = 101
const STAKE_TS = 1_700_000_600_000
const MEMO_PROGRAM = "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr"
const keyOf = (byte: number) => new PublicKey(new Uint8Array(32).fill(byte)).toBase58()
const account = (i: number) => "0x" + i.toString(16).padStart(64, "0")
const keyObj = (s: string) => ({ toBase58: () => s })

function parsedTx(mint: string, validator: string, slot = 100) {
    const holding = [{ mint, owner: OWNER, uiTokenAmount: { amount: "1" } }]
    return {
        slot,
        blockTime: 1_700_000_000,
        meta: { err: null, preTokenBalances: holding, postTokenBalances: holding },
        transaction: {
            message: {
                accountKeys: [{ pubkey: keyObj(OWNER), signer: true }],
                instructions: [{ programId: keyObj(MEMO_PROGRAM), parsed: `demos-validator:${validator}` }],
            },
        },
    }
}

function stakeTx(idx: number) {
    const from = account(idx)
    const mint = keyOf(1 + idx)
    const proofTx = keyOf(100 + idx)
    return {
        hash: `0x${idx.toString(16).padStart(4, "0")}0001`,
        status: "pending",
        reference_block: 100,
        blockNumber: 100,
        content: {
            reference_block: 100,
            type: "validatorStake",
            from,
            from_ed25519_address: from,
            nonce: 1,
            timestamp: STAKE_TS,
            data: [
                "validatorStake",
                {
                    amount: "0",
                    connectionUrl: `https://node-${idx}.example`,
                    nft: { mint, owner: OWNER, proofTx },
                },
            ],
            gcr_edits: [{ type: "nonce", account: from }],
        },
        _mint: mint,
        _proofTx: proofTx,
        _from: from,
    } as any
}

function member(identity: string, serves: any[]) {
    return {
        identity,
        connection: { string: `http://${identity}` },
        call: jest.fn(async (request: any) => {
            const asked: string[] = request.params[0].data.hashes
            const found = serves.filter(t => asked.includes(t.hash))
            return found.length > 0
                ? { result: 200, response: found, require_reply: false, extra: "" }
                : { result: 404, response: [], require_reply: false, extra: "" }
        }),
    } as any
}

const ENV_KEYS = ["VALIDATOR_SOLANA_RPCS", "SOLANA_RPC", "HELIUS_API_KEY"] as const
const savedEnv = Object.fromEntries(ENV_KEYS.map(name => [name, process.env[name]]))

let stubs: Record<string, Record<string, unknown>> = {}
let ownerHolds: Record<string, boolean> = {}
let ownerHooks: Record<string, () => Promise<unknown>> = {}
let txCalls = 0
let ownerCalls = 0
let txLatencyMs = 0

function setHosts(byHost: Record<string, Record<string, unknown>>): void {
    stubs = byHost
    process.env.VALIDATOR_SOLANA_RPCS = Object.keys(byHost)
        .map(h => `https://${h}`)
        .join(",")
    Config.resetInstance()
}

const pool = new Map<string, any>()
const mempool = Mempool as any
const real = {
    getTransactionsByHashes: mempool.getTransactionsByHashes,
    receive: mempool.receive,
    lockedHashes: mempool.lockedHashes,
}

const timers = jest as unknown as {
    advanceTimersByTime(ms: number): void
    advanceTimersByTimeAsync?: (ms: number) => Promise<void>
}

async function tick(ms: number): Promise<void> {
    if (typeof timers.advanceTimersByTimeAsync === "function") {
        await timers.advanceTimersByTimeAsync(ms)
        return
    }
    timers.advanceTimersByTime(ms)
    // Enough turns for one endpoint's whole chain of owner reads to settle
    for (let i = 0; i < 60; i++) await Promise.resolve()
}

beforeAll(() => {
    process.env.SOLANA_RPC = ""
    process.env.HELIUS_API_KEY = ""
    spyOn(Connection.prototype, "getParsedTransaction").mockImplementation(async function (
        this: Connection,
        signature: string,
    ) {
        txCalls++
        if (txLatencyMs > 0) await new Promise<void>(r => setTimeout(r, txLatencyMs))
        const known = stubs[new URL(this.rpcEndpoint).host] ?? {}
        const value = signature in known ? known[signature] : null
        return (typeof value === "function" ? await value() : value) as never
    } as never)
    // No associated account and no owner index here: these cases drive the
    // largest-accounts read, the last one an endpoint is asked
    spyOn(Connection.prototype, "getMultipleParsedAccounts").mockImplementation(
        (async () => ({ context: { slot: 7 }, value: [null, null] })) as never,
    )
    spyOn(Connection.prototype, "getParsedTokenAccountsByOwner").mockImplementation(
        (async () => { throw new Error("not served") }) as never,
    )
    spyOn(Connection.prototype, "getTokenLargestAccounts").mockImplementation(async function (
        this: Connection,
        mint: PublicKey,
    ) {
        ownerCalls++
        const hook = ownerHooks[new URL(this.rpcEndpoint).host]
        if (hook) await hook()
        if (txLatencyMs > 0) await new Promise<void>(r => setTimeout(r, txLatencyMs))
        if (ownerHolds[mint.toBase58()] === false) return { context: { slot: 7 }, value: [] } as never
        return {
            context: { slot: 7 },
            value: [{ address: mint, amount: "1", decimals: 0, uiAmount: 1 }],
        } as never
    } as never)
    spyOn(Connection.prototype, "getParsedAccountInfo").mockImplementation(async function (
        this: Connection,
        address: PublicKey,
    ) {
        return {
            context: { slot: 7 },
            value: {
                data: {
                    program: "spl-token",
                    parsed: {
                        type: "account",
                        info: { mint: address.toBase58(), owner: OWNER, tokenAmount: { amount: "1" } },
                    },
                },
            },
        } as never
    } as never)
})

afterAll(() => {
    for (const name of ENV_KEYS) {
        if (savedEnv[name] === undefined) delete process.env[name]
        else process.env[name] = savedEnv[name]
    }
    Config.resetInstance()
    setNftAllowlistForTesting(null)
})

beforeEach(() => {
    pool.clear()
    stubs = {}
    ownerHolds = {}
    ownerHooks = {}
    txCalls = 0
    ownerCalls = 0
    txLatencyMs = 0
    accountNonces = {}
    validatorStatuses = {}
    validatorsByMint = {}
    activeValidators = []
    resetRoundTxs()
    resetSeatAdmissionForTesting()
    resetSolanaConnectionsForTesting()
    resetSolanaProofCacheForTesting()
    sharedState.forkConfig = GATING_ON
    sharedState.lastBlockNumber = HEIGHT - 1
    mempool.getTransactionsByHashes = async (hashes: string[]) =>
        hashes.filter(h => pool.has(h)).map(h => structuredClone(pool.get(h)))
    mempool.receive = async (txs: any[]) => {
        for (const t of txs) pool.set(t.hash, structuredClone(t))
        return { success: true, mempool: [] }
    }
    mempool.lockedHashes = () => new Set<string>()
})

afterEach(() => {
    mempool.getTransactionsByHashes = real.getTransactionsByHashes
    mempool.receive = real.receive
    mempool.lockedHashes = real.lockedHashes
    mempoolLimits.__resetMempoolLimits()
    jest.useRealTimers()
})

const hang = () => new Promise<never>(() => {})

describe("Solana read lanes for released-list and merge judgements", () => {
    it("judges a released list's seat transactions while intake reads fill their slots", async () => {
        jest.useFakeTimers()
        const s1 = stakeTx(1)
        const s2 = stakeTx(2)
        setNftAllowlistForTesting([s1._mint, s2._mint])
        accountNonces = { [s1._from]: 0, [s2._from]: 0 }
        const answers = {
            [s1._proofTx]: parsedTx(s1._mint, s1._from),
            [s2._proofTx]: parsedTx(s2._mint, s2._from),
        }
        setHosts({ "a.example": answers, "b.example": answers })

        // Order 1: saturate the intake lane first, then judge a released list.
        const intakeFill = Array.from({ length: SOLANA_MAX_CONCURRENT_READS + 8 }, () =>
            askEverySolana("intake-fill", hang).catch(() => {}),
        )
        const takenFirst = await rebuildReleasedSet(HEIGHT, [s1.hash], [member("sec", [s1])])
        expect(takenFirst.txs?.txs.map(t => t.hash)).toEqual([s1.hash])
        expect(takenFirst.untaken).toEqual([])
        await tick(SOLANA_RPC_TIMEOUT_MS)
        await Promise.allSettled(intakeFill)

        // Order 2: start the list judgement first with a brief delay, then flood intake.
        resetRoundTxs()
        resetSeatAdmissionForTesting()
        resetSolanaConnectionsForTesting()
        resetSolanaProofCacheForTesting()
        pool.clear()
        let releaseListProof: () => void = () => {}
        const listProofGate = new Promise<void>(r => (releaseListProof = r))
        setHosts({
            "a.example": {
                [s2._proofTx]: async () => {
                    await listProofGate
                    return parsedTx(s2._mint, s2._from)
                },
            },
            "b.example": { [s2._proofTx]: parsedTx(s2._mint, s2._from) },
        })
        const pendingList = rebuildReleasedSet(HEIGHT, [s2.hash], [member("sec", [s2])])
        for (let i = 0; i < 10; i++) await Promise.resolve()
        const intakeFill2 = Array.from({ length: SOLANA_MAX_CONCURRENT_READS + 8 }, () =>
            askEverySolana("intake-fill-2", hang).catch(() => {}),
        )
        releaseListProof()
        const takenSecond = await pendingList
        expect(takenSecond.txs?.txs.map(t => t.hash)).toEqual([s2.hash])
        expect(takenSecond.untaken).toEqual([])
        await tick(SOLANA_RPC_TIMEOUT_MS)
        await Promise.allSettled(intakeFill2)
    })

    it("takes no read slot count into a list or merge verdict", async () => {
        jest.useFakeTimers()
        const batchA = Array.from({ length: SEAT_TXS_JUDGED_PER_BATCH }, (_, i) => stakeTx(10 + i))
        const batchB = Array.from({ length: SEAT_TXS_JUDGED_PER_BATCH }, (_, i) => stakeTx(40 + i))
        const all = [...batchA, ...batchB]
        setNftAllowlistForTesting(all.map(s => s._mint))
        for (const s of all) accountNonces[s._from] = 0
        const answers = Object.fromEntries(all.map(s => [s._proofTx, parsedTx(s._mint, s._from)]))

        async function runInOrder(first: any[], second: any[]) {
            resetSeatAdmissionForTesting()
            resetSolanaConnectionsForTesting()
            resetSolanaProofCacheForTesting()
            resetRoundTxs()
            pool.clear()
            txLatencyMs = 50
            setHosts({ "a.example": answers, "b.example": answers })
            const judge = (txs: any[]) =>
                mempool.judgeSeatTransactions(txs, seatAdmission.recordSeatVerdict, "pool") as Promise<
                    Array<{ success: boolean } | null>
                >
            const p1 = judge(first)
            const p2 = judge(second)
            // Advance fake timers enough for all waves of reads on pool slots.
            for (let step = 0; step < 30; step++) await tick(50)
            const [v1, v2] = await Promise.all([p1, p2])
            const listRefusals = await Mempool.releasedSeatRefusals(all, HEIGHT)
            return {
                byHash: Object.fromEntries(
                    [...first.map((t, i) => [t.hash, v1[i]?.success]), ...second.map((t, i) => [t.hash, v2[i]?.success])].sort(),
                ),
                listRefusals: [...listRefusals.keys()],
            }
        }

        const orderAB = await runInOrder(batchA, batchB)
        const orderBA = await runInOrder(batchB, batchA)
        expect(orderAB).toEqual(orderBA)
        expect(Object.values(orderAB.byHash).every(Boolean)).toBe(true)
        expect(orderAB.listRefusals).toEqual([])
    })

    it("refuses a released list naming a seat transaction no endpoint returns", async () => {
        const missing = stakeTx(5)
        setNftAllowlistForTesting([missing._mint])
        accountNonces = { [missing._from]: 0 }
        setHosts({ "a.example": {}, "b.example": {} })

        // Fetched before any merge (served at list time).
        const beforeMerge = await rebuildReleasedSet(HEIGHT, [missing.hash], [member("sec", [missing])])
        expect(beforeMerge.txs).toBeNull()
        expect(beforeMerge.untaken).toEqual([missing.hash])
        expect(seatAdmittedHere(missing.hash)).toBe(false)

        // Already pooled (e.g., fetched earlier without local admission).
        resetRoundTxs()
        pool.set(missing.hash, structuredClone(missing))
        const afterMerge = await rebuildReleasedSet(HEIGHT, [missing.hash], [])
        expect(afterMerge.txs).toBeNull()
        expect(afterMerge.untaken).toEqual([missing.hash])
        expect(seatAdmittedHere(missing.hash)).toBe(false)
    })

    it("never consults the intake budget for a merge or a released list", async () => {
        const sMerge = stakeTx(6)
        const sList = stakeTx(7)
        const sGossip = stakeTx(8)
        setNftAllowlistForTesting([sMerge._mint, sList._mint, sGossip._mint])
        accountNonces = { [sMerge._from]: 0, [sList._from]: 0, [sGossip._from]: 0 }
        const answers = {
            [sMerge._proofTx]: parsedTx(sMerge._mint, sMerge._from),
            [sList._proofTx]: parsedTx(sList._mint, sList._from),
            [sGossip._proofTx]: parsedTx(sGossip._mint, sGossip._from),
        }
        setHosts({ "a.example": answers, "b.example": answers })

        // Exhaust the global intake budget.
        const mod = seatAdmission as Record<string, any>
        expect(typeof mod.seatIntakeRefusal).toBe("function")
        const now = Date.now()
        for (let i = 0; i < mod.SEAT_INTAKE_BURST; i++) {
            expect(mod.seatIntakeRefusal(now)).toBeNull()
        }

        // Gossip intake is refused without reading Solana.
        txCalls = 0
        ownerCalls = 0
        expect(await Mempool.gossipSeatRefusal(sGossip)).toBe("seat transaction intake busy")
        expect(txCalls).toBe(0)
        expect(ownerCalls).toBe(0)

        // Merge and released-list judgements still run and admit.
        const mergeVerdicts = await mempool.judgeSeatTransactions([sMerge], seatAdmission.recordSeatVerdict, "pool")
        expect(mergeVerdicts[0]?.success).toBe(true)

        const taken = await rebuildReleasedSet(HEIGHT, [sList.hash], [member("sec", [sList])])
        expect(taken.txs?.txs.map(t => t.hash)).toEqual([sList.hash])
        expect(taken.untaken).toEqual([])
    })

    it("spends gossip intake tokens only on seat txs that read Solana", async () => {
        const sGossip = stakeTx(10)
        const sNoNft = {
            ...stakeTx(11),
            content: {
                ...stakeTx(11).content,
                data: ["validatorStake", { amount: "0", connectionUrl: "https://node.example" }],
            },
        } as unknown as Transaction
        setNftAllowlistForTesting([sGossip._mint])
        const answers = { [sGossip._proofTx]: parsedTx(sGossip._mint, sGossip._from) }
        setHosts({ "a.example": answers, "b.example": answers })

        // Gossiped no-NFT stakes are refused without reading Solana and spend no intake token.
        txCalls = 0
        ownerCalls = 0
        for (let i = 0; i < seatAdmission.SEAT_INTAKE_BURST + 2; i++) {
            expect(await Mempool.gossipSeatRefusal(sNoNft)).toContain("NFT proof is required")
        }
        expect(txCalls).toBe(0)
        expect(ownerCalls).toBe(0)

        // A gossiped stake that reads Solana succeeds and spends exactly one token.
        expect(await Mempool.gossipSeatRefusal(sGossip)).toBeNull()
        expect(txCalls).toBeGreaterThan(0)
        const now = Date.now()
        for (let i = 0; i < seatAdmission.SEAT_INTAKE_BURST - 1; i++) {
            expect(seatAdmission.seatIntakeRefusal(now)).toBeNull()
        }
        expect(seatAdmission.seatIntakeRefusal(now)).toBe(seatAdmission.SEAT_INTAKE_BUSY)
    })

    it("does not join a queued intake read from a list read of the same signature", async () => {
        jest.useFakeTimers()
        const s = stakeTx(9)
        setNftAllowlistForTesting([s._mint])
        accountNonces = { [s._from]: 0 }
        const answers = { [s._proofTx]: parsedTx(s._mint, s._from) }
        setHosts({ "a.example": answers, "b.example": answers })

        // Saturate intake slots with hanging reads so the next intake read queues.
        const fill = Array.from({ length: SOLANA_INTAKE_CONCURRENT_READS }, () =>
            askEverySolana("intake-fill", hang).catch(() => {}),
        )
        // Queue an intake proof read for s._proofTx.
        const queuedIntake = verifyNftProof(
            { mint: s._mint, owner: OWNER, proofTx: s._proofTx },
            s._from,
            STAKE_TS,
        )
        queuedIntake.catch(() => {})
        expect(solanaReadLoadForTesting("intake").running).toBe(SOLANA_INTAKE_CONCURRENT_READS)
        expect(solanaReadLoadForTesting("intake").queued).toBeGreaterThanOrEqual(1)

        // Released-list judgement for the exact same proof finishes immediately on the list lane.
        const refusals = await Mempool.releasedSeatRefusals([s], HEIGHT)
        expect(refusals.size).toBe(0)
        expect(seatAdmittedHere(s.hash)).toBe(true)

        await tick(SOLANA_RPC_TIMEOUT_MS)
        await Promise.allSettled([queuedIntake, ...fill])
    })

    it("does not spend intake tokens on gossip replays of a cached invalid proof", async () => {
        const badBase = stakeTx(12)
        const good = stakeTx(13)
        setNftAllowlistForTesting([badBase._mint, good._mint])
        const badTx = {
            ...parsedTx(badBase._mint, badBase._from),
            transaction: {
                message: {
                    accountKeys: [{ pubkey: keyObj("35MxXW1w6WodorZqZxoZVpXaukNo2n6q2T8zwgamPL3e"), signer: true }],
                    instructions: parsedTx(badBase._mint, badBase._from).transaction.message.instructions,
                },
            },
        }
        const answers = {
            [badBase._proofTx]: badTx,
            [good._proofTx]: parsedTx(good._mint, good._from),
        }
        setHosts({ "a.example": answers, "b.example": answers })

        // First gossip inspects proof and owner in parallel, caching the invalid verdict.
        txCalls = 0
        ownerCalls = 0
        expect(await Mempool.gossipSeatRefusal(badBase)).toContain("proof is not signed by nft.owner")
        expect(txCalls).toBe(2)
        expect(ownerCalls).toBe(2)

        // Replays beyond SEAT_INTAKE_BURST hit held refusal / proofCache: 0 extra Solana reads and 0 intake tokens spent.
        for (let i = 0; i < seatAdmission.SEAT_INTAKE_BURST + 2; i++) {
            const replay = { ...badBase, hash: `0xreplay_${i}` } as unknown as Transaction
            expect(await Mempool.gossipSeatRefusal(replay)).toContain("proof is not signed by nft.owner")
        }
        expect(txCalls).toBe(2)
        expect(ownerCalls).toBe(2)

        // Good gossip stake afterwards is admitted (bucket still has tokens).
        expect(await Mempool.gossipSeatRefusal(good)).toBeNull()
        expect(ownerCalls).toBe(4)
    })

    it("admits a slow gossip stake in parallel within SEAT_JUDGE_TIMEOUT_MS while RPC confirm stays sequential", async () => {
        const { handleStakingTx } = await import("src/libs/network/routines/transactions/handleStakingTx")
        jest.useFakeTimers()
        const s = stakeTx(14)
        const sRpc = stakeTx(15)
        setNftAllowlistForTesting([s._mint, sRpc._mint])
        const answers = {
            [s._proofTx]: parsedTx(s._mint, s._from),
            [sRpc._proofTx]: parsedTx(sRpc._mint, sRpc._from),
        }
        setHosts({ "a.example": answers, "b.example": answers })
        txLatencyMs = 3_500
        try {
            // Gossip runs proof (3.5s) and owner (3.5s) in parallel: 3.5s < SEAT_JUDGE_TIMEOUT_MS (6s).
            const gossipP = Mempool.gossipSeatRefusal(s)
            await tick(0)
            await tick(3_500)
            expect(await gossipP).toBeNull()

            // RPC confirm on the intake lane stays sequential: proof finishes at 3.5s, owner starts only then (7s total).
            ownerCalls = 0
            const rpcP = handleStakingTx(sRpc, { lane: "intake", local: false })
            await tick(0)
            expect(ownerCalls).toBe(0)
            await tick(3_500)
            expect(ownerCalls).toBe(2)
            await tick(3_500)
            expect((await rpcP).success).toBe(true)
        } finally {
            txLatencyMs = 0
        }
    })

    it("admits a gossip stake within SEAT_JUDGE_TIMEOUT_MS when one of three endpoints hangs", async () => {
        await import("src/libs/network/routines/transactions/handleStakingTx")
        jest.useFakeTimers()
        const s = stakeTx(16)
        setNftAllowlistForTesting([s._mint])
        const never = () => new Promise<never>(() => {})
        const answers = { [s._proofTx]: parsedTx(s._mint, s._from) }
        setHosts({
            "a.example": answers,
            "b.example": answers,
            "slow.example": { [s._proofTx]: never },
        })
        ownerHooks["slow.example"] = never

        // Proof and owner both start in parallel on intake and finish at SOLANA_RPC_TIMEOUT_MS (5s)
        // inside SEAT_JUDGE_TIMEOUT_MS (6s), spending 1 intake token total.
        const t0 = Date.now()
        const gossipP = Mempool.gossipSeatRefusal(s)
        await tick(0)
        await tick(SOLANA_RPC_TIMEOUT_MS)
        await tick(seatAdmission.SEAT_JUDGE_TIMEOUT_MS - SOLANA_RPC_TIMEOUT_MS)
        expect(await gossipP).toBeNull()

        for (let i = 0; i < seatAdmission.SEAT_INTAKE_BURST - 1; i++) {
            expect(seatAdmission.seatIntakeRefusal(t0, false)).toBeNull()
        }
        expect(seatAdmission.seatIntakeRefusal(t0, false)).toBe(seatAdmission.SEAT_INTAKE_BUSY)
    })

    it("admits a gossip eviction stake within SEAT_JUDGE_TIMEOUT_MS when one of three endpoints hangs", async () => {
        await import("src/libs/network/routines/transactions/handleStakingTx")
        jest.useFakeTimers()
        const oldHolder = account(17)
        const oldProofTx = keyOf(190)
        const s = stakeTx(18)
        setNftAllowlistForTesting([s._mint])
        validatorsByMint[s._mint] = {
            address: oldHolder,
            nft_mint: s._mint,
            nft_owner: OWNER,
            nft_proof_tx: oldProofTx,
        }
        const never = () => new Promise<never>(() => {})
        const answers = {
            [oldProofTx]: parsedTx(s._mint, oldHolder, 100),
            [s._proofTx]: parsedTx(s._mint, s._from, 150),
        }
        setHosts({
            "a.example": answers,
            "b.example": answers,
            "slow.example": { [oldProofTx]: never, [s._proofTx]: never },
        })
        ownerHooks["slow.example"] = never

        // Proof, owner, and recorded seat proof all run in parallel on intake (3 slots) and finish at
        // SOLANA_RPC_TIMEOUT_MS (5s) inside SEAT_JUDGE_TIMEOUT_MS (6s), spending 1 intake token total.
        const t0 = Date.now()
        const gossipP = Mempool.gossipSeatRefusal(s)
        await tick(0)
        expect(solanaReadLoadForTesting("intake")).toEqual({ running: 3, queued: 0 })
        await tick(SOLANA_RPC_TIMEOUT_MS)
        await tick(seatAdmission.SEAT_JUDGE_TIMEOUT_MS - SOLANA_RPC_TIMEOUT_MS)
        expect(await gossipP).toBeNull()

        for (let i = 0; i < seatAdmission.SEAT_INTAKE_BURST - 1; i++) {
            expect(seatAdmission.seatIntakeRefusal(t0, false)).toBeNull()
        }
        expect(seatAdmission.seatIntakeRefusal(t0, false)).toBe(seatAdmission.SEAT_INTAKE_BUSY)
    })

    function challengeTx(idx: number, target: string, proofTx: string, evidenceTx: string) {
        const from = account(idx)
        return {
            hash: `0xc${idx.toString(16).padStart(4, "0")}01`,
            status: "pending",
            reference_block: 100,
            blockNumber: 100,
            content: {
                reference_block: 100,
                type: "validatorChallenge",
                from,
                from_ed25519_address: from,
                nonce: 1,
                timestamp: STAKE_TS,
                data: ["validatorChallenge", { validator: target, proofTx, evidenceTx }],
                gcr_edits: [{ type: "nonce", account: from }],
            },
        } as any
    }

    it("does not spend intake tokens on 5 gossip replays of a refused challenge", async () => {
        const target = account(20)
        const targetMint = keyOf(21)
        const targetProofTx = keyOf(201)
        const badEvidenceTx = keyOf(202)
        const good = stakeTx(22)
        setNftAllowlistForTesting([targetMint, good._mint])
        validatorStatuses[target] = {
            address: target,
            status: VALIDATOR_STATUS_ACTIVE,
            nft_mint: targetMint,
            nft_owner: OWNER,
            nft_proof_tx: targetProofTx,
        }
        activeValidators = [{}, {}, {}, {}]
        sharedState.shardSize = 4
        const failedEvidence = {
            ...parsedTx(targetMint, target, 105),
            meta: {
                err: { InstructionError: [0, "Custom"] },
                preTokenBalances: [{ mint: targetMint, owner: OWNER, uiTokenAmount: { amount: "1" } }],
                postTokenBalances: [],
            },
        }
        const answers = {
            [targetProofTx]: parsedTx(targetMint, target, 100),
            [badEvidenceTx]: failedEvidence,
            [good._proofTx]: parsedTx(good._mint, good._from),
        }
        setHosts({ "a.example": answers, "b.example": answers })

        const challenge = challengeTx(23, target, targetProofTx, badEvidenceTx)
        expect(await Mempool.gossipSeatRefusal(challenge)).toBe(
            "Challenge evidence rejected: evidence transaction failed on Solana",
        )
        const txCallsAfterFirst = txCalls
        expect(txCallsAfterFirst).toBe(4)

        for (let i = 0; i < 5; i++) {
            const replay = { ...challenge, hash: `0xchallenge_replay_${i}` } as unknown as Transaction
            expect(await Mempool.gossipSeatRefusal(replay)).toBe(
                "Challenge evidence rejected: evidence transaction failed on Solana",
            )
        }
        expect(txCalls).toBe(txCallsAfterFirst)

        const { handleStakingTx } = await import("src/libs/network/routines/transactions/handleStakingTx")
        const confirm = await handleStakingTx(good, { lane: "intake", local: false })
        expect(confirm.success).toBe(true)
        expect(confirm.busy).toBeUndefined()
    })

    it("does not spend intake tokens on 5 gossip replays of an owner-lost stake", async () => {
        const lost = stakeTx(24)
        const good = stakeTx(25)
        setNftAllowlistForTesting([lost._mint, good._mint])
        ownerHolds[lost._mint] = false
        const answers = {
            [lost._proofTx]: parsedTx(lost._mint, lost._from),
            [good._proofTx]: parsedTx(good._mint, good._from),
        }
        setHosts({ "a.example": answers, "b.example": answers })

        expect(await Mempool.gossipSeatRefusal(lost)).toBe(
            "NFT ownership rejected: nft.owner no longer holds the NFT",
        )
        expect(txCalls).toBe(2)
        expect(ownerCalls).toBe(2)

        for (let i = 0; i < 5; i++) {
            const replay = { ...lost, hash: `0xlost_replay_${i}` } as unknown as Transaction
            expect(await Mempool.gossipSeatRefusal(replay)).toBe(
                "NFT ownership rejected: nft.owner no longer holds the NFT",
            )
        }
        expect(txCalls).toBe(2)
        expect(ownerCalls).toBe(2)

        const { handleStakingTx } = await import("src/libs/network/routines/transactions/handleStakingTx")
        const confirm = await handleStakingTx(good, { lane: "intake", local: false })
        expect(confirm.success).toBe(true)
        expect(confirm.busy).toBeUndefined()
    })

    it("does not spend intake tokens on 5 gossip replays of an unknown proof", async () => {
        const unknown = stakeTx(26)
        const good = stakeTx(27)
        setNftAllowlistForTesting([unknown._mint, good._mint])
        const answers = {
            [good._proofTx]: parsedTx(good._mint, good._from),
        }
        setHosts({ "a.example": answers, "b.example": answers })

        expect(await Mempool.gossipSeatRefusal(unknown)).toContain("not found with a block time")
        expect(txCalls).toBe(2)
        expect(ownerCalls).toBe(2)

        for (let i = 0; i < 5; i++) {
            const replay = { ...unknown, hash: `0xunknown_replay_${i}` } as unknown as Transaction
            expect(await Mempool.gossipSeatRefusal(replay)).toContain("not found with a block time")
        }
        expect(txCalls).toBe(2)
        expect(ownerCalls).toBe(2)

        const { handleStakingTx } = await import("src/libs/network/routines/transactions/handleStakingTx")
        const confirm = await handleStakingTx(good, { lane: "intake", local: false })
        expect(confirm.success).toBe(true)
        expect(confirm.busy).toBeUndefined()
    })
})
