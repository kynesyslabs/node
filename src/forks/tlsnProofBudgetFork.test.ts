/**
 * Under `tlsnProofBudget` a block checks at most
 * TLSN_PRESENTATION_CHECKS_PER_BLOCK TLSNotary presentations, for its
 * `tlsn_store` and `tlsn_identity_assign` transactions together. The checks
 * go to the block's senders in turns, one transaction per turn in block
 * order, in an order drawn per block from its height; a transaction gets all
 * the checks it can use or none, and uses only its own. The checks that need
 * no verify come first and use none; a transaction granted none fails
 * without a verify and can be sent again. A dry run and a check outside a
 * block's apply use none. Below the fork height every presentation is
 * checked, so old blocks replay the same way.
 *
 * Transactions are built by the SDK builders and applied as a block is
 * (HandleGCR.applyTransactions), with a presentation fixture whose check
 * gives a deterministic refusal.
 */

import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test"
import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { join } from "node:path"

let tip = 100
mock.module("src/libs/blockchain/chain", () => ({
    __esModule: true,
    default: {
        getLastBlockNumber: async () => tip,
        getExistingTransactionHashes: async () => new Set<string>(),
    },
}))
/** Warnings and errors the apply logged: the reason of each failed transaction. */
const logged: string[] = []
const logger = () => ({
    __esModule: true,
    default: Object.fromEntries(
        ["debug", "info", "warn", "warning", "error", "only", "custom"].map(level => [
            level,
            (m: unknown) => {
                if (level === "warn" || level === "warning" || level === "error") logged.push(String(m))
            },
        ]),
    ),
})
mock.module("src/utilities/logger", logger)
mock.module("@/utilities/logger", logger)
const BLOCK_TIME = 1_780_000_000
// Admission reads the tip's time; nothing else of the chain is reached.
const chainReads = () => ({
    findTlsnRequest: async () => null,
    findTlsnLinkedToken: async () => null,
    findTlsnLinkHits: async () => ({ userIdLinked: false, attestationUsed: false }),
    tipBlockTimestampSec: async () => BLOCK_TIME,
})
mock.module("@/libs/tlsnotary/tlsnChainReads", chainReads)
mock.module("src/libs/tlsnotary/tlsnChainReads", chainReads)

const { Identities } = await import("@kynesyslabs/demosdk/abstraction")
const { Demos } = await import("@kynesyslabs/demosdk/websdk")
const { TLSNotaryService } = await import("@kynesyslabs/demosdk/tlsnotary/service")
const { DEFAULT_FORK_CONFIG, cloneDefaultForkConfig } = await import("@/forks/forkConfig")
const { loadForkConfigFromGenesis } = await import("@/forks/loadForkConfig")
const { getSharedState } = await import("@/utilities/sharedState")
const { TLSN_PRESENTATION_CHECKS_PER_BLOCK: N } = await import("@/utilities/constants")
const { demos, viaConfirm, onTheWire, chainIs, OS, SENDER } = await import(
    "@/libs/blockchain/validation/editBinding.fixtures"
)
const { tlsnVerifiedPayload } = await import("@/libs/blockchain/testSupport/tlsnVerifiedFixtures")
const { grantedChecks, judgePresentation, setPresentationVerifierForTests, TLSN_PRESENTATION_BUDGET_SPENT } =
    await import("@/libs/tlsnotary/presentationGate")
const { senderOf, senderRank } = await import("@/libs/consensus/v2/routines/blockCaps")
const { TLSN_VERIFY_WASM_SHA256, TlsnVerifierUnavailableError, TlsnWasmVerifier } = await import(
    "@/libs/tlsnotary/wasmVerifier"
)
const { withBlockTime } = await import("@/libs/blockchain/gcr/applyTime")
const { grantPresentationChecks, tlsnAdmissionCopy } = await import("@/libs/blockchain/gcr/tlsnTransitions")
const { generateGcrEdits } = await import("@/libs/blockchain/validation/generateGcrEdits")
const { applyTLSNIdentityAdd } = await import("@/libs/blockchain/gcr/gcr_routines/routines/tlsnRoutines")
const { default: HandleGCR } = await import("@/libs/blockchain/gcr/handleGCR")
const { MAINNET_FORKS } = await import("../../scripts/launch-go-no-go")
const template = JSON.parse(readFileSync(join(import.meta.dir, "../../docs/mainnet/genesis.template.json"), "utf8"))
const devnet = JSON.parse(readFileSync(join(import.meta.dir, "../../testing/devnet/genesis.devnet.json"), "utf8"))

