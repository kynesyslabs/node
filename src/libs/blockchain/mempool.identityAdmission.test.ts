import { afterEach, beforeEach, describe, expect, it, jest, mock, spyOn } from "bun:test"
import { dirname, join } from "node:path"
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

const Mempool = (await import("./mempool")).default
const IdentityManager = (await import("./gcr/gcr_routines/identityManager")).default
const { EthosApiClient } = await import("@/libs/identity/tools/ethos")
const { Twitter } = await import("@/libs/identity/tools/twitter")
const {
    settleIdentityQuorum,
    SPARE_BYTES_PER_SENDER,
    __resetIdentityQuorum: resetIdentityQuorum,
} = await import("../consensus/v2/routines/identityQuorum")
const identityQuorumGate = await import("@/forks/identityQuorumGate")
const { proofJudgedAtAdmissionOnly } = await import("./validation/identityProofKind")
const { holdSendersToCap, txWireBytes } = await import("./mempoolLimits")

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

            it("pools a tx from the copy of a sender that had room for it, and no tx whose copy no sender had room for", async () => {
                // A copy takes `bytes` as the request carries it.
                const sized = (hash: string, bytes: number) => {
                    const tx = { ...ethosTx(hash, 9999), pad: "" }
                    tx.pad = "0".repeat(bytes - txWireBytes(tx))
                    return tx
                }
                // The first member's own request takes its whole share. The
                // other two have theirs for `late`; `wide` is over a share.
                const late = ethosTx("0xq-late", 9999)
                const wide = sized("0xq-wide", SPARE_BYTES_PER_SENDER + 1)
                await offer(sized("0xq-own", SPARE_BYTES_PER_SENDER), MEMBERS[0])
                for (const member of MEMBERS) {
                    await offer(late, member)
                    await offer(wide, member)
                }
                expect(insertedRows).toEqual([])
                const { adopt, sitsOut } = settleIdentityQuorum(101, COMMITTEE, 3)
                expect(adopt.map(t => t.hash)).toEqual(["0xq-late"])
                expect(sitsOut(wide)).toBe(false)
                expect(settleIdentityQuorum(101, COMMITTEE, 1).adopt.map(t => t.hash)).toEqual([
                    "0xq-own",
                    "0xq-late",
                ])

                await Mempool.receive(adopt, false, { vouched: true })
                expect(insertedRows.map(r => r.hash)).toEqual(["0xq-late"])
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
                // A member of the committee: its pool, and the score its
                // provider reports. x claims 1450, so a member's check
                // accepts it where the provider reports that.
                type Member = {
                    key: string
                    rows: any[]
                    reports: number
                }
                const member = (i: number, accepts: boolean, rows: any[]): Member => ({
                    key: "0x" + (0xa0 + i).toString(16).repeat(32),
                    rows,
                    reports: accepts ? 1450 : 1200,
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
                    ethosScore.mockResolvedValue({ score: who.reports, profileId: 77 })
                    const result = await work()
                    pool()
                    return result
                }

                beforeEach(() => {
                    getSharedState.forkConfig.blockCaps.activationHeight = 0
                    ;(Mempool as any).repo = poolOfSelf
                })

                // One attempt at block 101 with every request and reply
                // delivered, each member taking the steps of
                // mergeAndOrderMempools: it trims its pool, sends what the
                // cap keeps and the txs the cap leaves out of its count,
                // merges what the others send and reply with, settles, and
                // holds what it forges from to the cap. One record of the
                // vouches serves every member: each notes the same from the
                // same requests. Gives the hashes each member forges from.
                const attempt = async (members: Member[], quorum: number) => {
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
