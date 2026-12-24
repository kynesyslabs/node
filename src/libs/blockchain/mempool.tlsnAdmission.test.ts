/**
 * TLSNotary admission checks under `tlsnVerified` across gossip intake,
 * consensus mempool merge, pool rebuilds, direct pool insert, and block
 * presentation budget grants.
 */

import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test"
import { TLSNotaryService } from "@kynesyslabs/demosdk/tlsnotary/service"
import type { Transaction, ValidityData } from "@kynesyslabs/demosdk/types"

import { installPoolStorageMocks, installPoolValidationMocks } from "./mempool.fixtures"
import { mockLogger } from "./testSupport/mockMempoolDeps"
import { OS, SENDER, chainIs, demos, onTheWire } from "./validation/editBinding.fixtures"
import { notaryKeyHex, tlsnVerifiedPayload } from "./testSupport/tlsnVerifiedFixtures"

const inserted = installPoolStorageMocks()
mockLogger("src/utilities/logger")
installPoolValidationMocks()

const accountBalances = new Map<string, bigint>()
mock.module("src/libs/blockchain/gcr/gcr", () => ({
    __esModule: true,
    default: {
        getAccountBalance: async (address: string) => accountBalances.get(address.toLowerCase()) ?? 0n,
        getAccountBalanceOrThrow: async (address: string) => accountBalances.get(address.toLowerCase()) ?? 0n,
        getAccountBalancesOrThrow: async (addresses: string[]) =>
            new Map(addresses.map(address => [address, accountBalances.get(address.toLowerCase()) ?? 0n])),
        getAccountNonce: async () => 7,
    },
}))

const REF_BLOCK_TIME = 1_780_000_000
const tlsnChain = {
    requests: new Map<string, Record<string, unknown>>(),
    attestations: new Set<string>(),
    blockTimes: new Map<number, number>([[100, REF_BLOCK_TIME]]),
    tipTimeSec: REF_BLOCK_TIME,
    onFindRequest: null as (() => Promise<void>) | null,
}
const tlsnChainMocks = () => ({
    findTlsnRequest: async (hash: string) => {
        if (tlsnChain.onFindRequest) await tlsnChain.onFindRequest()
        return tlsnChain.requests.get(hash) ?? null
    },
    findTlsnAttestation: async (id: string) =>
        tlsnChain.attestations.has(id) ? { tokenId: "ee".repeat(32), attestationId: id } : null,
    findTlsnLinkedToken: async () => null,
    findTlsnRequestTx: async () => null,
    findTlsnLinkHits: async () => ({ userIdLinked: false, attestationUsed: false }),
    tipBlockTimestampSec: async () => tlsnChain.tipTimeSec,
    blockTimestampSec: async (height: number) => tlsnChain.blockTimes.get(height) ?? null,
})
mock.module("@/libs/tlsnotary/tlsnChainReads", tlsnChainMocks)
mock.module("src/libs/tlsnotary/tlsnChainReads", tlsnChainMocks)

const { getSharedState } = await import("@/utilities/sharedState")
const { TLSN_BROADCAST_CHECKS_AT_ONCE, TLSN_PRESENTATION_CHECKS_PER_BLOCK } = await import("@/utilities/constants")
const { cloneDefaultForkConfig } = await import("@/forks/forkConfig")
const { setPresentationVerifierForTests } = await import("@/libs/tlsnotary/presentationGate")
const { TLSN_VERIFY_WASM_SHA256 } = await import("@/libs/tlsnotary/wasmVerifier")
const {
    __resetTlsnMergeChecks,
    TLSN_MERGE_REPLY_SOURCE_REFUSED_LIMIT,
    grantPresentationChecks,
    tlsnMergeRefusal,
} = await import("@/libs/blockchain/gcr/tlsnTransitions")
const { default: Mempool } = await import("./mempool")

const TOKEN_ID = "ab".repeat(32)
const NOTARY_KEY = notaryKeyHex(0x11)
const GOOD_HEX = "aa".repeat(16)
const BAD_HEX = "bb".repeat(16)
const ATTESTATION_ID = "cc".repeat(32)

const validProofJson = (hex = GOOD_HEX) =>
    JSON.stringify({ version: "0.1.0-alpha.12", data: hex, meta: {} })

function pendingToken(
    tokenId = TOKEN_ID,
    overrides: Partial<Record<string, unknown>> = {},
): Record<string, unknown> {
    return {
        tokenId,
        owner: SENDER,
        domain: "api.github.com",
        status: "pending",
        requestHeight: 90,
        expiresAtHeight: 590,
        ...overrides,
    }
}

function tlsnService() {
    demos.connected = true
    return new TLSNotaryService(demos) as any
}

async function tlsnRequest(url: unknown, nonce = 8): Promise<Transaction> {
    return onTheWire(await tlsnService().createTlsnRequestTransaction(url, nonce))
}

async function tlsnStore(
    tokenId: unknown,
    proof: unknown,
    storageType: unknown = "onchain",
    nonce = 9,
): Promise<Transaction> {
    return onTheWire(
        await tlsnService().createTlsnStoreTransaction(tokenId, proof, storageType, 2n * OS, nonce),
    )
}

const validity = (tx: Transaction, publisher?: string): ValidityData =>
    ({
        data: { valid: true, transaction: tx, reference_block: 100 },
        ...(publisher ? { rpc_public_key: { data: publisher } } : {}),
    }) as unknown as ValidityData
const row = (tx: Transaction, refBlock = 100) =>
    ({ ...tx, reference_block: refBlock, blockNumber: refBlock, status: "pending" }) as unknown as Transaction