const HEX = readFileSync(join(import.meta.dir, "../../testing/tlsn-vectors/valid-github/presentation.bin")).toString(
    "hex",
)
const NOTARY = "not signed by a notary key the chain trusts"
const wasm = TlsnWasmVerifier.load()
/** Calls of the wasm verify. */
let verifies = 0
const counting = {
    wasmSha256: TLSN_VERIFY_WASM_SHA256,
    verify: (bytes: Uint8Array, onRefusal: (reason: string) => void) => {
        verifies++
        return wasm.verifyPresentation(bytes, { onRefusal })
    },
}

const identities = new Identities()

/** A wallet answered like the fixtures' own, signing with key byte `key`. */
async function wallet(key: number): Promise<any> {
    const w: any = new Demos()
    await w.connectWalletFromPrivateKey("0x" + key.toString(16).padStart(2, "0").repeat(32), { algorithm: "ed25519" })
    for (const name of [
        "getAddressNonce",
        "getLastBlockNumber",
        "_isPostForkCached",
        "_assertAmountAcceptableOnTargetNode",
        "_getNetworkParametersCached",
        "_chainIdCached",
        "_isSignatureDomainActiveCached",
        "confirm",
    ]) {
        w[name] = demos[name]
    }
    return w
}

/** An SDK-built TLSN identity link carrying `data` as its presentation. */
async function link(n: number, data = HEX, from: any = demos): Promise<any> {
    from.connected = true
    return onTheWire(
        await viaConfirm(() =>
            identities.addWeb2IdentityViaTLSN(
                from,
                "github" as never,
                { version: "0.1.0-alpha.12", data, meta: {} } as never,
                createHash("sha256").update(data).digest("hex"),
                { recv: [], sent: [] } as never,
                [],
                `user${n}`,
                String(1000 + n),
                undefined,
                { legacy: true },
            ),
        ),
    )
}

/** An SDK-built `tlsn_store` of the presentation on request `n`. */
async function store(n: number, from: any = demos): Promise<any> {
    from.connected = true
    const service = new TLSNotaryService(from) as any
    const proof = JSON.stringify({ version: "0.1.0-alpha.12", data: HEX, meta: {} })
    const tokenId = (0xa000 + n).toString(16).padStart(64, "0")
    return onTheWire(await service.createTlsnStoreTransaction(tokenId, proof, "onchain", 2n * OS, 8 + n))
}

/** One after another: viaConfirm reads the one transaction the builder last confirmed. */
async function links(from: number, count: number): Promise<any[]> {
    const built: any[] = []
    for (let i = 0; i < count; i++) built.push(await link(from + i))
    return built
}
const stores = async (count: number) => Promise.all(Array.from({ length: count }, (_, i) => store(i)))

const linkRefusals = (why: string) => logged.filter(m => m.startsWith("[TLSN Identity]") && m.includes(why)).length
const storeRefusals = (why: string) =>
    logged.filter(m => m.includes("tlsn_store presentation refused") && m.includes(why)).length
/** The stores of `txs` refused because the block granted them no check. */
const storesGrantedNone = (txs: any[]) =>
    txs.filter(tx => logged.some(m => m.includes(tx.hash) && m.includes(TLSN_PRESENTATION_BUDGET_SPENT)))

/** Checks the block's apply started, over every transaction it granted some. */
const checksUsed = () => [...caches.tlsnPresentationGrant.values()].reduce((sum: number, c: any) => sum + c.used, 0)

