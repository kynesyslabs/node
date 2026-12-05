import { afterEach, beforeEach, describe, expect, it, jest, mock, spyOn } from "bun:test"
import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { Wallet } from "ethers"
import { cloneDefaultForkConfig } from "@/forks/forkConfig"
import { getSharedState } from "@/utilities/sharedState"
import { evmFixture, type ChainFixture } from "@/libs/identity/testSupport/xmProofFixtures"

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

mock.module("src/libs/blockchain/validation/txValidatorPool", () => ({
    __esModule: true,
    default: {
        getInstance: () => ({
            validate: jest.fn(async (txs: Array<{ hash: string }>) =>
                txs.map(t => ({ valid: true, hash: t.hash })),
            ),
            verify: jest.fn(async () => true),
        }),
    },
}))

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

const Mempool = (await import("./mempool")).default
const IdentityManager = (await import("./gcr/gcr_routines/identityManager")).default
const { EthosApiClient } = await import("@/libs/identity/tools/ethos")
const { Twitter } = await import("@/libs/identity/tools/twitter")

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
            gcr_edits: [],
            data: ["identity", { method, payload }],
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
        data: { transaction: tx, reference_block: tx.reference_block },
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
        restores.push(
            () => add.mockRestore(),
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

        it("under blockCaps, keeps every proof apply checks again, whatever its check would say in time", async () => {
            // Whether the check finishes before the deadline differs between
            // members; inclusion must not.
            getSharedState.forkConfig.blockCaps.activationHeight = 0
            ;(Mempool as any).repo.query = jest.fn(async () => [])
            await Mempool.receive([
                zkAttestationTx("0xzkunchecked"),
                identityTx("0xzkempty", "zk_commitmentadd", []),
            ])
            expect(insertedRows.map(r => r.hash).sort()).toEqual([
                "0xzkempty",
                "0xzkunchecked",
            ])
        })

        it("before blockCaps, refuses a proof it could not check, as entry nodes do", async () => {
            await Mempool.receive([
                zkAttestationTx("0xzkunchecked"),
                identityTx("0xzkempty", "zk_commitmentadd", []),
            ])
            expect(insertedRows).toEqual([])
        })

        it("refuses identity edits that differ from the ones the payload implies", async () => {
            editsMatch.match = false
            await Mempool.receive([ethosTx("0xswapped", 1450)])
            expect(insertedRows).toEqual([])
            expect(ethosScore).not.toHaveBeenCalled()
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

    it("in the merge, admits kinds apply checks again without checking them, and no other kind", async () => {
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
            expect(
                await checkIdentityAdmission(zkAttestationTx("0xzk"), 50, "merge"),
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
            // Entry nodes still refuse what they could not check.
            const ingest = await checkIdentityAdmission(zkAttestationTx("0xzk"), 50)
            expect(ingest.ok).toBe(false)
        } finally {
            ethos.mockRestore()
            ids.mockRestore()
        }
    })
})