const pool = Mempool as any
const original = {
    repo: pool.repo,
    addWithLock: pool.addTransactionWithLock,
    exists: pool.checkTransactionByHash,
    dateNow: Date.now,
}
const lockedAdds: string[] = []
let savedForkConfig: any
let savedLastBlockNumber: number
let verifierCalls = 0
let attestedTimeOverride: number | null = null
let serverNameOverride = "api.github.com"

function enableTlsnVerified(active = true): void {
    chainIs(true, 0)
    getSharedState.lastBlockNumber = 100
    const forks = getSharedState.forkConfig as any
    forks.tlsnDisabled = { ...forks.tlsnDisabled, activationHeight: null }
    forks.tlsnVerified = active
        ? { ...forks.tlsnVerified, activationHeight: 0, ...tlsnVerifiedPayload() }
        : { ...cloneDefaultForkConfig().tlsnVerified, activationHeight: null }
    forks.tlsnProofBudget = { ...forks.tlsnProofBudget, activationHeight: 0 }
    forks.tlsnRefusalAccounting = { ...forks.tlsnRefusalAccounting, activationHeight: active ? 0 : null }
    forks.mempoolBalanceCheck = { ...forks.mempoolBalanceCheck, activationHeight: null }
}

function installTestVerifier(): void {
    setPresentationVerifierForTests({
        wasmSha256: TLSN_VERIFY_WASM_SHA256,
        verify: (bytes, onRefusal) => {
            verifierCalls++
            const hex = Buffer.from(bytes).toString("hex")
            if (hex === BAD_HEX) {
                onRefusal("bad presentation bytes")
                return { ok: false }
            }
            const tokenId = hex.length === 64 ? hex : TOKEN_ID
            const sent = Buffer.from(
                `GET /user HTTP/1.1\r\nHost: ${serverNameOverride}\r\nX-Demos-Bind: demos-tlsn:v1:store:${SENDER}:${tokenId}\r\n\r\n`,
                "utf8",
            )
            const recv = Buffer.from("HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok", "utf8")
            return {
                ok: true,
                raw: "",
                out: {
                    ok: true,
                    attestationId: hex === GOOD_HEX ? ATTESTATION_ID : hex.padEnd(64, "0").slice(0, 64),
                    attestationVersionIsCurrent: true,
                    signatureAlg: "secp256k1",
                    serverName: serverNameOverride,
                    time: attestedTimeOverride ?? REF_BLOCK_TIME,
                    tlsVersion: "1.2",
                    transcriptLength: { sent: sent.length, received: recv.length },
                    verifyingKey: { alg: "k256", hex: NOTARY_KEY },
                    sent: sent.toString("hex"),
                    sentAuthed: [[0, sent.length]],
                    recv: recv.toString("hex"),
                    recvAuthed: [[0, recv.length]],
                    extensions: 0,
                },
            }
        },
    })
}

beforeEach(() => {
    savedForkConfig = getSharedState.forkConfig
    savedLastBlockNumber = getSharedState.lastBlockNumber
    Date.now = original.dateNow
    inserted.length = 0
    lockedAdds.length = 0
    verifierCalls = 0
    attestedTimeOverride = null
    serverNameOverride = "api.github.com"
    accountBalances.clear()
    accountBalances.set(SENDER.toLowerCase(), 1_000n * OS)
    tlsnChain.requests.clear()
    tlsnChain.requests.set(TOKEN_ID, pendingToken())
    tlsnChain.attestations.clear()
    tlsnChain.blockTimes.clear()
    tlsnChain.blockTimes.set(100, REF_BLOCK_TIME)
    tlsnChain.tipTimeSec = REF_BLOCK_TIME
    __resetTlsnMergeChecks()
    pool.repo = { find: async () => [], query: async () => [] }
    pool.addTransactionWithLock = async (tx: Transaction) => (
        lockedAdds.push(tx.hash),
        { confirmationBlock: 101 }
    )
    enableTlsnVerified(true)
    installTestVerifier()
})

afterEach(() => {
    Date.now = original.dateNow
    getSharedState.forkConfig = savedForkConfig
    getSharedState.lastBlockNumber = savedLastBlockNumber
    pool.repo = original.repo
    pool.addTransactionWithLock = original.addWithLock
    pool.checkTransactionByHash = original.exists
    setPresentationVerifierForTests(null)
    __resetTlsnMergeChecks()
})