/** The sender of `txs` that block `height` gives its turn last. */
const rankedLast = (height: number, txs: any[]) =>
    txs.map(tx => senderOf(tx)).sort((a, b) => (senderRank(height, a) < senderRank(height, b) ? -1 : 1)).at(-1)

/** The caches the block's apply runs on; prepareEntities returns them. */
let caches: any
const original = {
    prepareEntities: HandleGCR.prepareEntities,
    saveGCREditChanges: HandleGCR.saveGCREditChanges,
    bulkUpdateAssignedTxs: HandleGCR.bulkUpdateAssignedTxs,
}
let saved: { forkConfig: any; lastBlockNumber: number }

const activateAt = (h: number | null) => {
    getSharedState.forkConfig.tlsnProofBudget = { ...getSharedState.forkConfig.tlsnProofBudget, activationHeight: h }
}

/** Applies block `height` on tip `height - 1`, as forging and syncing do. */
function applyBlock(height: number, txs: any[]) {
    getSharedState.lastBlockNumber = height - 1
    tip = height - 1
    return HandleGCR.applyTransactions(txs, false, { height, timestampSec: BLOCK_TIME })
}

beforeEach(() => {
    saved = { forkConfig: getSharedState.forkConfig, lastBlockNumber: getSharedState.lastBlockNumber }
    chainIs(true, 0)
    getSharedState.forkConfig.gasFeeSeparation.activationHeight = null
    getSharedState.forkConfig.nonceEnforcement.activationHeight = 0
    const forks = getSharedState.forkConfig as any
    forks.tlsnVerified = { ...forks.tlsnVerified, activationHeight: 0, ...tlsnVerifiedPayload() }
    activateAt(100)
    getSharedState.lastBlockNumber = 100
    tip = 100
    caches = {
        accounts: new Map([[SENDER, { pubkey: SENDER, balance: 100n * OS, nonce: 7, identities: { web2: {} } }]]),
        storagePrograms: new Map(),
        tlsNotaries: new Map(),
        atomicWorks: new Map(),
        resourceSlots: new Map(),
    }
    ;(HandleGCR as any).prepareEntities = async () => caches
    ;(HandleGCR as any).saveGCREditChanges = async () => {}
    ;(HandleGCR as any).bulkUpdateAssignedTxs = async () => {}
    verifies = 0
    logged.length = 0
    setPresentationVerifierForTests(counting)
})

afterEach(() => {
    getSharedState.forkConfig = saved.forkConfig
    getSharedState.lastBlockNumber = saved.lastBlockNumber
    Object.assign(HandleGCR, original)
    setPresentationVerifierForTests(null)
})

