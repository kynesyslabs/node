import { afterEach, beforeEach, describe, expect, it, jest, mock, spyOn } from "bun:test"
import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { Wallet } from "ethers"
import { cloneDefaultForkConfig } from "@/forks/forkConfig"
import { getSharedState } from "@/utilities/sharedState"
import { evmFixture, type ChainFixture } from "@/libs/identity/testSupport/xmProofFixtures"
import { verifyXmSignature, type XmSignatureCheck } from "@/libs/identity/xmSignature"

// Identity transactions reaching a node by gossip or by the consensus mempool
// merge must pass the same proof checks as the RPC confirm path; block
// application stores the signed values without asking any provider.

const SENDER = "0x" + "ab".repeat(32)
const ETHOS_WALLET = "0x" + "cd".repeat(20)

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

// The package barrel also loads the Tron module, whose generated protobuf code
// does not initialise under `bun test`.
const LOCALSDK = dirname(require.resolve("@kynesyslabs/demosdk/xm-localsdk"))
const localsdk = (file: string) => require(join(LOCALSDK, file))
mock.module("@kynesyslabs/demosdk/xm-localsdk", () => ({
    XRPL: localsdk("xrp.js").XRPL,
    EVM: localsdk("evm.js").EVM,
    IBC: localsdk("ibc.js").IBC,
    TON: localsdk("ton.js").TON,
    SOLANA: localsdk("solana.js").SOLANA,
    MULTIVERSX: localsdk("multiversx.js").MULTIVERSX,
    NEAR: localsdk("near.js").NEAR,
    BTC: localsdk("btc.js").BTC,
    APTOS: localsdk("aptos.js").APTOS,
}))

mock.module("@/model/datasource", () => ({
    __esModule: true,
    default: { getInstance: jest.fn() },
}))

mock.module("src/libs/blockchain/chain", () => ({
    __esModule: true,
    default: {
        getLastBlockNumber: jest.fn(async () => 100),
        getExistingTransactionHashes: jest.fn(async () => new Set<string>()),
    },
}))

mock.module("src/libs/blockchain/validation/txValidatorPool", () => {
    const verifyXm = jest.fn(async (check: XmSignatureCheck) => {
        try {
            return { verified: await verifyXmSignature(check) }
        } catch (error) {
            return { error: String(error) }
        }
    })
    return {
        __esModule: true,
        default: {
            getInstance: () => ({
                validate: jest.fn(async (txs: Array<{ hash: string }>) =>
                    txs.map(t => ({ valid: true, hash: t.hash })),
                ),
                verify: jest.fn(async () => true),
                // The worker's answer, computed here: mempool.xmSignerWorker.test.ts runs the worker.
                verifyXmSignature: verifyXm,
                verifyXmSignatureUnlessBusy: verifyXm,
            }),
        },
    }
})

const editsMatch = { match: true }
mock.module("src/libs/blockchain/validation/verifyGcrEdits", () => ({
    verifyGcrEditsMatch: jest.fn(async () => editsMatch),
    verifyNoUnexplainedValueEdits: jest.fn(async () => ({ ok: true, unexplained: [] })),
}))

mock.module("src/libs/blockchain/validation/txAdmission", () => ({
    checkTxAdmissible: jest.fn(async () => ({ ok: true })),
}))

let insertedRows: Array<Record<string, unknown>> = []
mock.module("src/libs/blockchain/chainDb", () => ({
    chunkedInsert: jest.fn(
        async (_repo: unknown, _entity: unknown, rows: Array<Record<string, unknown>>) => {
            insertedRows.push(...rows)
            return { inserted: rows.length }
        },
    ),
}))

mock.module("src/libs/consensus/v2/types/secretaryManager", () => ({
    __esModule: true,
    default: class {
        static lastBlockRef = 100
    },
}))

// The chain state a TLSN identity link's check reads.
const tlsnChain = { requests: new Map<string, Record<string, unknown>>(), tipTimeSec: 0 }
mock.module("@/libs/tlsnotary/tlsnChainReads", () => ({
    findTlsnRequest: async (hash: string) => tlsnChain.requests.get(hash) ?? null,
    findTlsnLinkedToken: async () => null,
    findTlsnRequestTx: async () => null,
    findTlsnLinkHits: async () => ({ userIdLinked: false, attestationUsed: false }),
    tipBlockTimestampSec: async () => tlsnChain.tipTimeSec,
    blockTimestampSec: async () => null,
}))

const { default: Mempool, EXEMPT_READ_HASHES } = await import("./mempool")
// An empty pool by usage: merges here are not held to the ceiling
Mempool.getUsage = async () => ({ count: 0, bytes: 0 })
// Each case starts with full provider budgets
const { resetScoreFetchGates } = await import("@/libs/identity/scoreFetchGates")
beforeEach(() => resetScoreFetchGates())
const IdentityManager = (await import("./gcr/gcr_routines/identityManager")).default
const { EthosApiClient } = await import("@/libs/identity/tools/ethos")
const { Twitter } = await import("@/libs/identity/tools/twitter")
const {
    noteOffers,
    offerOrder,
    settleIdentityQuorum,
    sittingOutSince,
    IDENTITY_TX_MAX_BYTES,
    SPARE_BYTES_PER_SENDER,
    __resetIdentityQuorum: resetIdentityQuorum,
} = await import("../consensus/v2/routines/identityQuorum")
const identityQuorumGate = await import("@/forks/identityQuorumGate")
const { proofJudgedAtAdmissionOnly } = await import("./validation/identityProofKind")
const { holdSendersToCap, txWireBytes } = await import("./mempoolLimits")
const { storedRow } = await import("./mempoolRow")
const { __resetIdentityProofBudget } = await import("./validation/identityProofBudget")
const { MERGE_IDENTITY_PROOFS_BURST } = await import("src/utilities/constants")
const admission = await import("./validation/identityAdmission")

function identityTx(hash: string, method: string, payload: unknown) {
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
            // The columns a stored row needs, as the SDK fills them.
            amount: 0,
            timestamp: 1_800_000_000_000,
            transaction_fee: { network_fee: 0, rpc_fee: 0, additional_fee: 0 },
            gcr_edits: [],
            // The context the SDK sets: the kind of identity the method names.
            data: ["identity", { method, context: method.startsWith("zk_") ? "zk" : method.split("_identity_")[0], payload }],
            reference_block: 100,
        },
    } as any
}

const ethosTx = (hash: string, score: number) =>
    identityTx(hash, "ethos_identity_assign", {
        chain: "evm",
        subchain: "mainnet",
        address: ETHOS_WALLET,
        score,
        profileId: 77,
        lastSyncedAt: "2026-10-27T10:00:00.000Z",
    })

async function xmTx(hash: string, signer?: ChainFixture) {
    const f = evmFixture()
    const sign = signer?.sign ?? f.sign
    return identityTx(hash, "xm_identity_assign", {
        target_identity: {
            chain: f.chain,
            subchain: f.subchain,
            chainId: 1,
            isEVM: true,
            targetAddress: f.targetAddress,
            signedData: SENDER,
            signature: await sign(SENDER),
        },
    })
}

const otherEvmSigner = (): ChainFixture => {
    const wallet = new Wallet("0x" + "22".repeat(32))
    return { ...evmFixture(), sign: m => wallet.signMessage(m) }
}

const twitterTx = (hash: string, userId: string) =>
    identityTx(hash, "web2_identity_assign", {
        context: "twitter",
        username: "alice",
        userId,
        proof: "https://x.com/alice/status/1",
    })

const gossip = (tx: any) =>
    Mempool.ingestGossiped({
        data: { valid: true, transaction: tx, reference_block: tx.reference_block },
    } as any)

// A TLSN identity link of the valid-github vector, checked by the pinned wasm.
const { TLSN_IDENTITY_ENDPOINTS, parseBindValue, setTlsnIdentityEndpointsForTests } = await import(
    "@/libs/tlsnotary/identityPolicy"
)
const { TLSN_VERIFY_WASM_SHA256, loadTlsnVerifier } = await import("@/libs/tlsnotary/wasmVerifier")
const TLSN_VECTORS = join(dirname(fileURLToPath(import.meta.url)), "../../../testing/tlsn-vectors")
const githubVector = (file: string) => readFileSync(join(TLSN_VECTORS, "valid-github", file))
const TLSN = {
    hex: githubVector("presentation.bin").toString("hex"),
    meta: JSON.parse(githubVector("meta.json").toString("utf8")),
    output: JSON.parse(githubVector("output.json").toString("utf8")),
    notaryKey: JSON.parse(readFileSync(join(TLSN_VECTORS, "trusted-notary-keys.json"), "utf8")).find(
        (k: { alg: string }) => k.alg === "k256",
    ).publicKey as string,
}
const TLSN_BIND = parseBindValue(TLSN.meta.expect.bind)!
/** Verifier instances made, counted on the pinned verifier. */
let tlsnVerifies = 0
const pinnedVerifier = loadTlsnVerifier() as any
const instantiateVerifier = pinnedVerifier.instantiate.bind(pinnedVerifier)
pinnedVerifier.instantiate = () => {
    tlsnVerifies++
    return instantiateVerifier()
}