describe("Mempool.ingestGossiped under tlsnVerified", () => {
    it("refuses a tlsn_request without an https host before storage", async () => {
        const badUrl = await tlsnRequest("x".repeat(4096), 8)
        const httpUrl = await tlsnRequest("http://api.github.com/user", 9)

        for (const tx of [badUrl, httpUrl]) {
            const out = await Mempool.ingestGossiped(validity(tx))
            expect(out.accepted).toBe(false)
            expect(out.reason).toContain("tlsn_request needs an https URL with a host")
        }
        expect(lockedAdds).toEqual([])
    })

    it("refuses a tlsn_store with invalid arguments or unverified presentation before storage", async () => {
        const badToken = await tlsnStore("bad", validProofJson(), "onchain", 10)
        const badStorage = await tlsnStore(TOKEN_ID, validProofJson(), "ipfs", 11)
        const badJson = await tlsnStore(TOKEN_ID, "not-json", "onchain", 12)
        const badProof = await tlsnStore(TOKEN_ID, validProofJson(BAD_HEX), "onchain", 13)

        for (const tx of [badToken, badStorage, badJson, badProof]) {
            const out = await Mempool.ingestGossiped(validity(tx))
            expect(out.accepted).toBe(false)
        }
        expect(lockedAdds).toEqual([])
    })

    it("refuses a well-formed tlsn_store whose token is missing, used, expired, wrong owner, wrong domain, or duplicate attestation", async () => {
        attestedTimeOverride = Math.floor(Date.now() / 1000)

        // Missing token: refused before invoking verifier.
        tlsnChain.requests.clear()
        const missing = await tlsnStore(TOKEN_ID, validProofJson(), "onchain", 101)
        expect((await Mempool.ingestGossiped(validity(missing))).accepted).toBe(false)
        expect(verifierCalls).toBe(0)

        // Already-used token: refused before invoking verifier.
        tlsnChain.requests.set(TOKEN_ID, pendingToken(TOKEN_ID, { status: "stored" }))
        const used = await tlsnStore(TOKEN_ID, validProofJson(), "onchain", 102)
        expect((await Mempool.ingestGossiped(validity(used))).accepted).toBe(false)
        expect(verifierCalls).toBe(0)

        // Expired token: refused before invoking verifier.
        tlsnChain.requests.set(TOKEN_ID, pendingToken(TOKEN_ID, { expiresAtHeight: 100 }))
        const expired = await tlsnStore(TOKEN_ID, validProofJson(), "onchain", 103)
        expect((await Mempool.ingestGossiped(validity(expired))).accepted).toBe(false)
        expect(verifierCalls).toBe(0)

        // Wrong owner: refused before invoking verifier.
        tlsnChain.requests.set(TOKEN_ID, pendingToken(TOKEN_ID, { owner: "0x" + "99".repeat(32) }))
        const wrongOwner = await tlsnStore(TOKEN_ID, validProofJson(), "onchain", 104)
        expect((await Mempool.ingestGossiped(validity(wrongOwner))).accepted).toBe(false)
        expect(verifierCalls).toBe(0)

        // Wrong domain: refused after verify before storage.
        tlsnChain.requests.set(TOKEN_ID, pendingToken(TOKEN_ID, { domain: "other.example.com" }))
        const wrongDomain = await tlsnStore(TOKEN_ID, validProofJson(), "onchain", 105)
        const domainOut = await Mempool.ingestGossiped(validity(wrongDomain))
        expect(domainOut.accepted).toBe(false)
        expect(domainOut.reason).toContain("DOMAIN_MISMATCH")

        // Duplicate attestationId: refused before storage.
        tlsnChain.requests.set(TOKEN_ID, pendingToken(TOKEN_ID))
        tlsnChain.attestations.add(ATTESTATION_ID)
        const dupAtt = await tlsnStore(TOKEN_ID, validProofJson(), "onchain", 106)
        const dupOut = await Mempool.ingestGossiped(validity(dupAtt))
        expect(dupOut.accepted).toBe(false)
        expect(dupOut.reason).toContain("already stored")
        expect(lockedAdds).toEqual([])
    })

    it("admits a valid tlsn_request and a valid tlsn_store", async () => {
        attestedTimeOverride = Math.floor(Date.now() / 1000)
        const req = await tlsnRequest("https://api.github.com/user", 14)
        const st = await tlsnStore(TOKEN_ID, validProofJson(), "onchain", 15)

        expect(await Mempool.ingestGossiped(validity(req))).toMatchObject({ accepted: true })
        expect(await Mempool.ingestGossiped(validity(st))).toMatchObject({ accepted: true })
        expect(lockedAdds).toEqual([req.hash, st.hash])
    })

    it("keeps pre-fork behavior when tlsnVerified is dormant", async () => {
        enableTlsnVerified(false)
        const req = await tlsnRequest("http://example.com", 16)
        expect(await Mempool.ingestGossiped(validity(req))).toMatchObject({ accepted: true })
    })

    it("rejects unfunded gossiped tlsn_store before invoking the verifier under mempoolBalanceCheck", async () => {
        attestedTimeOverride = Math.floor(Date.now() / 1000)
        getSharedState.forkConfig.mempoolBalanceCheck = {
            ...getSharedState.forkConfig.mempoolBalanceCheck,
            activationHeight: 0,
        }
        accountBalances.set(SENDER.toLowerCase(), 0n)
        const unfunded = await tlsnStore(TOKEN_ID, validProofJson(), "onchain", 17)
        const out = await Mempool.ingestGossiped(validity(unfunded, "0x" + "11".repeat(32)))
        expect(out.accepted).toBe(false)
        expect(out.reason).toContain("fee payer balance")
        expect(verifierCalls).toBe(0)
        expect(lockedAdds).toEqual([])

        // Once funded, the same store verifies and enters the pool.
        accountBalances.set(SENDER.toLowerCase(), 10n * OS)
        expect(await Mempool.ingestGossiped(validity(unfunded, "0x" + "11".repeat(32)))).toMatchObject({
            accepted: true,
        })
        expect(verifierCalls).toBe(1)
    })

    it("bounds concurrent gossiped tlsn_store checks to TLSN_BROADCAST_CHECKS_AT_ONCE", async () => {
        attestedTimeOverride = Math.floor(Date.now() / 1000)
        const txs: Transaction[] = []
        for (let i = 0; i < 6; i++) {
            const tokenId = (0xc0 + i).toString(16).padStart(2, "0").repeat(32)
            tlsnChain.requests.set(tokenId, pendingToken(tokenId))
            txs.push(await tlsnStore(tokenId, validProofJson(tokenId), "onchain", 200 + i))
        }
        let releaseGate!: () => void
        const gate = new Promise<void>(resolve => {
            releaseGate = resolve
        })
        let resolveSlotsFilled!: () => void
        const slotsFilled = new Promise<void>(resolve => {
            resolveSlotsFilled = resolve
        })
        let entered = 0
        tlsnChain.onFindRequest = async () => {
            entered++
            if (entered === TLSN_BROADCAST_CHECKS_AT_ONCE) resolveSlotsFilled()
            await gate
        }
        try {
            const pending = txs.map((tx, i) =>
                Mempool.ingestGossiped(validity(tx, "0x" + (0x20 + i).toString(16).padStart(2, "0").repeat(32))),
            )
            await slotsFilled
            await new Promise<void>(resolve => setImmediate(resolve))
            expect(entered).toBe(TLSN_BROADCAST_CHECKS_AT_ONCE)
            releaseGate()
            const results = await Promise.all(pending)
            const accepted = results.filter(r => r.accepted)
            const busy = results.filter(r => !r.accepted && r.reason?.includes("checking other TLSNotary presentations"))
            expect(accepted).toHaveLength(TLSN_BROADCAST_CHECKS_AT_ONCE)
            expect(busy).toHaveLength(txs.length - TLSN_BROADCAST_CHECKS_AT_ONCE)
            expect(verifierCalls).toBe(TLSN_BROADCAST_CHECKS_AT_ONCE)
        } finally {
            tlsnChain.onFindRequest = null
        }
    })

    it("rate-limits gossiped tlsn_store verification per publisher without permanently caching excess txs", async () => {
        attestedTimeOverride = Math.floor(Date.now() / 1000)
        const publisher = "0x" + "aa".repeat(32)
        const otherPublisher = "0x" + "bb".repeat(32)
        const txs: Transaction[] = []
        for (let i = 0; i < 6; i++) {
            const tokenId = (0xd0 + i).toString(16).padStart(2, "0").repeat(32)
            tlsnChain.requests.set(tokenId, pendingToken(tokenId))
            txs.push(await tlsnStore(tokenId, validProofJson(tokenId), "onchain", 220 + i))
        }
        const results = []
        for (const tx of txs) {
            results.push(await Mempool.ingestGossiped(validity(tx, publisher)))
        }
        // One publisher gets burst/share = 8/4 = 2 fresh checks before refill.
        expect(results.filter(r => r.accepted)).toHaveLength(2)
        expect(results.filter(r => r.reason?.includes("gossip verification rate limit reached"))).toHaveLength(4)
        expect(verifierCalls).toBe(2)

        // A second distinct publisher still gets its own share while global tokens remain.
        const otherToken = "e1".repeat(32)
        tlsnChain.requests.set(otherToken, pendingToken(otherToken))
        const otherTx = await tlsnStore(otherToken, validProofJson(otherToken), "onchain", 230)
        expect(await Mempool.ingestGossiped(validity(otherTx, otherPublisher))).toMatchObject({ accepted: true })

        // Excess txs from the first publisher were not permanently cached as refused and still merge.
        inserted.length = 0
        await Mempool.receive([row(txs[2])], false)
        expect(inserted.map(r => r.hash)).toEqual([txs[2].hash])
    })
})