describe("tlsnProofBudget", () => {
    it("ships dormant, loads from genesis, and is scheduled at 0 by the mainnet template and the devnet", () => {
        expect(DEFAULT_FORK_CONFIG.tlsnProofBudget.activationHeight).toBeNull()
        for (const genesis of [template, devnet]) {
            expect(genesis.forks.tlsnProofBudget).toEqual({ activationHeight: 0 })
        }
        expect(MAINNET_FORKS).toContain("tlsnProofBudget")
        // A node boots on the defaults; a genesis that does not declare it keeps them.
        getSharedState.forkConfig = cloneDefaultForkConfig()
        loadForkConfigFromGenesis({ forks: {} })
        expect(getSharedState.forkConfig.tlsnProofBudget.activationHeight).toBeNull()
        loadForkConfigFromGenesis({ forks: { tlsnProofBudget: { activationHeight: 7 } } })
        expect(getSharedState.forkConfig.tlsnProofBudget.activationHeight).toBe(7)
    })

    it("schedules tlsnRefusalAccounting at 0 in both genesis files, and refuses it before nonceIntegrity or tlsnProofBudget", () => {
        for (const genesis of [template, devnet]) {
            expect(genesis.forks.tlsnRefusalAccounting).toEqual({ activationHeight: 0 })
        }
        const refused: [Record<string, number | null>, string][] = [
            [{ nonceIntegrity: null, tlsnProofBudget: 0 }, "nonceIntegrity is not scheduled"],
            [{ nonceIntegrity: 0, tlsnProofBudget: 9 }, "tlsnProofBudget is scheduled only at 9"],
        ]
        for (const [forks, message] of refused) {
            getSharedState.forkConfig = cloneDefaultForkConfig()
            const schedule = Object.fromEntries(
                Object.entries(forks).map(([name, h]) => [name, { activationHeight: h }]),
            )
            expect(() =>
                loadForkConfigFromGenesis({ forks: { ...schedule, tlsnRefusalAccounting: { activationHeight: 5 } } }),
            ).toThrow(`tlsnRefusalAccounting is scheduled at 5 but ${message}`)
        }
        getSharedState.forkConfig = cloneDefaultForkConfig()
        loadForkConfigFromGenesis({
            forks: {
                nonceIntegrity: { activationHeight: 0 },
                tlsnProofBudget: { activationHeight: 5 },
                tlsnRefusalAccounting: { activationHeight: 5 },
            },
        })
        expect(getSharedState.forkConfig.tlsnRefusalAccounting.activationHeight).toBe(5)
    })

    it("verifies no more identity links of a block than its budget; the rest fail without a verify", async () => {
        const block = await links(0, N + 4)
        const out = await applyBlock(101, block)
        expect(new Set(block.map(tx => tx.hash)).size).toBe(N + 4)

        expect(verifies).toBe(N)
        expect(checksUsed()).toBe(N)
        expect(out.failedTxs.sort()).toEqual(block.map(tx => tx.hash).sort())
        expect(linkRefusals(NOTARY)).toBe(N)
        expect(linkRefusals(TLSN_PRESENTATION_BUDGET_SPENT)).toBe(4)
    })

    it("verifies no more stores of a block than its budget; the rest are refused without a verify", async () => {
        const block = await stores(N + 2)
        const out = await applyBlock(101, block)

        expect(verifies).toBe(N)
        expect(checksUsed()).toBe(N)
        expect(out.failedTxs.sort()).toEqual(block.map(tx => tx.hash).sort())
        expect(storeRefusals(NOTARY)).toBe(N)
        expect(storeRefusals(TLSN_PRESENTATION_BUDGET_SPENT)).toBe(2)
    })

    it("grants one sender's stores and links one budget, in block order", async () => {
        // Its links come first in the block, so they get their checks first,
        // though its stores are checked before them.
        const block = [...(await links(0, 6)), ...(await stores(6))]
        await applyBlock(101, block)

        expect(verifies).toBe(N)
        expect(linkRefusals(NOTARY)).toBe(6)
        expect(storeRefusals(NOTARY)).toBe(N - 6)
        expect(storeRefusals(TLSN_PRESENTATION_BUDGET_SPENT)).toBe(12 - N)
        expect(linkRefusals(TLSN_PRESENTATION_BUDGET_SPENT)).toBe(0)
    })

    it("grants a link and a store of different senders from the one budget", async () => {
        const second = await wallet(0x22)
        caches.accounts.set(second.getAddress(), {
            pubkey: second.getAddress(),
            balance: 100n * OS,
            nonce: 7,
            identities: { web2: {} },
        })
        // The stores are checked before any link, yet the other sender's
        // link keeps the check of its turn.
        const block = [await link(0, HEX, second), ...(await stores(N))]
        await applyBlock(101, block)

        expect(verifies).toBe(N)
        expect(linkRefusals(NOTARY)).toBe(1)
        expect(linkRefusals(TLSN_PRESENTATION_BUDGET_SPENT)).toBe(0)
        expect(storeRefusals(NOTARY)).toBe(N - 1)
        expect(storeRefusals(TLSN_PRESENTATION_BUDGET_SPENT)).toBe(1)
        expect(checksUsed()).toBe(N)
    })

    it("grants N of N + 1 senders with one store each, and which N changes with the block's height", async () => {
        const block: any[] = []
        for (let i = 0; i <= N; i++) block.push(await store(i, await wallet(0x31 + i)))
        let other = 102
        while (rankedLast(other, block) === rankedLast(101, block)) other++

        for (const height of [101, other]) {
            logged.length = 0
            verifies = 0
            await applyBlock(height, block)

            expect(verifies).toBe(N)
            expect(storeRefusals(NOTARY)).toBe(N)
            expect(storesGrantedNone(block).map(tx => senderOf(tx))).toEqual([rankedLast(height, block)])
        }
    })

    it("keeps a link's check when it is refused before the verify: it goes to no other transaction", async () => {
        const block = [await link(100, "zz"), await link(101, "ab".repeat(70_000)), ...(await links(0, N))]
        await applyBlock(101, block)

        expect(linkRefusals("not hex")).toBe(1)
        expect(linkRefusals("larger than")).toBe(1)
        expect(verifies).toBe(N - 2)
        expect(checksUsed()).toBe(N - 2)
        expect(linkRefusals(NOTARY)).toBe(N - 2)
        expect(linkRefusals(TLSN_PRESENTATION_BUDGET_SPENT)).toBe(2)
    })

    it("gives every block its own budget", async () => {
        await applyBlock(101, await links(0, N))
        await applyBlock(102, await links(N, N + 1))

        expect(verifies).toBe(2 * N)
        expect(linkRefusals(TLSN_PRESENTATION_BUDGET_SPENT)).toBe(1)
    })

    it("meters neither a dry run nor a check outside a block's apply", async () => {
        getSharedState.lastBlockNumber = 100
        const linkTxs = await links(0, N + 2)
        const storeTxs = await stores(N + 2)
        for (const tx of linkTxs) {
            // The RPC confirm path: a simulated apply on caches of its own.
            expect((await HandleGCR.applyTransaction(caches, tx, false, true)).success).toBe(false)
            // An identity edit judged with the block's time but without the block's caches.
            const edit = (await generateGcrEdits(tx)).find(e => e.type === "identity")
            const result = await withBlockTime(BLOCK_TIME, () => applyTLSNIdentityAdd(structuredClone(edit), caches.accounts.get(SENDER)))
            expect(result.message).toContain(NOTARY)
        }
        for (const tx of storeTxs) {
            const admitted = tlsnAdmissionCopy(tx)
            expect(admitted.ok === false && admitted.reason).toContain(NOTARY)
        }

        expect(verifies).toBe(3 * (N + 2))
        expect(caches.tlsnPresentationGrant).toBeUndefined()
    })

    it("checks every presentation below the fork height", async () => {
        activateAt(101)
        const block = [...(await links(0, N + 2)), ...(await stores(N + 2))]
        await applyBlock(101, block)

        expect(verifies).toBe(2 * (N + 2))
        expect(caches.tlsnPresentationGrant).toBeUndefined()
        expect(linkRefusals(TLSN_PRESENTATION_BUDGET_SPENT) + storeRefusals(TLSN_PRESENTATION_BUDGET_SPENT)).toBe(0)
    })

    it("checks every presentation when the fork is not scheduled", async () => {
        activateAt(null)
        await applyBlock(101, await links(0, N + 2))

        expect(verifies).toBe(N + 2)
        expect(caches.tlsnPresentationGrant).toBeUndefined()
    })
})