/** Puts tlsnVerified in force with the vector's notary key, request and endpoint. */
function tlsnVerifiedForVector(): void {
    getSharedState.forkConfig.tlsnVerified = {
        ...getSharedState.forkConfig.tlsnVerified,
        activationHeight: 0,
        notaryKeys: [{ id: "spike-notary-k", alg: "k256", hex: TLSN.notaryKey }],
        verifierWasmSha256: TLSN_VERIFY_WASM_SHA256,
        maxPresentationBytes: 65536,
        freshnessWindowSec: 3600,
        futureSkewSec: 60,
    } as never
    const { server, method, path } = TLSN.meta.expect
    setTlsnIdentityEndpointsForTests({ github: { ...TLSN_IDENTITY_ENDPOINTS.github, server, method, path } })
    tlsnChain.requests.set(TLSN_BIND.requestTxHash, {
        tokenId: TLSN_BIND.requestTxHash,
        owner: TLSN_BIND.sender,
        domain: server,
        proof: null,
        storageType: null,
        txhash: TLSN_BIND.requestTxHash,
        proofTimestamp: "0",
        status: "pending",
        requestHeight: 50,
        expiresAtHeight: 900,
        attestationId: null,
        storedAtHeight: null,
    })
    tlsnChain.tipTimeSec = (TLSN.output.time as number) + 120
}

/** A TLSN identity link of the vector, signed now. */
function tlsnLinkTx(hash: string) {
    const recv = Buffer.from(TLSN.output.recv, "hex").toString("latin1")
    const body = JSON.parse(recv.slice(recv.indexOf("\r\n\r\n") + 4))
    const tx = identityTx(hash, "tlsn_identity_assign", {
        context: "github",
        proof: { version: "0.1.0-alpha.12", data: TLSN.hex, meta: {} },
        username: String(body.login),
        userId: String(body.id),
    })
    tx.content.from = TLSN_BIND.sender
    tx.content.from_ed25519_address = TLSN_BIND.sender
    tx.content.timestamp = Date.now()
    return tx
}

// The proof store the attestation check reads is unreachable under this
// mock, so the check throws rather than answering.
const zkAttestationTx = (hash: string) =>
    identityTx(hash, "zk_attestationadd", [
        { proof: { pi_a: [] }, public_signals: ["1", "2"] },
    ])