describe("Mempool.receive under tlsnVerified", () => {
    it("drops invalid tlsn_request and tlsn_store transactions while admitting valid ones", async () => {
        const badReq = await tlsnRequest("x".repeat(4096), 20)
        const badStoreToken = await tlsnStore("bad", "x".repeat(4096), "onchain", 21)
        const badStoreStorage = await tlsnStore(TOKEN_ID, validProofJson(), "ipfs", 22)
        const badStoreProof = await tlsnStore(TOKEN_ID, validProofJson(BAD_HEX), "onchain", 23)
        const goodReq = await tlsnRequest("https://api.github.com/user", 24)
        const goodStore = await tlsnStore(TOKEN_ID, validProofJson(), "onchain", 25)

        await Mempool.receive(
            [
                row(badReq),
                row(badStoreToken),
                row(badStoreStorage),
                row(badStoreProof),
                row(goodReq),
                row(goodStore),
            ],
            false,
        )

        expect(inserted.map(r => r.hash)).toEqual([goodReq.hash, goodStore.hash])
    })

    it("judges merge staleness at the tip rather than reference_block or local wall clock, handles block gaps, and does not cache future refusals", async () => {
        // Fresh at tip 100 (3599s before tipTimeSec).
        attestedTimeOverride = REF_BLOCK_TIME - 3599
        const edgeFresh = await tlsnStore(TOKEN_ID, validProofJson(), "onchain", 40)

        // Differing local wall clocks still pool the same store.
        for (const wallClockSec of [REF_BLOCK_TIME + 3599, REF_BLOCK_TIME + 7200, REF_BLOCK_TIME - 10_000]) {
            __resetTlsnMergeChecks()
            inserted.length = 0
            Date.now = () => wallClockSec * 1000
            await Mempool.receive([row(edgeFresh, 100)], false)
            expect(inserted.map(r => r.hash)).toEqual([edgeFresh.hash])
        }

        // Cross-height rebuild: tip advances to 101 while tx.reference_block is still 100; rebuild defers freshness to block apply.
        __resetTlsnMergeChecks()
        inserted.length = 0
        getSharedState.lastBlockNumber = 101
        tlsnChain.tipTimeSec = REF_BLOCK_TIME + 10
        Date.now = () => (REF_BLOCK_TIME + 7200) * 1000
        await Mempool.receive([row(edgeFresh, 100)], false, { rebuild: true })
        expect(inserted.map(r => r.hash)).toEqual([edgeFresh.hash])

        // Valid older reference_block (block 91 is 63s before tip 100): fresh at tip 100 is admitted on merge and rebuild.
        __resetTlsnMergeChecks()
        inserted.length = 0
        getSharedState.lastBlockNumber = 100
        tlsnChain.tipTimeSec = REF_BLOCK_TIME + 700
        tlsnChain.blockTimes.set(91, REF_BLOCK_TIME + 637)
        attestedTimeOverride = REF_BLOCK_TIME + 700
        Date.now = () => (REF_BLOCK_TIME + 700) * 1000
        const olderRefFresh = await tlsnStore(TOKEN_ID, validProofJson(), "onchain", 42)
        await Mempool.receive([row(olderRefFresh, 91)], false)
        expect(inserted.map(r => r.hash)).toEqual([olderRefFresh.hash])
        __resetTlsnMergeChecks()
        inserted.length = 0
        await Mempool.receive([row(olderRefFresh, 91)], false, { rebuild: true })
        expect(inserted.map(r => r.hash)).toEqual([olderRefFresh.hash])

        // Mirror staleness case: stale at tip 100 (3650s old) is rejected on merge even when reference_block 91 is 63s older.
        __resetTlsnMergeChecks()
        inserted.length = 0
        attestedTimeOverride = REF_BLOCK_TIME + 700 - 3650
        const olderRefStale = await tlsnStore(TOKEN_ID, validProofJson(), "onchain", 43)
        await Mempool.receive([row(olderRefStale, 91)], false)
        expect(inserted).toEqual([])

        // >60s block gap with reference_block = tip: fresh store attested at current wall clock is admitted on merge and rebuild.
        __resetTlsnMergeChecks()
        inserted.length = 0
        tlsnChain.tipTimeSec = REF_BLOCK_TIME
        attestedTimeOverride = REF_BLOCK_TIME + 65
        Date.now = () => (REF_BLOCK_TIME + 65) * 1000
        const gapFresh = await tlsnStore(TOKEN_ID, validProofJson(), "onchain", 44)
        await Mempool.receive([row(gapFresh, 100)], false)
        expect(inserted.map(r => r.hash)).toEqual([gapFresh.hash])
        __resetTlsnMergeChecks()
        inserted.length = 0
        await Mempool.receive([row(gapFresh, 100)], false, { rebuild: true })
        expect(inserted.map(r => r.hash)).toEqual([gapFresh.hash])

        // Genuinely future attestation is refused, and NOT cached in mergeTipRefused so retrying once the clock catches up admits it.
        __resetTlsnMergeChecks()
        inserted.length = 0
        tlsnChain.tipTimeSec = REF_BLOCK_TIME
        attestedTimeOverride = REF_BLOCK_TIME + 70
        Date.now = () => REF_BLOCK_TIME * 1000
        const futureThenReady = await tlsnStore(TOKEN_ID, validProofJson(), "onchain", 45)
        await Mempool.receive([row(futureThenReady, 100)], false)
        expect(inserted).toEqual([])
        Date.now = () => (REF_BLOCK_TIME + 15) * 1000
        await Mempool.receive([row(futureThenReady, 100)], false)
        expect(inserted.map(r => r.hash)).toEqual([futureThenReady.hash])

        // Stale relative to tip 100 (3601s before tipTimeSec): dropped regardless of wall clock.
        __resetTlsnMergeChecks()
        inserted.length = 0
        getSharedState.lastBlockNumber = 100
        tlsnChain.tipTimeSec = REF_BLOCK_TIME
        attestedTimeOverride = REF_BLOCK_TIME - 3601
        const edgeStale = await tlsnStore(TOKEN_ID, validProofJson(), "onchain", 41)
        Date.now = () => (REF_BLOCK_TIME - 100) * 1000
        await Mempool.receive([row(edgeStale, 100)], false)
        expect(inserted).toEqual([])
    })

    it("caches permanent refusals, tip refusals, and passes so replays do not re-run verification", async () => {
        const badStore = await tlsnStore(TOKEN_ID, validProofJson(BAD_HEX), "onchain", 50)
        await Mempool.receive([row(badStore)], false)
        expect(verifierCalls).toBe(1)
        await Mempool.receive([row(badStore)], false)
        expect(verifierCalls).toBe(1)
        // Permanent refusal stays cached across tips.
        getSharedState.lastBlockNumber = 101
        await Mempool.receive([row(badStore)], false)
        expect(verifierCalls).toBe(1)

        // Tip-scoped refusal (stale) is cached at the same tip.
        getSharedState.lastBlockNumber = 100
        attestedTimeOverride = REF_BLOCK_TIME - 3601
        const staleStore = await tlsnStore(TOKEN_ID, validProofJson(), "onchain", 51)
        await Mempool.receive([row(staleStore)], false)
        expect(verifierCalls).toBe(2)
        await Mempool.receive([row(staleStore)], false)
        expect(verifierCalls).toBe(2)

        // Passed presentation facts are reused without re-running the verifier.
        attestedTimeOverride = REF_BLOCK_TIME
        const goodStore = await tlsnStore(TOKEN_ID, validProofJson(), "onchain", 52)
        expect(await tlsnMergeRefusal(goodStore)).toBeNull()
        expect(verifierCalls).toBe(3)
        expect(await tlsnMergeRefusal(goodStore)).toBeNull()
        expect(verifierCalls).toBe(3)
    })

    it("caps fresh merge verifications per batch, yields to the event loop, and rate-limits per mergePeer and replySources", async () => {
        const count = TLSN_PRESENTATION_CHECKS_PER_BLOCK + 6
        const batch: Transaction[] = []
        for (let i = 0; i < count; i++) {
            const tokenId = i.toString(16).padStart(2, "0").repeat(32)
            tlsnChain.requests.set(tokenId, pendingToken(tokenId))
            batch.push(row(await tlsnStore(tokenId, validProofJson(tokenId), "onchain", 60 + i)))
        }

        let yielded = false
        setImmediate(() => {
            yielded = true
        })
        await Mempool.receive(batch, false)

        expect(verifierCalls).toBe(TLSN_PRESENTATION_CHECKS_PER_BLOCK)
        expect(inserted).toHaveLength(TLSN_PRESENTATION_CHECKS_PER_BLOCK)
        expect(yielded).toBe(true)

        // Excess txs were not cached as refused, so a later merge checks the rest.
        const admittedHashes = new Set(inserted.map(r => r.hash))
        const remaining = batch.filter(tx => !admittedHashes.has(tx.hash))
        inserted.length = 0
        await Mempool.receive(remaining, false)
        expect(inserted).toHaveLength(remaining.length)

        // Per-peer rate limit caps burst merge requests from one mergePeer.
        __resetTlsnMergeChecks()
        verifierCalls = 0
        inserted.length = 0
        const peerBatch: Transaction[] = []
        for (let i = 0; i < 6; i++) {
            const tokenId = (0x80 + i).toString(16).padStart(2, "0").repeat(32)
            tlsnChain.requests.set(tokenId, pendingToken(tokenId))
            peerBatch.push(row(await tlsnStore(tokenId, validProofJson(tokenId), "onchain", 80 + i)))
        }
        await Mempool.receive(peerBatch, false, { mergePeer: "0x" + "55".repeat(32) })
        // One peer gets burst/share = 8/4 = 2 fresh checks before refill.
        expect(verifierCalls).toBe(2)
        expect(inserted).toHaveLength(2)

        // Merge replies attributed to one first peer via replySources are bounded by freshBudget (8), not the inbound per-peer burst (2).
        __resetTlsnMergeChecks()
        verifierCalls = 0
        inserted.length = 0
        const replyPeer = "0x" + "66".repeat(32)
        const replySources = new Map(peerBatch.map(tx => [tx.hash, replyPeer]))
        await Mempool.receive(peerBatch, false, { replySources })
        expect(verifierCalls).toBe(peerBatch.length)
        expect(inserted).toHaveLength(peerBatch.length)
    })

    it("caps refused fresh checks per replySources peer so one malicious peer cannot exhaust freshBudget", async () => {
        const maliciousPeer = "0x" + "77".repeat(32)
        const honestPeer = "0x" + "88".repeat(32)
        const badBatch: Transaction[] = []
        for (let i = 0; i < TLSN_PRESENTATION_CHECKS_PER_BLOCK + 4; i++) {
            const tokenId = (0x90 + i).toString(16).padStart(2, "0").repeat(32)
            tlsnChain.requests.set(tokenId, pendingToken(tokenId))
            badBatch.push(row(await tlsnStore(tokenId, validProofJson(BAD_HEX), "onchain", 250 + i)))
        }
        const honestToken = "f0".repeat(32)
        tlsnChain.requests.set(honestToken, pendingToken(honestToken))
        const honestStore = row(await tlsnStore(honestToken, validProofJson(honestToken), "onchain", 300))

        const replySources = new Map<string, string>([
            ...badBatch.map(tx => [tx.hash, maliciousPeer] as const),
            [honestStore.hash, honestPeer],
        ])
        await Mempool.receive([...badBatch, honestStore], false, { replySources })
        expect(verifierCalls).toBe(TLSN_MERGE_REPLY_SOURCE_REFUSED_LIMIT + 1)
        expect(inserted.map(r => r.hash)).toEqual([honestStore.hash])

        // Post-verify refusals (DOMAIN_MISMATCH) also count toward the source's refused check cap.
        __resetTlsnMergeChecks()
        verifierCalls = 0
        inserted.length = 0
        const wrongDomainBatch: Transaction[] = []
        for (let i = 0; i < 6; i++) {
            const tokenId = (0xa0 + i).toString(16).padStart(2, "0").repeat(32)
            tlsnChain.requests.set(tokenId, pendingToken(tokenId, { domain: "other.example.com" }))
            wrongDomainBatch.push(row(await tlsnStore(tokenId, validProofJson(tokenId), "onchain", 310 + i)))
        }
        const honestToken2 = "f1".repeat(32)
        tlsnChain.requests.set(honestToken2, pendingToken(honestToken2))
        const honestStore2 = row(await tlsnStore(honestToken2, validProofJson(honestToken2), "onchain", 320))
        const replySources2 = new Map<string, string>([
            ...wrongDomainBatch.map(tx => [tx.hash, maliciousPeer] as const),
            [honestStore2.hash, honestPeer],
        ])
        await Mempool.receive([...wrongDomainBatch, honestStore2], false, { replySources: replySources2 })
        expect(verifierCalls).toBe(TLSN_MERGE_REPLY_SOURCE_REFUSED_LIMIT + 1)
        expect(inserted.map(r => r.hash)).toEqual([honestStore2.hash])
    })

    it("never admits unchecked overflow tlsn_store txs on releasedTxSet rebuild", async () => {
        // Refuses invalid-proof overflow stores past the rebuild verification cap without admitting any.
        const bogusCount = TLSN_PRESENTATION_CHECKS_PER_BLOCK + 8
        const bogusBatch: Transaction[] = []
        for (let i = 0; i < bogusCount; i++) {
            const tokenId = (0x20 + i).toString(16).padStart(2, "0").repeat(32)
            bogusBatch.push(row(await tlsnStore(tokenId, validProofJson(BAD_HEX), "onchain", 100 + i)))
        }
        await Mempool.receive(bogusBatch, false, { rebuild: true })
        expect(verifierCalls).toBe(TLSN_PRESENTATION_CHECKS_PER_BLOCK)
        expect(inserted).toEqual([])

        // Valid overflow stores past the cap are refused without caching so a later rebuild can check them.
        __resetTlsnMergeChecks()
        verifierCalls = 0
        inserted.length = 0
        const validCount = TLSN_PRESENTATION_CHECKS_PER_BLOCK + 3
        const validBatch: Transaction[] = []
        for (let i = 0; i < validCount; i++) {
            const tokenId = (0x40 + i).toString(16).padStart(2, "0").repeat(32)
            tlsnChain.requests.set(tokenId, pendingToken(tokenId))
            validBatch.push(row(await tlsnStore(tokenId, validProofJson(tokenId), "onchain", 120 + i)))
        }
        await Mempool.receive(validBatch, false, { rebuild: true })
        expect(verifierCalls).toBe(TLSN_PRESENTATION_CHECKS_PER_BLOCK)
        expect(inserted).toHaveLength(TLSN_PRESENTATION_CHECKS_PER_BLOCK)

        const admitted = new Set(inserted.map(r => r.hash))
        const overflow = validBatch.filter(tx => !admitted.has(tx.hash))
        expect(overflow).toHaveLength(3)
        verifierCalls = 0
        inserted.length = 0
        await Mempool.receive(overflow, false, { rebuild: true })
        expect(verifierCalls).toBe(3)
        expect(inserted.map(r => r.hash)).toEqual(overflow.map(tx => tx.hash))

        // Direct tlsnMergeRefusal enforces freshBudget on rebuild without caching the cap refusal.
        __resetTlsnMergeChecks()
        expect(await tlsnMergeRefusal(validBatch[0], { rebuild: true, freshBudget: { remaining: 0 } })).toBe(
            "tlsn_store presentation was not checked: rebuild verification cap reached",
        )
        expect(await tlsnMergeRefusal(validBatch[0], { rebuild: true, freshBudget: { remaining: 1 } })).toBeNull()
    })

    it("shares one tlsnListChecks budget across multi-batch releasedTxSet rebuild replies", async () => {
        // Multiple rebuild replies sharing one tlsnListChecks budget enforce one cap across all batches.
        const bogusReplies: Transaction[][] = []
        for (let r = 0; r < 3; r++) {
            const reply: Transaction[] = []
            for (let i = 0; i < 4; i++) {
                const idx = r * 4 + i
                const tokenId = (0x60 + idx).toString(16).padStart(2, "0").repeat(32)
                reply.push(row(await tlsnStore(tokenId, validProofJson(BAD_HEX), "onchain", 150 + idx)))
            }
            bogusReplies.push(reply)
        }
        const bogusBudget = { remaining: TLSN_PRESENTATION_CHECKS_PER_BLOCK }
        for (const reply of bogusReplies) {
            await Mempool.receive(reply, false, { rebuild: true, tlsnListChecks: bogusBudget })
        }
        expect(verifierCalls).toBe(TLSN_PRESENTATION_CHECKS_PER_BLOCK)
        expect(bogusBudget.remaining).toBe(0)
        expect(inserted).toEqual([])

        // Overflow valid stores across later replies are deferred without verification until a new list budget.
        __resetTlsnMergeChecks()
        verifierCalls = 0
        inserted.length = 0
        const validReplies: Transaction[][] = []
        for (let r = 0; r < 3; r++) {
            const reply: Transaction[] = []
            for (let i = 0; i < 4; i++) {
                const idx = r * 4 + i
                const tokenId = (0x80 + idx).toString(16).padStart(2, "0").repeat(32)
                tlsnChain.requests.set(tokenId, pendingToken(tokenId))
                reply.push(row(await tlsnStore(tokenId, validProofJson(tokenId), "onchain", 180 + idx)))
            }
            validReplies.push(reply)
        }
        const validBudget = { remaining: TLSN_PRESENTATION_CHECKS_PER_BLOCK }
        await Mempool.receive(validReplies[0], false, { rebuild: true, tlsnListChecks: validBudget })
        await Mempool.receive(validReplies[1], false, { rebuild: true, tlsnListChecks: validBudget })
        expect(verifierCalls).toBe(TLSN_PRESENTATION_CHECKS_PER_BLOCK)
        expect(inserted).toHaveLength(TLSN_PRESENTATION_CHECKS_PER_BLOCK)

        await Mempool.receive(validReplies[2], false, { rebuild: true, tlsnListChecks: validBudget })
        expect(verifierCalls).toBe(TLSN_PRESENTATION_CHECKS_PER_BLOCK)
        expect(inserted).toHaveLength(TLSN_PRESENTATION_CHECKS_PER_BLOCK)

        // A new rebuild with a fresh list budget verifies and admits the previously deferred batch.
        verifierCalls = 0
        inserted.length = 0
        await Mempool.receive(validReplies[2], false, {
            rebuild: true,
            tlsnListChecks: { remaining: TLSN_PRESENTATION_CHECKS_PER_BLOCK },
        })
        expect(verifierCalls).toBe(4)
        expect(inserted.map(r => r.hash)).toEqual(validReplies[2].map(tx => tx.hash))
    })

    it("orders tlsn_store txs by nonce before the balance pre-check so out-of-order arrivals keep the lower nonce", async () => {
        getSharedState.forkConfig.mempoolBalanceCheck = {
            ...getSharedState.forkConfig.mempoolBalanceCheck,
            activationHeight: 0,
        }
        // Each tlsn_store burns 2 DEM + 1 DEM gas = 3 DEM; 5 DEM funds exactly one store.
        accountBalances.set(SENDER.toLowerCase(), 5n * OS)
        const tokenA = "a1".repeat(32)
        const tokenB = "b2".repeat(32)
        tlsnChain.requests.set(tokenA, pendingToken(tokenA))
        tlsnChain.requests.set(tokenB, pendingToken(tokenB))
        const nonce8 = await tlsnStore(tokenA, validProofJson(tokenA), "onchain", 8)
        const nonce9 = await tlsnStore(tokenB, validProofJson(tokenB), "onchain", 9)

        // Higher nonce arrives first: nonce 8 must still be kept and nonce 9 dropped before verifying.
        await Mempool.receive([row(nonce9), row(nonce8)], false)
        expect(inserted.map(r => r.hash)).toEqual([nonce8.hash])
        expect(verifierCalls).toBe(1)

        // Ascending arrival order yields the exact same pool.
        __resetTlsnMergeChecks()
        verifierCalls = 0
        inserted.length = 0
        await Mempool.receive([row(nonce8), row(nonce9)], false)
        expect(inserted.map(r => r.hash)).toEqual([nonce8.hash])
        expect(verifierCalls).toBe(1)
    })

    it("checks fee-payer balance and token row before running the verifier on fresh merges", async () => {
        getSharedState.forkConfig.mempoolBalanceCheck = {
            ...getSharedState.forkConfig.mempoolBalanceCheck,
            activationHeight: 0,
        }
        accountBalances.set(SENDER.toLowerCase(), 0n)
        const unfunded = await tlsnStore(TOKEN_ID, validProofJson(), "onchain", 90)
        await Mempool.receive([row(unfunded)], false)
        expect(inserted).toEqual([])
        expect(verifierCalls).toBe(0)

        // Funded account but missing/already-used token: also refused before running verifier.
        accountBalances.set(SENDER.toLowerCase(), 1_000n * OS)
        tlsnChain.requests.set(TOKEN_ID, pendingToken(TOKEN_ID, { status: "stored" }))
        const usedToken = await tlsnStore(TOKEN_ID, validProofJson(), "onchain", 91)
        await Mempool.receive([row(usedToken)], false)
        expect(inserted).toEqual([])
        expect(verifierCalls).toBe(0)
    })

    it("keeps locked-candidate rebuilds rebuildable across upgrades", async () => {
        const badReq = await tlsnRequest("not-a-url", 26)
        const badStore = await tlsnStore("bad", "{}", "onchain", 27)
        const goodReq = await tlsnRequest("https://api.github.com/user", 28)

        await Mempool.receive([row(badReq), row(badStore), row(goodReq)], false, {
            rebuild: true,
            lockedCandidate: true,
        })

        expect(inserted.map(r => r.hash)).toEqual([badReq.hash, badStore.hash, goodReq.hash])
        expect(verifierCalls).toBe(0)
    })
})