describe("the block's grant of presentation checks", () => {
    const A = "0x" + "aa".repeat(32)
    const B = "0x" + "bb".repeat(32)
    const identityTx = (hash: string, from: string, nonce: number, edits: [string, string][]): any => ({
        hash,
        content: {
            type: "identity",
            from_ed25519_address: from,
            nonce,
            gcr_edits: edits.map(([context, operation]) => ({ type: "identity", context, operation, account: from })),
        },
    })
    const storeTx = (hash: string, from: string, nonce: number, args?: unknown[]): any => ({
        hash,
        content: {
            type: "native",
            from_ed25519_address: from,
            nonce,
            data: [
                "native",
                {
                    nativeOperation: "tlsn_store",
                    args: args ?? ["00".repeat(32), JSON.stringify({ version: "0.1.0-alpha.12", data: HEX }), "onchain"],
                },
            ],
            gcr_edits: [],
        },
    })
    // A: 3, 3 and 1 presentations; B: 1 and 4. Only "tlsnadd" edits count.
    const block = [
        identityTx("a1", A, 1, [["tlsn", "add"], ["tls", "nadd"], ["tlsn", "add"], ["web2", "add"], ["tlsn", "remove"]]),
        identityTx("a2", A, 2, [["tlsn", "add"], ["tlsn", "add"], ["tlsn", "add"]]),
        storeTx("a3", A, 3),
        { hash: "a4", content: { type: "native", from_ed25519_address: A, nonce: 4, gcr_edits: [{ type: "nonce" }] } },
        storeTx("b1", B, 1),
        identityTx("b2", B, 2, [["tlsn", "add"], ["tlsn", "add"], ["tlsn", "add"], ["tlsn", "add"]]),
        identityTx("x1", "", 1, [["tlsn", "add"]]),
    ] as any[]
    const firstAt = (sender: string) => {
        let height = 101
        while (senderRank(height, sender) > senderRank(height, sender === A ? B : A)) height++
        return height
    }
    const limits = (height: number) =>
        Object.fromEntries([...grantPresentationChecks(block, height)].map(([hash, c]) => [hash, c.limit]))

    it("gives each transaction all the checks it can use or none, and a sender whose next does not fit no more", () => {
        // A first: a1, b1, a2, then b2 does not fit and B stops, then a3.
        expect(limits(firstAt(senderOf(block[0])))).toEqual({ a1: 3, b1: 1, a2: 3, a3: 1 })
        // B first: b1, a1, b2, then a2 does not fit and A stops, a3 with it.
        expect(limits(firstAt(senderOf(block[4])))).toEqual({ b1: 1, a1: 3, b2: 4 })
        for (const height of [101, 102, 103]) {
            const grant = grantPresentationChecks(block, height)
            expect([...grant.values()].reduce((sum, c) => sum + c.limit, 0)).toBeLessThanOrEqual(N)
            expect([...grant.values()].every(c => c.used === 0)).toBe(true)
        }
    })

    it("gives a transaction outside the grant no check, and none is metered without a grant", () => {
        const grant = grantPresentationChecks(block, 101)
        expect(grantedChecks(grant, "x1")).toEqual({ used: 0, limit: 0 })
        expect(grantedChecks(grant, "a4")).toEqual({ used: 0, limit: 0 })
        expect(grantedChecks(undefined, "a1")).toBeUndefined()
    })

    it("excludes invalid-argument stores only when tlsnRefusalAccounting and tlsnVerified are active", () => {
        const invalid = [
            storeTx("bad-token", A, 1, ["bad", JSON.stringify({ version: "0.1.0-alpha.12", data: HEX }), "onchain"]),
            storeTx("bad-storage", A, 2, ["00".repeat(32), JSON.stringify({ version: "0.1.0-alpha.12", data: HEX }), "ipfs"]),
            storeTx("bad-proof", B, 1, ["00".repeat(32), "{}", "onchain"]),
        ]
        const valid = storeTx("good", B, 2)

        // Dormant tlsnRefusalAccounting (default): preserves pre-fork grant behavior even with tlsnVerified active.
        expect(DEFAULT_FORK_CONFIG.tlsnRefusalAccounting.activationHeight).toBeNull()
        const preAccounting = grantPresentationChecks([...invalid, valid], 101)
        for (const tx of invalid) expect(preAccounting.get(tx.hash)).toEqual({ used: 0, limit: 1 })
        expect(preAccounting.get("good")).toEqual({ used: 0, limit: 1 })

        // Active tlsnRefusalAccounting + tlsnVerified: invalid-argument stores get no slot.
        getSharedState.forkConfig.tlsnRefusalAccounting = { ...getSharedState.forkConfig.tlsnRefusalAccounting, activationHeight: 100 }
        const postFork = grantPresentationChecks([...invalid, valid], 101)
        for (const tx of invalid) expect(postFork.has(tx.hash)).toBe(false)
        expect(postFork.get("good")).toEqual({ used: 0, limit: 1 })

        // Dormant tlsnVerified: grantPresentationChecks counts every tlsn_store.
        getSharedState.forkConfig.tlsnVerified = { ...getSharedState.forkConfig.tlsnVerified, activationHeight: null }
        const preFork = grantPresentationChecks([...invalid, valid], 101)
        for (const tx of invalid) expect(preFork.get(tx.hash)).toEqual({ used: 0, limit: 1 })
        expect(preFork.get("good")).toEqual({ used: 0, limit: 1 })
    })

    it("under tlsnRefusalAccounting grants the stores before the free identity links", () => {
        const key = (i: number) => "0x" + i.toString(16).padStart(2, "0").repeat(32)
        // Two links of 4 checks each would take the whole budget ahead of the store.
        const links = [identityTx("l1", key(1), 1, Array(4).fill(["tlsn", "add"])), identityTx("l2", key(2), 1, Array(4).fill(["tlsn", "add"]))]
        const store = storeTx("s1", key(3), 1)
        const before = grantPresentationChecks([...links, store], 101)
        expect([...before.values()].reduce((sum, c) => sum + c.limit, 0)).toBeLessThanOrEqual(N)

        getSharedState.forkConfig.tlsnRefusalAccounting = { ...getSharedState.forkConfig.tlsnRefusalAccounting, activationHeight: 100 }
        for (const height of [101, 102, 103, 104]) {
            const grant = grantPresentationChecks([...links, store], height)
            expect(grant.get("s1")).toEqual({ used: 0, limit: 1 })
            expect(grant.size).toBe(2)
        }

        // Nine stores from nine senders: the ninth does not fit, and its sender's link gets no turn after.
        const stores = Array.from({ length: 9 }, (_, i) => storeTx(`s${i + 10}`, key(i + 10), 1))
        const late = stores.map(tx => ({ tx, link: identityTx(`l${tx.hash}`, tx.content.from_ed25519_address, 2, [["tlsn", "add"]]) }))
        const grant = grantPresentationChecks([...stores, ...late.map(l => l.link)], 101)
        const left = stores.filter(tx => !grant.has(tx.hash))
        expect(left).toHaveLength(1)
        expect(grant.has(`l${left[0].hash}`)).toBe(false)
        expect(grant.size).toBe(8)
    })

    it("under tlsnRefusalAccounting keeps a sender's stores after its link behind that link", () => {
        getSharedState.forkConfig.tlsnRefusalAccounting = { ...getSharedState.forkConfig.tlsnRefusalAccounting, activationHeight: 100 }
        // A link at nonce 1, then N stores: the stores alone would fill the budget.
        const block = [
            identityTx("link", A, 1, [["tlsn", "add"]]),
            ...Array.from({ length: N }, (_, i) => storeTx(`after${i}`, A, i + 2)),
        ]
        for (const height of [101, 102, 103]) {
            const grant = grantPresentationChecks(block, height)
            expect(grant.get("link")).toEqual({ used: 0, limit: 1 })
            expect([...grant.keys()]).toEqual(["link", ...Array.from({ length: N - 1 }, (_, i) => `after${i}`)])
        }
        // A store before the link still takes its turn ahead of other senders' links.
        const lead = [storeTx("first", B, 1), identityTx("then", B, 2, Array(N).fill(["tlsn", "add"]))]
        const grant = grantPresentationChecks(lead, 101)
        expect(grant.get("first")).toEqual({ used: 0, limit: 1 })
        expect(grant.has("then")).toBe(false)
    })
})