describe("identity proofs are checked when a transaction reaches the mempool from a peer", () => {
    const restores: Array<() => void> = []
    let ethosScore: ReturnType<typeof spyOn>
    let added: string[]
    let tweetLookups: number
    let saved: { forkConfig: any; lastBlockNumber: number }

    beforeEach(() => {
        saved = {
            forkConfig: getSharedState.forkConfig,
            lastBlockNumber: getSharedState.lastBlockNumber,
        }
        getSharedState.forkConfig = cloneDefaultForkConfig()
        getSharedState.lastBlockNumber = 100

        insertedRows = []
        added = []
        tweetLookups = 0
        editsMatch.match = true
        logError.mockClear()
        ;(Mempool as any).repo = { find: jest.fn(async () => []) }

        const add = spyOn(Mempool, "addTransactionWithLock").mockImplementation(
            async (tx: any) => {
                added.push(tx.hash)
                return { confirmationBlock: 101, error: "" } as any
            },
        )
        const filter = spyOn(IdentityManager, "filterConnections").mockResolvedValue({
            success: true,
            message: "ok",
            twitterAccountConnected: true,
        } as any)
        // The Ethos wallet is linked; the xm wallet is not yet.
        const ids = spyOn(IdentityManager, "getIdentities").mockResolvedValue({
            evm: { mainnet: [{ address: ETHOS_WALLET }] },
        } as any)
        ethosScore = spyOn(EthosApiClient.getInstance(), "getScore").mockResolvedValue({
            score: 1450,
            profileId: 77,
        } as any)
        const twitter = spyOn(Twitter, "getInstance").mockReturnValue({
            extractTweetDetails: () => ({ username: "alice", tweetId: "1" }),
            getTweetById: async () => {
                tweetLookups++
                return undefined
            },
            checkIsBot: async () => {
                tweetLookups++
                return false
            },
        } as any)
        // The removal builds a query; these pools are plain mocks with a
        // delete taking the hash list, as the removal's WHERE does.
        const remove = spyOn(Mempool, "removeTransactionsByHashes").mockImplementation(
            async (hashes: string[]) => {
                await (Mempool as any).repo.delete?.({ hash: { value: hashes } })
                return hashes
            },
        )
        restores.push(
            () => add.mockRestore(),
            () => remove.mockRestore(),
            () => filter.mockRestore(),
            () => ids.mockRestore(),
            () => ethosScore.mockRestore(),
            () => twitter.mockRestore(),
        )
    })

    afterEach(() => {
        while (restores.length) restores.pop()!()
        getSharedState.forkConfig = saved.forkConfig
        getSharedState.lastBlockNumber = saved.lastBlockNumber
    })

    describe("gossip ingest", () => {
        it("refuses an Ethos score the provider does not report", async () => {
            const r = await gossip(ethosTx("0xinflated", 9999))
            expect(r.accepted).toBe(false)
            expect(r.reason).toContain("does not match the score Ethos reports")
            expect(added).toEqual([])
        })

        it("refuses an xm proof whose signature does not verify", async () => {
            const r = await gossip(await xmTx("0xforgedxm", otherEvmSigner()))
            expect(r.accepted).toBe(false)
            expect(r.reason).toContain("signature could not be verified")
            expect(added).toEqual([])
        })

        it("refuses a web2 claim with a padded user id before calling the provider", async () => {
            const r = await gossip(twitterTx("0xpadded", " 42 "))
            expect(r.accepted).toBe(false)
            expect(r.reason).toContain("whole number")
            expect(tweetLookups).toBe(0)
        })

        it("refuses a second link of an account already held under another spelling of its id", async () => {
            const linked = spyOn(IdentityManager, "getIdentities").mockImplementation(
                (async (_address: string, key?: string) =>
                    key === "web2"
                        ? { github: [{ username: "Alice", userId: 42 }] }
                        : {}) as any,
            )
            restores.push(() => linked.mockRestore())
            const tx = identityTx("0xgithubagain", "web2_identity_assign", {
                context: "github",
                username: "ALICE",
                userId: "42",
                proof: "https://gist.github.com/alice/a1b2",
            })
            const r = await gossip(tx)
            expect(r.accepted).toBe(false)
            expect(r.reason).toContain("already linked")
        })

        it("refuses when the provider cannot be reached", async () => {
            ethosScore.mockImplementation(async () => {
                throw new Error("ECONNREFUSED")
            })
            const r = await gossip(ethosTx("0xoffline", 1450))
            expect(r.accepted).toBe(false)
            expect(r.reason).toContain("try again later")
            expect(added).toEqual([])
        })

        it("refuses identity edits that differ from the ones the payload implies, without a provider call", async () => {
            editsMatch.match = false
            const r = await gossip(ethosTx("0xswapped", 1450))
            expect(r.accepted).toBe(false)
            expect(r.reason).toContain("gcr_edits do not match")
            expect(ethosScore).not.toHaveBeenCalled()
        })

        it("admits valid Ethos and xm identity transactions", async () => {
            const ethos = await gossip(ethosTx("0xethosok", 1450))
            const xm = await gossip(await xmTx("0xxmok"))
            expect(ethos).toEqual({ accepted: true, confirmationBlock: 101 })
            expect(xm).toEqual({ accepted: true, confirmationBlock: 101 })
            expect(added).toEqual(["0xethosok", "0xxmok"])
        })

        // Rewritten from "does not check a TLSN link again until the tip moves once the mempool refused it after its
        // check passed": the pool frees a held nonce or space without a block, so its refusal is not kept; the pass is.
        it("keeps no pool refusal of a TLSN link after its check passed: delivered again at the same tip it reuses the pass, with no verifier or slot, and is admitted once the pool frees its nonce", async () => {
            tlsnVerifiedForVector()
            const { startBroadcastCheck } = await import("@/libs/tlsnotary/broadcastChecks")
            let held: ReturnType<typeof startBroadcastCheck>[] = []
            try {
                let poolRefuses = true
                ;(Mempool.addTransactionWithLock as any).mockImplementation(async (tx: any) => {
                    if (poolRefuses) return { confirmationBlock: null, error: `Invalid nonce for transaction: ${tx.hash} (expected >= 2)` }
                    added.push(tx.hash)
                    return { confirmationBlock: 101, error: "" }
                })
                const tx = tlsnLinkTx("0x" + "71".repeat(32))
                tlsnVerifies = 0
                const first = await gossip(tx)
                expect(first.accepted).toBe(false)
                expect(first.reason).toContain("Invalid nonce")
                expect(tlsnVerifies).toBe(1)

                // Both slots held: a delivery that needed one would get the busy reply.
                held = ["73", "74"].map(b => startBroadcastCheck({ hash: "0x" + b.repeat(32), content: { timestamp: Date.now() } } as never))
                expect(held.every(slot => slot.ok)).toBe(true)
                for (let i = 0; i < 20; i++) {
                    const again = await gossip(tx)
                    expect(again.accepted).toBe(false)
                    expect(again.reason).toContain("Invalid nonce")
                    // The gossip metrics count a reason with "already" as a duplicate.
                    expect(again.reason).not.toContain("already")
                }
                expect(tlsnVerifies).toBe(1)

                // The pool frees the nonce without a new block.
                poolRefuses = false
                expect(await gossip(tx)).toEqual({ accepted: true, confirmationBlock: 101 })
                expect(getSharedState.lastBlockNumber).toBe(100)
                expect(added).toEqual([tx.hash])
                expect(tlsnVerifies).toBe(1)
                for (const slot of held.splice(0)) if (slot.ok) slot.end()

                // At the next tip it is checked again.
                getSharedState.lastBlockNumber = 101
                poolRefuses = true
                expect((await gossip(tx)).reason).toContain("Invalid nonce")
                expect(tlsnVerifies).toBe(2)
            } finally {
                for (const slot of held) if (slot.ok) slot.end()
                setTlsnIdentityEndpointsForTests(null)
            }
        })

        it("admits a TLSN link the mempool takes after its check passed", async () => {
            tlsnVerifiedForVector()
            try {
                tlsnVerifies = 0
                const tx = tlsnLinkTx("0x" + "72".repeat(32))
                expect(await gossip(tx)).toEqual({ accepted: true, confirmationBlock: 101 })
                expect(added).toEqual([tx.hash])
                expect(tlsnVerifies).toBe(1)
            } finally {
                setTlsnIdentityEndpointsForTests(null)
            }
        })

        it("starts no TLSN check for a link whose referral lookup outlasts the admission deadline, and checks its next delivery", async () => {
            tlsnVerifiedForVector()
            const { IDENTITY_ADMISSION_TIMEOUT_MS } = await import("./validation/identityAdmission")
            const { Referrals } = await import("@/features/incentive/referrals")
            let open = () => {}
            const gate = new Promise<void>(resolve => {
                open = resolve
            })
            let lookups = 0
            const lookup = spyOn(Referrals, "findAccountByReferralCode").mockImplementation(async () => {
                lookups++
                await gate
                return { pubkey: "ee".repeat(32) } as never
            })
            // bun's fake timers; its typings predate advanceTimersByTime.
            const clock = jest as unknown as { useFakeTimers(): void; useRealTimers(): void; advanceTimersByTime(ms: number): void }
            const flush = async () => {
                for (let i = 0; i < 2_000; i++) await Promise.resolve()
            }
            clock.useFakeTimers()
            try {
                tlsnVerifies = 0
                const tx = tlsnLinkTx("0x" + "73".repeat(32))
                tx.content.data[1].payload.referralCode = "REFCODE"
                const reply = gossip(tx)
                await flush()
                expect(lookups).toBe(1)
                clock.advanceTimersByTime(IDENTITY_ADMISSION_TIMEOUT_MS)
                const first = await reply
                expect(first.accepted).toBe(false)
                expect(first.reason).toContain("identity proof could not be verified in time")

                // The lookup ends after the intake answered: no presentation check runs.
                open()
                await flush()
                expect(tlsnVerifies).toBe(0)
                expect(added).toEqual([])

                // Nothing was kept: the next delivery is checked and admitted.
                expect(await gossip(tx)).toEqual({ accepted: true, confirmationBlock: 101 })
                expect(added).toEqual([tx.hash])
                expect(tlsnVerifies).toBe(1)
            } finally {
                clock.useRealTimers()
                lookup.mockRestore()
                setTlsnIdentityEndpointsForTests(null)
            }
        })
    })

    describe("consensus mempool merge", () => {
        it("keeps only the identity transactions whose proofs verify", async () => {
            await Mempool.receive([
                ethosTx("0xinflated", 9999),
                await xmTx("0xforgedxm", otherEvmSigner()),
                twitterTx("0xpadded", "042"),
                ethosTx("0xethosok", 1450),
                await xmTx("0xxmok"),
            ])
            expect(insertedRows.map(r => r.hash).sort()).toEqual(["0xethosok", "0xxmok"])
            const refused = logError.mock.calls
                .map(c => String(c[0]))
                .filter(m => m.startsWith("[Mempool.receive] Rejecting tx"))
            expect(refused.some(m => m.includes("0xinflated"))).toBe(true)
            expect(refused.some(m => m.includes("0xforgedxm"))).toBe(true)
            expect(refused.some(m => m.includes("0xpadded"))).toBe(true)
        })

        it("refuses every identity transaction while the provider is unreachable", async () => {
            ethosScore.mockImplementation(async () => {
                throw new Error("timeout")
            })
            await Mempool.receive([ethosTx("0xethos", 1450)])
            expect(insertedRows).toEqual([])
        })

        it("under blockCaps, keeps every proof apply checks again but a ZK attestation's, whose pairing it runs", async () => {
            // Whether a provider check finishes before the deadline differs
            // between members; inclusion must not. A ZK pairing is local and
            // decides alike everywhere, and one admitted unchecked would take
            // a block's ZK check for free.
            getSharedState.forkConfig.blockCaps.activationHeight = 0
            ;(Mempool as any).repo.query = jest.fn(async () => [])
            await Mempool.receive([
                zkAttestationTx("0xzkunchecked"),
                identityTx("0xzkempty", "zk_commitmentadd", []),
            ])
            expect(insertedRows.map(r => r.hash)).toEqual(["0xzkempty"])
            expect(
                logError.mock.calls.some(c => String(c[0]).startsWith("[Mempool.receive] Rejecting tx 0xzkunchecked")),
            ).toBe(true)
        })

        it("under blockCaps, a rebuild keeps every proof apply checks again, the ZK attestation's too", async () => {
            // The committee chose the txs; a member dropping one would hold
            // another block.
            getSharedState.forkConfig.blockCaps.activationHeight = 0
            ;(Mempool as any).repo.query = jest.fn(async () => [])
            await Mempool.receive(
                [zkAttestationTx("0xzkunchecked"), identityTx("0xzkempty", "zk_commitmentadd", [])],
                true,
                { rebuild: true },
            )
            expect(insertedRows.map(r => r.hash).sort()).toEqual(["0xzkempty", "0xzkunchecked"])
        })

        it("before blockCaps, refuses a proof it could not check, as entry nodes do", async () => {
            await Mempool.receive([
                zkAttestationTx("0xzkunchecked"),
                identityTx("0xzkempty", "zk_commitmentadd", []),
            ])
            expect(insertedRows).toEqual([])
        })

        it("checks the proof of a tx carried many times in one merge once", async () => {
            __resetIdentityProofBudget()
            const copies = Array.from({ length: 50 }, () => ethosTx("0xdup", 1450))
            await Mempool.receive(copies, false, { mergePeer: "0x" + "71".repeat(32) })
            expect(ethosScore).toHaveBeenCalledTimes(1)
            expect(insertedRows.map(r => r.hash)).toEqual(["0xdup"])
        })

        it("checks a merge sender's identity proofs within its budget, leaving the rest for later", async () => {
            __resetIdentityProofBudget()
            const peer = "0x" + "72".repeat(32)
            const txs = await Promise.all(
                Array.from({ length: MERGE_IDENTITY_PROOFS_BURST + 16 }, (_, i) => xmTx(`0xbudget${i}`)),
            )
            await Mempool.receive(txs, false, { mergePeer: peer })
            expect(insertedRows).toHaveLength(MERGE_IDENTITY_PROOFS_BURST)
            // Left out, not refused
            expect(logError.mock.calls.some(c => String(c[0]).startsWith("[Mempool.receive] Rejecting tx"))).toBe(false)

            // Another sender's budget is its own
            await Mempool.receive([await xmTx("0xother")], false, { mergePeer: "0x" + "73".repeat(32) })
            expect(insertedRows.map(r => r.hash)).toContain("0xother")
        })

        it("checks the identity proofs of our merge's replies within the budget of the member each came from", async () => {
            // The budget refills with time; held still so the request below
            // finds what the replies left
            const clock = spyOn(Date, "now").mockReturnValue(Date.now())
            restores.push(() => {
                clock.mockRestore()
                __resetIdentityProofBudget()
            })
            __resetIdentityProofBudget()
            const member = "0x" + "74".repeat(32)
            const txs = await Promise.all(
                Array.from({ length: MERGE_IDENTITY_PROOFS_BURST + 16 }, (_, i) => xmTx(`0xreply${i}`)),
            )
            const replySources = new Map(txs.map(tx => [tx.hash, member]))
            await Mempool.receive(txs, true, { replySources })
            expect(insertedRows).toHaveLength(MERGE_IDENTITY_PROOFS_BURST)

            // Its requests draw on the same budget
            await Mempool.receive([await xmTx("0xrequest")], false, { mergePeer: member })
            expect(insertedRows.map(r => r.hash)).not.toContain("0xrequest")
        })

        it("refuses identity edits that differ from the ones the payload implies", async () => {
            editsMatch.match = false
            await Mempool.receive([ethosTx("0xswapped", 1450)])
            expect(insertedRows).toEqual([])
            expect(ethosScore).not.toHaveBeenCalled()
        })

        it("rejects a tx whose hash cannot be turned into a string and merges the rest", async () => {
            const good = await xmTx("0xxmbesideodd")
            const odd = { ...good, hash: { toString: null } }
            const res = await Mempool.receive([odd, { ...good, hash: "" }, good] as any, false)
            expect(res.success).toBe(true)
            expect(insertedRows.map(r => r.hash)).toEqual(["0xxmbesideodd"])
            const rejections = logError.mock.calls
                .map(c => String(c[0]))
                .filter(m => m.startsWith("[Mempool.receive] Rejecting tx"))
            expect(rejections).toEqual([
                "[Mempool.receive] Rejecting tx (object hash): missing transaction hash",
                "[Mempool.receive] Rejecting tx (empty hash): missing transaction hash",
            ])
        })

        it("checks every identity tx of a merge at once: a check behind 64 slow ones still gets its whole timeout", async () => {
            const WAIT_MS = admission.IDENTITY_ADMISSION_TIMEOUT_MS / 2 + 100
            const realVerify = IdentityManager.verifyPayload.bind(IdentityManager)
            const verifySpy = spyOn(IdentityManager, "verifyPayload").mockImplementation(
                async (...args: Parameters<typeof realVerify>) => {
                    await new Promise(resolve => setTimeout(resolve, WAIT_MS))
                    return realVerify(...args)
                },
            )
            restores.push(() => verifySpy.mockRestore())
            const base = await xmTx("0xwave")
            const txs = Array.from({ length: 65 }, (_, i) => ({ ...base, hash: `0xwave-${i}` }))

            const start = performance.now()
            await Mempool.receive(txs, false)
            const elapsedMs = performance.now() - start

            expect(verifySpy).toHaveBeenCalledTimes(65)
            expect(insertedRows.map(r => r.hash)).toEqual(txs.map(tx => tx.hash))
            expect(elapsedMs).toBeLessThan(2 * WAIT_MS)
        }, 30_000)

        describe("under identityQuorum", () => {
            const MEMBERS = ["e1", "e2", "e3"].map(byte => "0x" + byte.repeat(32))
            const COMMITTEE = [SENDER, ...MEMBERS]
            const offer = (tx: any, member: string, round = 101) =>
                Mempool.receive([tx], false, { from: member, round })

            beforeEach(() => {
                getSharedState.forkConfig.identityQuorum.activationHeight = 0
                resetIdentityQuorum()
            })

            // bun shares module mocks across the files of one run, and other
            // suites replace the fork gates with one that ignores the
            // schedule. The tests of a round before the fork need a gate
            // that follows this suite's schedule, as the real one does,
            // whichever files ran before.
            const gateFollowsSchedule = () => {
                const gate = spyOn(identityQuorumGate, "identityQuorumActive").mockImplementation(
                    (height: number) => {
                        const at = getSharedState.forkConfig.identityQuorum.activationHeight
                        return at !== null && height >= at
                    },
                )
                restores.push(() => gate.mockRestore())
            }

            it("leaves out a tx fewer than a quorum vouch for, and does not pool it", async () => {
                // One member vouches for it, below the quorum of 3, and
                // this node's own check refuses the proof.
                const tx = ethosTx("0xq-alone", 9999)
                await offer(tx, MEMBERS[0])
                expect(insertedRows).toEqual([])
                const { adopt, sitsOut } = settleIdentityQuorum(101, COMMITTEE, 3)
                expect(adopt).toEqual([])
                expect(sitsOut(tx)).toBe(true)
            })

            it("pools a tx its own check refused once a quorum vouched for it, without asking the provider", async () => {
                const tx = ethosTx("0xq-vouched", 9999)
                for (const member of MEMBERS) await offer(tx, member)
                expect(insertedRows).toEqual([])
                const { adopt, sitsOut } = settleIdentityQuorum(101, COMMITTEE, 3)
                expect(adopt.map(t => t.hash)).toEqual(["0xq-vouched"])
                expect(sitsOut(tx)).toBe(false)

                ethosScore.mockClear()
                await Mempool.receive(adopt, false, { vouched: true })
                expect(insertedRows.map(r => r.hash)).toEqual(["0xq-vouched"])
                expect(ethosScore).not.toHaveBeenCalled()
            })

            // A copy takes `bytes` as the request carries it.
            const sized = (hash: string, bytes: number, score = 9999) => {
                const tx = { ...ethosTx(hash, score), pad: "" }
                tx.pad = "0".repeat(bytes - txWireBytes(tx))
                return tx
            }

            // One tx is held to the size limit, so a share takes several:
            // the txs at the limit that fill one, `name.0`, `name.1`, ...
            const MOST = IDENTITY_TX_MAX_BYTES
            const aShare = (name: string) =>
                Array.from({ length: SPARE_BYTES_PER_SENDER / MOST }, (_, i) => sized(`${name}.${i}`, MOST))

            it("keeps a tx left over its members' proof budgets aside, and adopts it once a quorum vouched", async () => {
                __resetIdentityProofBudget()
                for (const member of MEMBERS) {
                    const spent = Array.from({ length: MERGE_IDENTITY_PROOFS_BURST }, (_, i) =>
                        ethosTx(`0xspent-${member.slice(2, 4)}-${i}`, 1450),
                    )
                    await Mempool.receive(spent, false, { mergePeer: member })
                }
                const tx = ethosTx("0xq-over-budget", 1450)
                for (const member of MEMBERS) {
                    await Mempool.receive([tx], false, { from: member, round: 101, mergePeer: member })
                }
                expect(insertedRows.map(r => r.hash)).not.toContain("0xq-over-budget")
                const { adopt } = settleIdentityQuorum(101, COMMITTEE, 3)
                expect(adopt.map(t => t.hash)).toEqual(["0xq-over-budget"])
            })

            it("pools a tx at the size limit from a voucher's copy, and counts no vouch of a member past its share", async () => {
                // `late` is as large as a tx may be; `wide` is a byte
                // over, so no request vouches for it.
                const late = sized("0xq-late", MOST)
                const wide = sized("0xq-wide", MOST + 1)
                for (const member of MEMBERS) {
                    await offer(late, member)
                    await offer(wide, member)
                }
                expect(insertedRows).toEqual([])
                const { adopt, sitsOut } = settleIdentityQuorum(101, COMMITTEE, 3)
                expect(adopt.map(t => t.hash)).toEqual(["0xq-late"])
                expect(sitsOut(late)).toBe(false)
                expect(sitsOut(wide)).toBe(true)

                await Mempool.receive(adopt, false, { vouched: true })
                expect(insertedRows.map(r => r.hash)).toEqual(["0xq-late"])

                // In the next round the first member's request carries txs
                // of its own ahead of `late`, which take its whole share:
                // it vouches for those alone, and `late` is a vouch short.
                insertedRows = []
                const own = aShare("0xq-own")
                await Mempool.receive([...own, late], false, {
                    from: MEMBERS[0],
                    round: 102,
                })
                for (const member of MEMBERS.slice(1)) await offer(late, member, 102)
                const next = settleIdentityQuorum(102, COMMITTEE, 3)
                expect(next.adopt).toEqual([])
                expect(next.sitsOut(late)).toBe(true)
                expect(settleIdentityQuorum(102, COMMITTEE, 1).adopt.map(t => t.hash)).toEqual([
                    ...own.map(t => t.hash),
                    "0xq-late",
                ])
                expect(insertedRows).toEqual([])
            })

            it("decides the first merge at a height as the members holding the txs do when shares of txs come ahead of one a quorum holds, and counts the same in a second", async () => {
                // Each of the three members holds, in its pool's order,
                // three shares of txs and then x. This node's own check
                // refuses them all.
                const [f1, f2, f3] = ["0xq-f1", "0xq-f2", "0xq-f3"].map(aShare)
                const x = ethosTx("0xq-x", 9999)
                for (const attempt of [1, 2]) {
                    // This node's merge begins: it holds none of them.
                    offerOrder(101, [], new Map())
                    for (const member of MEMBERS) {
                        await Mempool.receive([...f1, ...f2, ...f3, x], false, { from: member, round: 101 })
                    }
                    // Each member vouched for the first share alone, as it
                    // does on its own pool: those have their quorum and are
                    // pooled here from copies, and the rest sit the round
                    // out here as they do where they are held. A second
                    // merge at the height counts the same, is given the
                    // same copies, and forges with none of them.
                    const { adopt, sitsOut } = settleIdentityQuorum(101, COMMITTEE, 3)
                    expect([attempt, adopt.map(t => t.hash)]).toEqual([attempt, f1.map(t => t.hash)])
                    expect([attempt, f1.some(sitsOut), f1.every(sitsOut)]).toEqual([attempt, attempt > 1, attempt > 1])
                    expect([...f2, ...f3, x].every(sitsOut)).toBe(true)
                }
                expect(insertedRows).toEqual([])

                // At the next height the pools hold x alone.
                for (const member of MEMBERS) await offer(x, member, 102)
                expect(settleIdentityQuorum(102, COMMITTEE, 3).adopt).toEqual([x])
            })

            describe("the size of an identity tx whose proof only admission judges", () => {
                // The pool as the merge reads it: what it took so far.
                const poolHolds = () => {
                    (Mempool as any).repo = {
                        find: jest.fn(async () => insertedRows.map(r => ({ hash: r.hash }))),
                    }
                }

                describe("in the merge", () => {
                    beforeEach(poolHolds)

                    it("takes one at the limit and refuses one a byte over, which no request then vouches for", async () => {
                        const fits = sized("0xs-fits", MOST, 1450)
                        const over = sized("0xs-over", MOST + 1, 1450)
                        for (const member of MEMBERS) {
                            await Mempool.receive([fits, over], false, { from: member, round: 101 })
                        }
                        expect(insertedRows.map(r => r.hash)).toEqual(["0xs-fits"])
                        const { adopt, sitsOut } = settleIdentityQuorum(101, COMMITTEE, 3)
                        expect(adopt).toEqual([])
                        expect(sitsOut(fits)).toBe(false)
                        expect(sitsOut(over)).toBe(true)
                        expect(logError).toHaveBeenCalledWith(
                            `[Mempool.receive] Rejecting tx 0xs-over: Identity transaction is ${MOST + 1} bytes as sent, over the limit of ${MOST}`,
                        )
                    })

                    it("holds a reply's txs, which name no sender, to the same limit", async () => {
                        await Mempool.receive([sized("0xs-fits", MOST, 1450), sized("0xs-over", MOST + 1, 1450)])
                        expect(insertedRows.map(r => r.hash)).toEqual(["0xs-fits"])
                    })

                    // The row a merged tx reads back as: the table's columns,
                    // pending, the signed timestamp and nonce as text.
                    const mergedRow = (tx: any) => ({
                        hash: tx.hash,
                        timestamp: String(tx.content.timestamp),
                        content: tx.content,
                        signature: tx.signature,
                        ed25519_signature: null,
                        status: "pending",
                        blockNumber: tx.blockNumber,
                        // A peer's unsigned extra is not stored
                        extra: null,
                        nonce: "0",
                        reference_block: tx.reference_block,
                    })
                    // A claim as a request can carry it, without the columns
                    // the merge fills in, so its row is larger than the copy
                    // sent. `measure` of it is `bytes`.
                    const bare = (hash: string, bytes: number, measure: (tx: any) => number, score = 1450) => {
                        const tx = ethosTx(hash, score)
                        delete tx.status
                        tx.signature = { type: "ed25519", data: "ab".repeat(64) }
                        tx.content.timestamp = 1_800_000_000_000
                        tx.content.pad = ""
                        tx.content.pad = "0".repeat(bytes - measure(tx))
                        return tx
                    }
                    const rowBytes = (tx: any) => txWireBytes(mergedRow(tx))
                    // status, timestamp, nonce, ed25519_signature and extra, as JSON members.
                    const FILLED_IN = 97

                    it("refuses one at the limit as sent whose row is larger, which no request then vouches for", async () => {
                        const grows = bare("0xs-grows", MOST, txWireBytes)
                        const unproven = bare("0xs-grows-unproven", MOST, txWireBytes, 9999)
                        expect(txWireBytes(grows)).toBe(MOST)
                        expect(rowBytes(grows)).toBe(MOST + FILLED_IN)
                        for (const member of MEMBERS) {
                            await offer(grows, member)
                            await offer(unproven, member)
                        }
                        await Mempool.receive([bare("0xs-grows-reply", MOST, txWireBytes)])
                        expect(insertedRows).toEqual([])
                        const { adopt, sitsOut } = settleIdentityQuorum(101, COMMITTEE, 1)
                        expect(adopt).toEqual([])
                        expect(sitsOut(grows)).toBe(true)
                        expect(logError).toHaveBeenCalledWith(
                            `[Mempool.receive] Rejecting tx 0xs-grows: Identity transaction is ${MOST + FILLED_IN} bytes as stored, over the limit of ${MOST}`,
                        )
                    })

                    it("takes one whose row is at the limit, counts its vouchers, and adopts it where its own check refuses it", async () => {
                        const fits = bare("0xs-row", MOST, rowBytes)
                        const unproven = bare("0xs-row-unproven", MOST, rowBytes, 9999)
                        expect(txWireBytes(fits)).toBe(MOST - FILLED_IN)
                        // Each in a round of its own.
                        for (const member of MEMBERS) await offer(fits, member)
                        for (const member of MEMBERS) await offer(unproven, member, 102)
                        expect(insertedRows.map(r => r.hash)).toEqual(["0xs-row"])
                        expect(settleIdentityQuorum(101, COMMITTEE, 3).sitsOut(fits)).toBe(false)
                        const { adopt } = settleIdentityQuorum(102, COMMITTEE, 3)
                        expect(adopt).toEqual([unproven])
                        await Mempool.receive(adopt, false, { vouched: true })
                        // What the merge inserted reads back at the limit.
                        expect(insertedRows.map(storedRow)).toEqual([mergedRow(fits), mergedRow(unproven)])
                        expect(insertedRows.map(r => txWireBytes(storedRow(r)))).toEqual([MOST, MOST])
                        // And the row vouches when its holders send it on.
                        resetIdentityQuorum()
                        for (const member of MEMBERS) await offer(mergedRow(unproven), member)
                        expect(settleIdentityQuorum(101, COMMITTEE, 3).sitsOut(unproven)).toBe(false)
                    })

                    it("keeps one at the limit that its own check refuses, and pools it once a quorum vouched", async () => {
                        const edge = sized("0xs-edge", MOST)
                        const over = sized("0xs-wide", MOST + 1)
                        for (const member of MEMBERS) {
                            await offer(edge, member)
                            await offer(over, member)
                        }
                        expect(insertedRows).toEqual([])
                        const { adopt } = settleIdentityQuorum(101, COMMITTEE, 3)
                        expect(adopt).toEqual([edge])
                        await Mempool.receive(adopt, false, { vouched: true })
                        expect(insertedRows.map(r => r.hash)).toEqual(["0xs-edge"])
                    })

                    it("refuses one over the limit on a rebuilt block, a released list or a quorum's vouch too", async () => {
                        await Mempool.receive([sized("0xs-locked", MOST + 1, 1450)], false, { rebuild: true })
                        await Mempool.receive([sized("0xs-vouched", MOST + 1)], false, { vouched: true })
                        await Mempool.receive([sized("0xs-both", MOST + 1)], false, { rebuild: true, vouched: true })
                        await Mempool.receive([sized("0xs-fits", MOST, 1450)], false, { rebuild: true })
                        expect(insertedRows.map(r => r.hash)).toEqual(["0xs-fits"])
                    })

                    it("does not hold other transactions to it", async () => {
                        const transfer = { ...ethosTx("0xs-native", 1450), pad: "0".repeat(MOST) }
                        transfer.content = { ...transfer.content, type: "native", data: ["native", {}] }
                        await offer(transfer, MEMBERS[0])
                        expect(insertedRows.map(r => r.hash)).toContain("0xs-native")
                        expect(logError).not.toHaveBeenCalledWith(expect.stringContaining("over the limit"))
                    })

                    it("holds an identity tx whose proof apply checks again to it too, since a failed one is still stored", async () => {
                        await offer({ ...zkAttestationTx("0xs-zk"), pad: "0".repeat(MOST) }, MEMBERS[0])
                        expect(insertedRows.map(r => r.hash)).not.toContain("0xs-zk")
                        expect(logError).toHaveBeenCalledWith(expect.stringContaining("over the limit"))
                    })

                    it("takes one over the limit, as before, while the fork is off", async () => {
                        gateFollowsSchedule()
                        getSharedState.forkConfig.identityQuorum.activationHeight = null
                        await offer(sized("0xs-request", MOST + 1, 1450), MEMBERS[0])
                        await Mempool.receive([sized("0xs-reply", MOST + 1, 1450)])
                        expect(insertedRows.map(r => r.hash)).toEqual(["0xs-request", "0xs-reply"])
                    })

                    it("takes one whose row is over the limit, as before, while the fork is off", async () => {
                        gateFollowsSchedule()
                        getSharedState.forkConfig.identityQuorum.activationHeight = null
                        await offer(bare("0xs-request", MOST, txWireBytes), MEMBERS[0])
                        await Mempool.receive([bare("0xs-reply", MOST, txWireBytes)])
                        expect(insertedRows.map(r => r.hash)).toEqual(["0xs-request", "0xs-reply"])
                        expect(insertedRows.map(r => txWireBytes(storedRow(r)))).toEqual([
                            MOST + FILLED_IN,
                            MOST + FILLED_IN,
                        ])
                    })

                    it("judges the fork where the vouch is judged: at the round a request names when this node records it", async () => {
                        gateFollowsSchedule()
                        getSharedState.forkConfig.identityQuorum.activationHeight = 102
                        // Block 101 is not under the fork, block 102 is.
                        await offer(sized("0xs-next", MOST + 1, 1450), MEMBERS[0], 102)
                        expect(insertedRows).toEqual([])
                        await offer(sized("0xs-now", MOST + 1, 1450), MEMBERS[0], 101)
                        // A round this node keeps no record of does not put
                        // the limit on a block before the fork.
                        await offer(sized("0xs-far", MOST + 1, 1450), MEMBERS[0], 5000)
                        expect(insertedRows.map(r => r.hash)).toEqual(["0xs-now", "0xs-far"])
                    })
                })

                describe("at RPC and gossip intake", () => {
                    let stored: Array<Record<string, any>>
                    // The row a pooled tx reads back as, which is what a
                    // merge request then carries.
                    const pooledRow = (tx: any) => ({
                        hash: tx.hash,
                        timestamp: String(tx.content.timestamp),
                        content: tx.content,
                        signature: tx.signature,
                        ed25519_signature: null,
                        status: tx.status,
                        blockNumber: 101,
                        extra: null,
                        nonce: "0",
                        reference_block: tx.reference_block,
                    })
                    // A valid claim, as a client submits it, whose row takes `bytes`.
                    const claim = (hash: string, bytes: number, status = "pending") => {
                        const tx = ethosTx(hash, 1450)
                        tx.status = status
                        delete tx.blockNumber
                        tx.signature = { type: "ed25519", data: "ab".repeat(64) }
                        tx.content.timestamp = 1_800_000_000_000
                        tx.content.pad = ""
                        tx.content.pad = "0".repeat(bytes - txWireBytes(pooledRow(tx)))
                        return tx
                    }
                    const rpc = (tx: any) =>
                        Mempool.addTransactionWithLock({ ...tx }, undefined, { origin: "rpc" })

                    beforeEach(async () => {
                        stored = []
                        ;(Mempool.addTransactionWithLock as any).mockRestore()
                        ;(Mempool as any).repo = {
                            find: async () => [],
                            exists: async () => false,
                            save: async (saved: Record<string, any>) => (stored.push(saved), saved),
                        }
                        const chain = (await import("./chain")).default as any
                        chain.checkTxExists = async () => false
                        const caps = spyOn(Mempool, "checkAdmission").mockResolvedValue({ evict: [] })
                        restores.push(() => caps.mockRestore())
                    })

                    it("pools one whose row is at the limit, from a client and from the tx topic", async () => {
                        expect(txWireBytes(pooledRow(claim("0xs-rpc", MOST)))).toBe(MOST)
                        expect(await rpc(claim("0xs-rpc", MOST))).toEqual({ confirmationBlock: 101, error: "" })
                        expect(await gossip(claim("0xs-gossip", MOST))).toMatchObject({ accepted: true })
                        expect(stored.map(r => r.hash)).toEqual(["0xs-rpc", "0xs-gossip"])
                        // What was saved reads back as that row.
                        expect(storedRow(stored[0])).toEqual(pooledRow(claim("0xs-rpc", MOST)))
                        expect(stored.map(r => txWireBytes(storedRow(r)))).toEqual([MOST, MOST])
                        // The row a member then sends is taken by the merge.
                        poolHolds()
                        await offer(pooledRow(claim("0xs-rpc", MOST)), MEMBERS[0])
                        expect(insertedRows.map(r => r.hash)).toEqual(["0xs-rpc"])
                    })

                    it("refuses one whose row is a byte over, from a client and from the tx topic", async () => {
                        const reason = `Identity transaction is ${MOST + 1} bytes as stored, over the limit of ${MOST}`
                        expect(await rpc(claim("0xs-rpc", MOST + 1))).toEqual({ confirmationBlock: null, error: reason })
                        expect(await gossip(claim("0xs-gossip", MOST + 1))).toEqual({ accepted: false, reason })
                        expect(stored).toEqual([])
                    })

                    it("refuses one whose row is larger on the members that take it from a merge request", async () => {
                        // Their row is pending, whatever status the entry
                        // node stored with it.
                        const short = (hash: string) => claim(hash, MOST, "")
                        expect(txWireBytes(pooledRow(short("0xs-rpc")))).toBe(MOST)
                        const reason = `Identity transaction is ${MOST + "pending".length} bytes as stored, over the limit of ${MOST}`
                        expect(await rpc(short("0xs-rpc"))).toEqual({ confirmationBlock: null, error: reason })
                        expect(await gossip(short("0xs-gossip"))).toEqual({ accepted: false, reason })
                        expect(stored).toEqual([])
                    })

                    it("refuses one over the limit as it arrives, whatever its row takes", async () => {
                        // A field the row has no column for.
                        const wide = (hash: string) => {
                            const tx = { ...claim(hash, 4096), note: "" }
                            tx.note = "0".repeat(MOST + 1 - txWireBytes(tx))
                            return tx
                        }
                        const reason = `Identity transaction is ${MOST + 1} bytes as sent, over the limit of ${MOST}`
                        expect(await rpc(wide("0xs-rpc"))).toEqual({ confirmationBlock: null, error: reason })
                        expect(await gossip(wide("0xs-gossip"))).toEqual({ accepted: false, reason })
                        expect(stored).toEqual([])
                    })

                    it("pools one over the limit, as before, while the fork is off", async () => {
                        gateFollowsSchedule()
                        getSharedState.forkConfig.identityQuorum.activationHeight = null
                        expect((await rpc(claim("0xs-rpc", MOST + 1))).error).toBe("")
                        expect(await gossip(claim("0xs-gossip", MOST + 1))).toMatchObject({ accepted: true })
                        expect(stored.map(r => r.hash)).toEqual(["0xs-rpc", "0xs-gossip"])
                    })
                })
            })

            it("counts a member's vouch for a tx this node already holds", async () => {
                (Mempool as any).repo = { find: jest.fn(async () => [{ hash: "0xq-held" }]) }
                const tx = ethosTx("0xq-held", 1450)
                for (const member of MEMBERS) await offer(tx, member)
                expect(settleIdentityQuorum(101, COMMITTEE, 3).sitsOut(tx)).toBe(false)
            })

            it("records no vouch before the fork", async () => {
                gateFollowsSchedule()
                getSharedState.forkConfig.identityQuorum.activationHeight = null
                const tx = ethosTx("0xq-early", 9999)
                for (const member of MEMBERS) await offer(tx, member)
                expect(settleIdentityQuorum(101, COMMITTEE, 3).adopt).toEqual([])
            })

            it("judges the fork at the round a request names, which can be one past the block this node prepares", async () => {
                gateFollowsSchedule()
                getSharedState.forkConfig.identityQuorum.activationHeight = 102
                const tx = ethosTx("0xq-next", 9999)
                for (const member of MEMBERS) await offer(tx, member, 101)
                expect(settleIdentityQuorum(101, COMMITTEE, 3).adopt).toEqual([])
                for (const member of MEMBERS) await offer(tx, member, 102)
                expect(settleIdentityQuorum(102, COMMITTEE, 3).adopt.map(t => t.hash)).toEqual(["0xq-next"])
            })

            describe("rebuilding a locked block", () => {
                it("hands the caller a tx only its own check refuses, pooling and vouching for nothing", async () => {
                    // Served as a peer's row, whose status is the peer's.
                    const tx = { ...ethosTx("0xq-locked", 9999), status: "failed" }
                    const held = new Map<string, any>()
                    await Mempool.receive([tx, ethosTx("0xq-fine", 1450)], false, { rebuild: true, held })
                    expect(insertedRows.map(r => r.hash)).toEqual(["0xq-fine"])
                    expect([...held.keys()]).toEqual(["0xq-locked"])
                    expect(held.get("0xq-locked").status).toBe("pending")
                    const { adopt, sitsOut } = settleIdentityQuorum(101, COMMITTEE, 1)
                    expect(adopt).toEqual([])
                    expect(sitsOut(tx)).toBe(true)

                    // The caller pools it once the block has the proven hash.
                    ethosScore.mockClear()
                    await Mempool.receive([...held.values()], false, { rebuild: true, vouched: true })
                    expect(insertedRows.map(r => r.hash)).toEqual(["0xq-fine", "0xq-locked"])
                    expect(insertedRows[1].status).toBe("pending")
                    expect(ethosScore).not.toHaveBeenCalled()
                })

                it("drops the tx when the caller takes none, as before the fork", async () => {
                    await Mempool.receive([ethosTx("0xq-locked", 9999)], false, { rebuild: true })
                    expect(insertedRows).toEqual([])
                })

                it("hands over no tx that another check refuses, or whose proof apply checks again", async () => {
                    const held = new Map<string, any>()
                    await Mempool.receive([zkAttestationTx("0xq-zk")], false, { rebuild: true, held })
                    editsMatch.match = false
                    await Mempool.receive([ethosTx("0xq-edits", 9999)], false, { rebuild: true, held })
                    expect(held.size).toBe(0)
                    expect(insertedRows).toEqual([])
                })

                it("hands over nothing outside a rebuild", async () => {
                    const held = new Map<string, any>()
                    await Mempool.receive([ethosTx("0xq-merge", 9999)], false, { held })
                    expect(held.size).toBe(0)
                    expect(insertedRows).toEqual([])
                })
            })

            describe("the sender cap, with a tx of the sender that some members' checks accept", () => {
                // A member of the committee: its pool, what it recorded of
                // earlier rounds, and the score its provider reports. x
                // claims 1450, so a member's check accepts it where the
                // provider reports that.
                type Member = {
                    key: string
                    rows: any[]
                    reports: number
                    sittingOut: ReadonlyMap<string, { since: number; vouched: number; turns: number }>
                }
                const member = (i: number, accepts: boolean, rows: any[]): Member => ({
                    key: "0x" + (0xa0 + i).toString(16).repeat(32),
                    rows,
                    reports: accepts ? 1450 : 1200,
                    sittingOut: new Map(),
                })
                const x = () => {
                    const tx = ethosTx("0xx", 1450)
                    tx.content.nonce = 1
                    return tx
                }
                // Another tx of the sender, of a kind apply checks again:
                // the cap counts it.
                const other = (hash: string, nonce: number) => {
                    const tx = identityTx(hash, "zk_commitmentadd", [])
                    tx.content.nonce = nonce
                    return tx
                }
                // The cap's choice among `txs`: the lowest nonces, then hashes.
                const lowest = (txs: any[]) =>
                    [...txs]
                        .sort((a, b) => a.content.nonce - b.content.nonce || (a.hash < b.hash ? -1 : 1))
                        .slice(0, 64)
                        .map(tx => tx.hash)
                        .sort()

                // The pool of the member the code runs as.
                let self: Member
                const pool = () => {
                    self.rows.push(...insertedRows.splice(0))
                    return self.rows
                }
                const poolOfSelf = {
                    find: async (options: any = {}) => {
                        const only: string[] | undefined = options.where?.hash?.value
                        return pool()
                            .filter(row => !only || only.includes(row.hash))
                            .sort((a, b) => (a.hash < b.hash ? -1 : 1))
                    },
                    // The cap's two reads: the rows of the senders named, and
                    // the rows of every sender that holds more than the cap.
                    query: async (sql: string, [named]: [any]) => {
                        const slots = pool().map(row => ({
                            hash: row.hash,
                            sender: row.content.from.toLowerCase(),
                            nonce: String(row.content.nonce),
                            type: row.content.type,
                        }))
                        const held = (sender: string) => slots.filter(slot => slot.sender === sender).length
                        return slots.filter(slot =>
                            sql.includes("HAVING") ? held(slot.sender) > named : named.includes(slot.sender),
                        )
                    },
                    delete: async (where: { hash: { value: string[] } }) => {
                        self.rows = pool().filter(row => !where.hash.value.includes(row.hash))
                    },
                }
                const as = async <T>(who: Member, work: () => Promise<T>): Promise<T> => {
                    self = who
                    Mempool.sittingOut = who.sittingOut
                    ethosScore.mockResolvedValue({ score: who.reports, profileId: 77 })
                    const result = await work()
                    pool()
                    return result
                }

                beforeEach(() => {
                    getSharedState.forkConfig.blockCaps.activationHeight = 0
                    ;(Mempool as any).repo = poolOfSelf
                    restores.push(() => (Mempool.sittingOut = new Map()))
                })

                // One attempt at block 101 with every request and reply
                // delivered, each member taking the steps of
                // mergeAndOrderMempools: it trims its pool, sends what the
                // cap keeps and the txs the cap leaves out of its count,
                // merges what the others send and reply with, settles, and
                // holds what it forges from to the cap. One record of the
                // vouches serves every member: each notes the same from the
                // same requests, and each begins one merge an attempt.
                // Gives the hashes each member forges from.
                const attempt = async (members: Member[], quorum: number) => {
                    offerOrder(101, [], new Map())
                    const requests: Record<string, string> = {}
                    for (const who of members) {
                        await as(who, async () => {
                            await Mempool.capPoolSenders(101)
                            const held = await Mempool.getMempool(101)
                            const capped = new Set(
                                holdSendersToCap(held.filter(tx => !proofJudgedAtAdmissionOnly(tx))).map(tx => tx.hash),
                            )
                            requests[who.key] = JSON.stringify(
                                held.filter(tx => capped.has(tx.hash) || proofJudgedAtAdmissionOnly(tx)),
                            )
                        })
                    }
                    for (const caller of members) {
                        const replies = new Map<string, any>()
                        for (const peer of members.filter(who => who !== caller)) {
                            const reply = await as(peer, () =>
                                Mempool.receive(JSON.parse(requests[caller.key]), true, {
                                    from: caller.key,
                                    round: 101,
                                }),
                            )
                            for (const tx of JSON.parse(JSON.stringify(reply.mempool))) replies.set(tx.hash, tx)
                        }
                        if (replies.size > 0) await as(caller, () => Mempool.receive([...replies.values()]))
                    }
                    const forged: string[][] = []
                    for (const who of members) {
                        await as(who, async () => {
                            const { adopt, sitsOut } = settleIdentityQuorum(101, members.map(m => m.key), quorum)
                            if (adopt.length > 0) await Mempool.receive(adopt, false, { vouched: true })
                            const post = await Mempool.getMempool(101)
                            const out = new Set(post.filter(sitsOut).map(tx => tx.hash))
                            who.sittingOut = sittingOutSince(out, who.sittingOut, 101, who.key)
                            forged.push(
                                holdSendersToCap(post.filter(tx => !out.has(tx.hash))).map(tx => tx.hash).sort(),
                            )
                        })
                    }
                    return forged
                }

                // Ten members, a quorum of 7. The sender sent each member 16
                // txs of its own, nonces 1 to 16, and x, also nonce 1, to
                // the first `holders`, which hold it in place of their own.
                const tenMembers = (holders: number) =>
                    Array.from({ length: 10 }, (_, i) =>
                        member(i, i < holders, [
                            ...(i < holders ? [x()] : []),
                            ...Array.from({ length: 16 }, (_, n) =>
                                other(`0xo${String(n + 1).padStart(2, "0")}-${i}`, n + 1),
                            ).slice(i < holders ? 1 : 0),
                        ]),
                    )
                const others = (members: Member[]) =>
                    members.flatMap(who => who.rows).filter(tx => tx.hash !== "0xx")

                it("has all ten members forge from the same txs in the attempt x first sits out, when four hold it and the sender's txs pass the cap in the merge", async () => {
                    const members = tenMembers(4)
                    const expected = lowest(others(members))
                    expect(others(members)).toHaveLength(156)
                    const forged = await attempt(members, 7)
                    expect(forged).toEqual(members.map(() => expected))
                    // x is left out and stays pooled where it is held.
                    expect(members.map(who => who.rows.some(tx => tx.hash === "0xx"))).toEqual(
                        members.map((_, i) => i < 4),
                    )
                    expect(await attempt(members, 7)).toEqual(forged)
                })

                it("has all ten forge from the same txs, x among them, when seven hold it and three pool it from a copy", async () => {
                    const members = tenMembers(7)
                    const expected = lowest([...others(members), x()])
                    expect(expected).toContain("0xx")
                    expect(await attempt(members, 7)).toEqual(members.map(() => expected))
                    expect(members.every(who => who.rows.some(tx => tx.hash === "0xx"))).toBe(true)
                })

                it("has all ten forge from the same txs without x in a second attempt at the height, and keeps x pooled on all ten", async () => {
                    const members = tenMembers(7)
                    const [withX, without] = [lowest([...others(members), x()]), lowest(others(members))]
                    expect(without).not.toContain("0xx")
                    expect(await attempt(members, 7)).toEqual(members.map(() => withX))
                    expect(await attempt(members, 7)).toEqual(members.map(() => without))
                    expect(members.every(who => who.rows.some(tx => tx.hash === "0xx"))).toBe(true)
                    // Each member vouched for it at 101, where it sat out.
                    expect(members.map(who => who.sittingOut.get("0xx"))).toEqual(
                        members.map(() => ({ since: 101, vouched: 101, turns: 1 })),
                    )
                })

                it("has all nine forge from the same txs from the second attempt at a height on, when six hold x and count a seventh voucher for it that the other three do not", async () => {
                    // The check of the first six accepts x, and the tenth
                    // member's request with x reaches them. The other
                    // three, whose check refuses x, count no such vouch.
                    const members = tenMembers(6)
                    const [nine, tenth] = [members.slice(0, 9), members[9]]
                    const [withX, without] = [lowest([...others(nine), x()]), lowest(others(nine))]
                    const requests: Record<string, string> = {}
                    for (const who of nine) {
                        await as(who, async () => {
                            requests[who.key] = JSON.stringify(await Mempool.getMempool(101))
                        })
                    }
                    // Each member counts in a record of its own, over three
                    // attempts at block 101: its pool vouches as its
                    // requests carry it, it takes what the others send,
                    // settles, and holds what it forges from to the cap.
                    const forged: string[][][] = [[], [], []]
                    for (const [i, who] of nine.entries()) {
                        resetIdentityQuorum()
                        for (const ofAttempt of forged) {
                            await as(who, async () => {
                                noteOffers(101, who.key, offerOrder(101, await Mempool.getMempool(101), who.sittingOut))
                                for (const peer of nine.filter(other => other !== who)) {
                                    await Mempool.receive(JSON.parse(requests[peer.key]), true, {
                                        from: peer.key,
                                        round: 101,
                                    })
                                }
                                if (i < 6) await Mempool.receive([x()], true, { from: tenth.key, round: 101 })
                                const { adopt, sitsOut } = settleIdentityQuorum(101, members.map(m => m.key), 7)
                                if (adopt.length > 0) await Mempool.receive(adopt, false, { vouched: true })
                                const post = await Mempool.getMempool(101)
                                const out = new Set(post.filter(sitsOut).map(tx => tx.hash))
                                who.sittingOut = sittingOutSince(out, who.sittingOut, 101, who.key)
                                ofAttempt.push(
                                    holdSendersToCap(post.filter(tx => !out.has(tx.hash))).map(tx => tx.hash).sort(),
                                )
                            })
                        }
                    }
                    // First attempt: the six count seven vouchers and forge
                    // with x, the three count six and forge without it.
                    expect(forged[0]).toEqual(nine.map((_, i) => (i < 6 ? withX : without)))
                    expect(forged[1]).toEqual(nine.map(() => without))
                    expect(forged[2]).toEqual(nine.map(() => without))
                    // x stays pooled where it was held, and nowhere else.
                    expect(nine.map(who => who.rows.some(tx => tx.hash === "0xx"))).toEqual(nine.map((_, i) => i < 6))
                })

                // Four members, a quorum of 3. Each holds the sender's 64
                // txs of nonces 10 to 73, and the first `holders` x as well.
                const fourMembers = (holders = 2) =>
                    Array.from({ length: 4 }, (_, i) =>
                        member(i, i < holders, [
                            ...(i < holders ? [x()] : []),
                            ...Array.from({ length: 64 }, (_, n) => other(`0xo${n + 10}`, n + 10)),
                        ]),
                    )

                it("has all four forge from the same txs when the sender is over the cap at the start of the round on the two that hold x", async () => {
                    const members = fourMembers()
                    const expected = lowest(others(members.slice(0, 1)))
                    expect(expected).toHaveLength(64)
                    expect(await attempt(members, 3)).toEqual(members.map(() => expected))
                    expect(members.map(who => who.rows.length)).toEqual([65, 65, 64, 64])
                })

                it("has all four forge from the same txs, x among them, when three hold it, and keeps the tx it takes the place of pooled", async () => {
                    const members = fourMembers(3)
                    const expected = lowest([...others(members.slice(0, 1)), x()])
                    expect(expected).not.toContain("0xo73")
                    expect(await attempt(members, 3)).toEqual(members.map(() => expected))
                    expect(members.map(who => who.rows.length)).toEqual([65, 65, 65, 65])
                })

                it("has a member that recorded nothing of earlier rounds forge from the same txs as one that recorded x sitting out", async () => {
                    // x sat block 100 out. The first member recorded that;
                    // the second was restarted, or joined the committee.
                    const members = fourMembers()
                    members[0].sittingOut = new Map([["0xx", { since: 100, vouched: 100, turns: 1 }]])
                    const expected = lowest(others(members.slice(0, 1)))
                    expect(await attempt(members, 3)).toEqual(members.map(() => expected))
                    // Both vouched for x at 101, and it sat out again.
                    expect(members.map(who => who.sittingOut.get("0xx"))).toEqual([
                        { since: 100, vouched: 101, turns: 2 },
                        { since: 101, vouched: 101, turns: 1 },
                        undefined,
                        undefined,
                    ])
                })

                it("reads the kind of a pool's identity txs a few thousand hashes a query, each hash once", async () => {
                    // One sender holds two reads' worth of rows and one more.
                    const count = 2 * EXEMPT_READ_HASHES + 1
                    const slots = Array.from({ length: count }, (_, n) => ({
                        hash: `0xo${n}`,
                        sender: "0xsender",
                        nonce: String(n + 1),
                        type: "identity",
                    }))
                    const reads: string[][] = []
                    ;(Mempool as any).repo = {
                        query: async () => slots,
                        find: async (options: any) => {
                            reads.push(options.where.hash.value)
                            return (options.where.hash.value as string[]).map(hash => other(hash, 1))
                        },
                        delete: async () => undefined,
                    }
                    expect(await Mempool.capPoolSenders(101)).toHaveLength(count - 64)
                    expect(reads.map(read => read.length)).toEqual([EXEMPT_READ_HASHES, EXEMPT_READ_HASHES, 1])
                    expect(reads.flat()).toEqual(slots.map(slot => slot.hash))
                })
            })
        })
    })
})