describe("Mempool.addTransaction and refusal labels under tlsnVerified", () => {
    it("refuses invalid tlsn_request and tlsn_store arguments before pool storage", async () => {
        pool.checkTransactionByHash = async () => {
            throw new Error("should not reach duplicate check")
        }
        const badReq = await tlsnRequest("http://example.com", 30)
        const badStore = await tlsnStore("bad", validProofJson(), "onchain", 31)

        const reqOut = await Mempool.addTransaction({ ...badReq, reference_block: 100 })
        expect(reqOut.confirmationBlock).toBeNull()
        expect(reqOut.error).toContain("tlsn_request needs an https URL with a host")

        const storeOut = await Mempool.addTransaction({ ...badStore, reference_block: 100 })
        expect(storeOut.confirmationBlock).toBeNull()
        expect(storeOut.error).toContain("tlsn_store must name a tlsn_request tx hash")
    })

    it("reports unavailable tlsnVerified payload accurately when payload is missing", async () => {
        const forks = getSharedState.forkConfig as any
        forks.tlsnVerified = { activationHeight: 0 }
        const st = await tlsnStore(TOKEN_ID, validProofJson(), "onchain", 32)

        const addOut = await Mempool.addTransaction({ ...st, reference_block: 100 })
        expect(addOut.confirmationBlock).toBeNull()
        expect(addOut.error).toContain("the tlsnVerified payload is unavailable at this height")
        expect(addOut.error).not.toContain("verifier cannot run")

        const mergeOut = await tlsnMergeRefusal(st)
        expect(mergeOut).toContain("the tlsnVerified payload is unavailable at this height")
        expect(mergeOut).not.toContain("verifier cannot run")
    })
})