describe("charging stores refused in prepareTlsnTransitions under tlsnRefusalAccounting", () => {
    it("charges fee and nonce only when both nonceIntegrity and tlsnRefusalAccounting are active", async () => {
        const block = await stores(N + 2) // nonces 8..17

        // Active nonceIntegrity, dormant tlsnRefusalAccounting: preserves pre-fork behavior (0 fee, nonce unchanged).
        getSharedState.forkConfig.nonceIntegrity = { ...getSharedState.forkConfig.nonceIntegrity, activationHeight: 100 }
        getSharedState.forkConfig.tlsnRefusalAccounting = { ...getSharedState.forkConfig.tlsnRefusalAccounting, activationHeight: null }
        const dormant = await applyBlock(101, block)
        expect(dormant.failedTxs).toHaveLength(N + 2)
        expect(dormant.nonceChargedTxs).toEqual([])
        expect(caches.accounts.get(SENDER).nonce).toBe(7)
        expect(caches.accounts.get(SENDER).balance).toBe(100n * OS)

        // Active tlsnRefusalAccounting, dormant nonceIntegrity: refused before apply, 0 fee, nonce unchanged.
        getSharedState.forkConfig.nonceIntegrity = { ...getSharedState.forkConfig.nonceIntegrity, activationHeight: null }
        getSharedState.forkConfig.tlsnRefusalAccounting = { ...getSharedState.forkConfig.tlsnRefusalAccounting, activationHeight: 100 }
        const pre = await applyBlock(101, block)
        expect(pre.failedTxs).toHaveLength(N + 2)
        expect(pre.nonceChargedTxs).toBeUndefined()
        expect(caches.accounts.get(SENDER).nonce).toBe(7)
        expect(caches.accounts.get(SENDER).balance).toBe(100n * OS)

        // Both nonceIntegrity and tlsnRefusalAccounting active: every refused store pays its 1 DEM gas fee + nonce (no 2 DEM burn).
        getSharedState.forkConfig.nonceIntegrity = { ...getSharedState.forkConfig.nonceIntegrity, activationHeight: 100 }
        const post = await applyBlock(101, block)
        expect(post.failedTxs).toHaveLength(N + 2)
        expect(post.nonceChargedTxs).toEqual(block.map(tx => tx.hash))
        expect(caches.accounts.get(SENDER).nonce).toBe(7 + N + 2)
        expect(caches.accounts.get(SENDER).balance).toBe(100n * OS - BigInt(N + 2) * OS)
    })
})