describe("checkIdentityAdmission", () => {
    it("lets other transaction types through untouched", async () => {
        const { checkIdentityAdmission } = await import("./validation/identityAdmission")
        expect(
            await checkIdentityAdmission({ content: { type: "native" } } as any),
        ).toEqual({ ok: true })
    })

    it("lets an award through in both modes: it carries an account list, not a proof", async () => {
        const { checkIdentityAdmission } = await import("./validation/identityAdmission")
        const award = {
            hash: "award",
            content: {
                type: "identity",
                from_ed25519_address: SENDER,
                data: ["awardPoints", [{ address: SENDER, points: 10 }], "validatorRewards"],
            },
        } as never
        expect(await checkIdentityAdmission(award)).toEqual({ ok: true })
        expect(await checkIdentityAdmission(award, 1000, "merge")).toEqual({ ok: true })
    })

    it("refuses a transaction whose proof check outlives the deadline", async () => {
        const { checkIdentityAdmission } = await import("./validation/identityAdmission")
        const ethos = spyOn(EthosApiClient.getInstance(), "getScore").mockImplementation(
            () => new Promise(() => {}),
        )
        const ids = spyOn(IdentityManager, "getIdentities").mockResolvedValue({
            evm: { mainnet: [{ address: ETHOS_WALLET }] },
        } as any)
        try {
            const r = await checkIdentityAdmission(ethosTx("0xslow", 1450), 50)
            expect(r).toEqual({
                ok: false,
                reason: "identity proof could not be verified in time",
            })
        } finally {
            ethos.mockRestore()
            ids.mockRestore()
        }
    })

    it("in the merge, admits kinds apply checks again without checking them but a ZK attestation, and no other kind", async () => {
        const { checkIdentityAdmission } = await import("./validation/identityAdmission")
        const ethos = spyOn(EthosApiClient.getInstance(), "getScore").mockImplementation(
            () => new Promise(() => {}),
        )
        const ids = spyOn(IdentityManager, "getIdentities").mockResolvedValue({
            evm: { mainnet: [{ address: ETHOS_WALLET }] },
        } as any)
        try {
            // A provider-backed claim is stored as signed, so it stays closed.
            expect(await checkIdentityAdmission(ethosTx("0xslow", 1450), 50, "merge")).toEqual({
                ok: false,
                reason: "identity proof could not be verified in time",
            })
            const { default: Datasource } = await import("@/model/datasource")
            const proofStore = Datasource.getInstance as unknown as ReturnType<typeof jest.fn>
            proofStore.mockClear()
            // A ZK attestation's pairing is checked in a merge, not in a rebuild.
            expect(await checkIdentityAdmission(zkAttestationTx("0xzk"), 50, "merge")).toEqual({
                ok: false,
                reason: "Invalid ZK attestation: proof is not a Groth16 proof",
            })
            expect(
                await checkIdentityAdmission(zkAttestationTx("0xzk"), 50, "rebuild"),
            ).toEqual({ ok: true })
            expect(proofStore).not.toHaveBeenCalled()
            // A definite bad proof is admitted too: apply refuses it everywhere.
            expect(
                await checkIdentityAdmission(
                    identityTx("0xzkempty", "zk_commitmentadd", []),
                    50,
                    "merge",
                ),
            ).toEqual({ ok: true })
            expect(
                await checkIdentityAdmission(identityTx("0xzkempty", "zk_commitmentadd", []), 50, "rebuild"),
            ).toEqual({ ok: true })
            // Entry nodes still refuse what they could not check.
            const ingest = await checkIdentityAdmission(zkAttestationTx("0xzk"), 50)
            expect(ingest.ok).toBe(false)
        } finally {
            ethos.mockRestore()
            ids.mockRestore()
        }
    })
})