describe("grantPresentationChecks under tlsnProofBudget and tlsnVerified", () => {
    it("does not count invalid tlsn_store transactions toward the block presentation budget", async () => {
        const makeStore = (hash: string, from: string, nonce: number, args: unknown[]): Transaction =>
            ({
                hash,
                content: {
                    type: "native",
                    from_ed25519_address: from,
                    nonce,
                    data: ["native", { nativeOperation: "tlsn_store", args }],
                    gcr_edits: [],
                },
            }) as unknown as Transaction

        const invalidStores: Transaction[] = []
        for (let i = 0; i < TLSN_PRESENTATION_CHECKS_PER_BLOCK; i++) {
            const sender = "0x" + (0x10 + i).toString(16).padStart(2, "0").repeat(32)
            const args =
                i % 4 === 0
                    ? ["bad", validProofJson(), "onchain"]
                    : i % 4 === 1
                      ? [TOKEN_ID, validProofJson(), "ipfs"]
                      : i % 4 === 2
                        ? [TOKEN_ID, "not-json", "onchain"]
                        : [TOKEN_ID, "{}", "onchain"]
            invalidStores.push(makeStore(`bad-${i}`, sender, 1, args))
        }

        const validStores: Transaction[] = []
        for (let i = 0; i < TLSN_PRESENTATION_CHECKS_PER_BLOCK; i++) {
            const sender = "0x" + (0x80 + i).toString(16).padStart(2, "0").repeat(32)
            validStores.push(
                makeStore(`good-${i}`, sender, 1, [TOKEN_ID, validProofJson(), "onchain"]),
            )
        }

        const grant = grantPresentationChecks([...invalidStores, ...validStores], 101)
        for (const tx of invalidStores) {
            expect(grant.has(tx.hash)).toBe(false)
        }
        for (const tx of validStores) {
            expect(grant.get(tx.hash)).toEqual({ used: 0, limit: 1 })
        }
        expect(grant.size).toBe(TLSN_PRESENTATION_CHECKS_PER_BLOCK)
    })
})