describe("the presentation gate under a transaction's granted checks", () => {
    const clock = { height: 100, blockTimeSec: BLOCK_TIME }

    it("counts a verify that throws, and refuses past the grant without running the verifier", () => {
        setPresentationVerifierForTests({
            wasmSha256: TLSN_VERIFY_WASM_SHA256,
            verify: () => {
                verifies++
                throw new Error("verifier trapped")
            },
        })
        const checks = { used: 0, limit: 1 }
        expect(() => judgePresentation(HEX, clock, checks)).toThrow(TlsnVerifierUnavailableError)
        expect(checks.used).toBe(1)

        // A second call of a transaction granted one check.
        // Not the presentation's fault: a later block grants checks again.
        expect(judgePresentation(HEX, clock, checks)).toEqual({ ok: false, reason: TLSN_PRESENTATION_BUDGET_SPENT, afterVerify: true })
        expect(checks.used).toBe(1)
        expect(judgePresentation(HEX, clock, { used: 0, limit: 0 })).toEqual({
            ok: false,
            reason: TLSN_PRESENTATION_BUDGET_SPENT,
            afterVerify: true,
        })
        expect(verifies).toBe(1)
    })

    it("uses no check on a refusal that needs no verify, and none without the block's checks", () => {
        const checks = { used: 0, limit: N }
        expect(judgePresentation("zz", clock, checks).ok).toBe(false)
        expect(judgePresentation("", clock, checks).ok).toBe(false)
        expect(checks.used).toBe(0)
        expect(verifies).toBe(0)

        for (let n = 0; n < N + 2; n++) expect(judgePresentation(HEX, clock).ok).toBe(false)
        expect(verifies).toBe(N + 2)
    })
})
