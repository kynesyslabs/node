/**
 * The TLSNotary presentation checks broadcasts start: an identity link sent
 * to the RPC (handleExecuteTransaction) or gossiped (checkIdentityAdmission
 * in "gossip" mode), and a tlsn_store sent to the RPC (tlsnAdmissionCopy).
 * At most two run at once, a transaction refused for its presentation is
 * not checked again, one refused after the verifier returned for a reason a
 * later block may lift (a store's token row among them) is not checked again
 * until the tip moves (each while among the last 4096 kept), except a store
 * whose attestation is from the future, which is checked again, and a store
 * refused as stale, which is checked again once the wall clock reads earlier
 * than when it was refused. One refused by the simulation or the staked check
 * after its check passed is not checked again until the tip moves, unless the
 * refusal came from a throw or a failed state read. One refused by the pool
 * after its check passed is not kept as refused: resent at the tip its check
 * passed at, it reuses that pass, with no slot or verifier (a store's attested
 * time is judged again by the wall clock), and the pool judges it again; at a
 * new tip it is checked again, and each tip keeps at most 4096 passes.
 * A transaction outside the pool's age window is refused before any
 * check. Bytes the verifier cannot decode get no verifier
 * instance. A transaction the node holds or applied is refused at the RPC before it is
 * checked again. The consensus merge and block apply check every
 * presentation they are given.
 *
 * The verifier is the pinned wasm; its instances are counted. Every test
 * uses transactions of its own, so no test sees another's refused hashes.
 */
import { afterEach, beforeEach, describe, expect, it, jest, mock, setSystemTime, spyOn } from "bun:test"
import { createHash } from "node:crypto"
import { existsSync, readdirSync, readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { StateReadError } from "@/libs/blockchain/gcr/stateReadError"

const quiet = () => ({
    __esModule: true,
    default: { debug: () => {}, info: () => {}, warn: () => {}, warning: () => {}, error: () => {}, only: () => {} },
})
mock.module("src/utilities/logger", quiet)
mock.module("@/utilities/logger", quiet)

const HEAD = 500
/** The hashes the chain and this node's mempool hold. */
const onChain = new Set<string>()
const pooled = new Set<string>()
mock.module("src/libs/blockchain/chain", () => ({
    __esModule: true,
    default: { getLastBlockNumber: async () => HEAD, checkTxExists: async (hash: string) => onChain.has(hash) },
}))
mock.module("src/libs/blockchain/mempool", () => ({
    __esModule: true,
    default: {
        nextBlockRef: () => HEAD + 1,
        checkTransactionByHash: async (hash: string) => (pooled.has(hash) ? { hash } : null),
        pendingNonceRefusal: async () => null,
    },
}))
mock.module("@/libs/blockchain/validation/validityData", () => ({
    verifyValidityDataSignature: async () => true,
    signValidityData: async () => {
        throw new Error("not signed in this test")
    },
}))
const submitted: string[] = []
/** While set, the insert refuses with `refusal`, or throws. */
const insert = { refusal: null as string | null, throws: false }
mock.module("@/libs/network/txSubmission", () => ({
    gossipSizeRefusal: () => null,
    submitValidatedTx: async (_v: unknown, tx: { hash: string }) => {
        if (insert.throws) throw new Error("database down")
        if (insert.refusal !== null) return { ok: false, error: insert.refusal }
        // As Mempool.addTransaction refuses a hash it holds.
        if (pooled.has(tx.hash)) return { ok: false, error: "Transaction already in mempool" }
        submitted.push(tx.hash)
        pooled.add(tx.hash)
        return { ok: true, published: true, confirmationBlock: HEAD + 1 }
    },
}))

/** What the chain holds, as the TLSN rules read it. */
const chain = {
    tipTimeSec: 0,
    requests: new Map<string, Record<string, unknown>>(),
    /** While set, tip reads wait on it: concurrent checks overlap there. */
    gate: null as Promise<void> | null,
    tipFails: false,
    failedTipReads: 0,
    /** Set when the vectors' attestation already linked an identity. */
    attestationUsed: false,
    /** While set, tlsn_request reads wait on it. */
    requestGate: null as Promise<void> | null,
}
/** The chain reads checks start: how many, how many are in flight, the most in flight at once, and link reads. */
const reads = { started: 0, inFlight: 0, most: 0, linkHits: 0 }
async function reading<T>(read: () => Promise<T>): Promise<T> {
    reads.started++
    reads.most = Math.max(reads.most, ++reads.inFlight)
    try {
        return await read()
    } finally {
        reads.inFlight--
    }
}
const chainReads = () => ({
    findTlsnRequest: (hash: string) =>
        reading(async () => {
            if (chain.requestGate) await chain.requestGate
            return chain.requests.get(hash) ?? null
        }),
    findTlsnLinkedToken: async () => null,
    findTlsnLinkHits: () =>
        reading(async () => {
            reads.linkHits++
            return { userIdLinked: false, attestationUsed: chain.attestationUsed }
        }),
    tipBlockTimestampSec: () =>
        reading(async () => {
            if (chain.gate) await chain.gate
            if (chain.tipFails) {
                chain.failedTipReads++
                throw new StateReadError("tip block", "database down")
            }
            return chain.tipTimeSec
        }),
})
mock.module("@/libs/tlsnotary/tlsnChainReads", chainReads)
mock.module("./tlsnChainReads", chainReads)

// The RPC checks the validity data names this node's key.
const { getUnifiedCryptoInstance, uint8ArrayToHex } = await import("@kynesyslabs/demosdk/encryption")
const OUR_KEY = new Uint8Array(32).fill(0xaa)
;((getUnifiedCryptoInstance as any)() as any).getIdentity = async () => ({ publicKey: OUR_KEY })

const { cloneDefaultForkConfig } = await import("@/forks/forkConfig")
const { getSharedState } = await import("@/utilities/sharedState")
const { withBlockTime } = await import("@/libs/blockchain/gcr/applyTime")
const { default: HandleGCR } = await import("@/libs/blockchain/gcr/handleGCR")
const { tlsnAdmissionCopy, prepareTlsnTransitions } = await import("@/libs/blockchain/gcr/tlsnTransitions")
const { checkIdentityAdmission, IDENTITY_ADMISSION_TIMEOUT_MS } = await import(
    "@/libs/blockchain/validation/identityAdmission"
)
const { handleExecuteTransaction } = await import("@/libs/network/endpointExecution")
const { default: handleIdentityRequest } = await import("@/libs/network/routines/transactions/handleIdentityRequest")
const { Referrals } = await import("@/features/incentive/referrals")
/** The referral lookup a link with a referral code makes: while `gate` is set it waits on it, then finds a referrer other than the sender. */
const referrals = { gate: null as Promise<void> | null, lookups: 0 }
spyOn(Referrals, "findAccountByReferralCode").mockImplementation(async () => {
    referrals.lookups++
    if (referrals.gate) await referrals.gate
    return { pubkey: "ee".repeat(32) } as never
})
const constants: Record<string, unknown> = await import("@/utilities/constants")
const { verifyTLSNProof } = await import("./verifier")
const { TLSN_VERIFY_WASM_SHA256, loadTlsnVerifier } = await import("./wasmVerifier")
const { judgePresentation, setPresentationVerifierForTests } = await import("./presentationGate")
const { startBroadcastCheck: startCheck, refusedAfterCheck, inBroadcastCheck, NOT_IN_TIME } = await import(
    "./broadcastChecks"
)
const { getMempoolLimits, rejectMessage } = await import("@/libs/blockchain/mempoolLimits")
const { STORED_PROOF_ENVELOPE_CHARS } = await import("./storedPresentation")
const { default: GCR } = await import("src/libs/blockchain/gcr/gcr")
/** A slot for the transaction `hash`, signed now. */
const startBroadcastCheck = (hash: string) => startCheck({ hash, content: { timestamp: Date.now() } } as never)
const tlsnRoutines = (await import("@/libs/blockchain/gcr/gcr_routines/GCRTLSNotaryRoutines")).GCRTLSNotaryRoutines
const { TLSN_IDENTITY_ENDPOINTS, parseBindValue, setTlsnIdentityEndpointsForTests } = await import(
    "./identityPolicy"
)

const AT_ONCE = 2
const VECTORS = join(dirname(fileURLToPath(import.meta.url)), "../../../testing/tlsn-vectors")
const vectorFile = (name: string, file: string) => readFileSync(join(VECTORS, name, file))
const GITHUB = {
    hex: vectorFile("valid-github", "presentation.bin").toString("hex"),
    meta: JSON.parse(vectorFile("valid-github", "meta.json").toString("utf8")),
    output: JSON.parse(vectorFile("valid-github", "output.json").toString("utf8")),
}
const BIND = parseBindValue(GITHUB.meta.expect.bind)!
const SENDER = BIND.sender
const ATTESTED = GITHUB.output.time as number
const TRUSTED_K256: string = JSON.parse(readFileSync(join(VECTORS, "trusted-notary-keys.json"), "utf8")).find(
    (k: { alg: string }) => k.alg === "k256",
).publicKey
const CLAIM = (() => {
    const recv = Buffer.from(GITHUB.output.recv, "hex").toString("latin1")
    const body = JSON.parse(recv.slice(recv.indexOf("\r\n\r\n") + 4))
    return { username: String(body.login), userId: String(body.id) }
})()
/** 64 hex characters whose first field, the notary signature, overruns them. */
const JUNK = "5a".repeat(32)
/** 14 KB of hex characters, no presentation. */
const JUNK_14K = Array.from({ length: 219 }, (_, i) => createHash("sha256").update(String(i)).digest("hex")).join("")
/** 64 hex characters: a complete, empty signature, then bytes that do not decode. */
const DECODE_JUNK = "01" + "00".repeat(8) + "5a".repeat(23)
/** A presentation whose decode allocates past the wasm's memory cap: the wasm traps. */
const TRAP = vectorFile("alloc-bomb-recv-total", "presentation.bin").toString("hex")

/** Verifier instances made, counted on the pinned verifier itself. */
let verifyCalls = 0
const pinned = loadTlsnVerifier() as any
const instantiate = pinned.instantiate.bind(pinned)
pinned.instantiate = () => {
    verifyCalls++
    return instantiate()
}

let seq = 0
const nextHash = () => (++seq).toString(16).padStart(64, "0")

/** A TLSN identity link from the vectors' sender, signed now; every call is a new transaction. */
function link(hex: string, claim = CLAIM): any {
    return {
        hash: nextHash(),
        blockNumber: HEAD + 1,
        content: {
            type: "identity",
            timestamp: Date.now(),
            from: SENDER,
            from_ed25519_address: SENDER,
            reference_block: HEAD,
            data: [
                "identity",
                {
                    method: "tlsn_identity_assign",
                    context: "tlsn",
                    payload: {
                        context: "github",
                        proof: { version: "0.1.0-alpha.12", data: hex, meta: {} },
                        ...claim,
                    },
                },
            ],
        },
    }
}

/** A tlsn_store on the vectors' request, signed now; every call is a new transaction. */
function store(hex: string): any {
    return {
        hash: nextHash(),
        content: {
            type: "native",
            timestamp: Date.now(),
            from: SENDER,
            from_ed25519_address: SENDER,
            data: [
                "native",
                {
                    nativeOperation: "tlsn_store",
                    args: [BIND.requestTxHash, JSON.stringify({ version: "0.1.0-alpha.12", data: hex }), "onchain"],
                },
            ],
        },
    }
}

/** The RPC broadcast of `tx` with validity data this node signed. */
const broadcast = (tx: any) =>
    handleExecuteTransaction(
        {
            data: { valid: true, reference_block: HEAD, message: "", transaction: tx },
            signature: { type: "ed25519", data: "bb".repeat(64) },
            rpc_public_key: { type: "ed25519", data: uint8ArrayToHex(OUR_KEY) },
        } as any,
        SENDER,
    ) as Promise<any>

/** Holds every tip read until the returned function is called. */
function holdTipReads(): () => void {
    let open = () => {}
    chain.gate = new Promise<void>(resolve => {
        open = resolve
    })
    return () => {
        chain.gate = null
        open()
    }
}

/** Holds every tlsn_request read until the returned function is called. */
function holdRequestReads(): () => void {
    let open = () => {}
    chain.requestGate = new Promise<void>(resolve => {
        open = resolve
    })
    return () => {
        chain.requestGate = null
        open()
    }
}

/** Holds every referral lookup until the returned function is called. */
function holdReferralLookups(): () => void {
    let open = () => {}
    referrals.gate = new Promise<void>(resolve => {
        open = resolve
    })
    return () => {
        referrals.gate = null
        open()
    }
}

/** A TLSN identity link like `link`'s, with a referral code: its check starts after the referral lookup. */
const referredLink = (hex: string) => link(hex, { ...CLAIM, referralCode: "REFCODE" } as never)

/** bun's fake timers; its typings predate advanceTimersByTime and getTimerCount. */
const clock = jest as unknown as {
    useFakeTimers(): void
    useRealTimers(): void
    advanceTimersByTime(ms: number): void
    getTimerCount(): number
}

/**
 * Runs pending promise callbacks. Under fake timers (clock.useFakeTimers) no
 * timer fires until the test advances the clock, so this is how those tests wait.
 */
async function flush(rounds = 2_000): Promise<void> {
    for (let i = 0; i < rounds; i++) await Promise.resolve()
}

/** A broadcast's verdict: `retryable` as an RPC reply's `extra` carries it. */
type Verdict = { ok: boolean; reason: string; retryable?: boolean }
/** The verdict of `tx` broadcast to the RPC, as the gossip intake reports one. */
async function viaRpc(tx: any): Promise<Verdict> {
    const reply = await broadcast(tx)
    return { ok: reply.success, reason: reply.extra?.message ?? "", retryable: reply.extra?.retryable }
}
/** The verdict of `tx` gossiped to this node. */
async function viaGossip(tx: any): Promise<Verdict> {
    const verdict = await checkIdentityAdmission(tx, IDENTITY_ADMISSION_TIMEOUT_MS, "gossip" as never)
    return verdict.ok === false ? { ok: false, reason: verdict.reason } : { ok: true, reason: "" }
}
/** Takes both slots, if free, and frees them: true when both were free. */
function slotsFree(): boolean {
    const slots = [startBroadcastCheck(nextHash()), startBroadcastCheck(nextHash())]
    for (const slot of slots) if (slot.ok) slot.end()
    return slots.every(slot => slot.ok)
}
/** Takes both slots; the returned function frees them. A broadcast that needed one meanwhile is refused as busy. */
function holdSlots(): () => void {
    const slots = [startBroadcastCheck(nextHash()), startBroadcastCheck(nextHash())]
    expect(slots.every(slot => slot.ok)).toBe(true)
    return () => {
        for (const slot of slots) if (slot.ok) slot.end()
    }
}

const settle = (ms = 30) => new Promise(resolve => setTimeout(resolve, ms))
async function until(done: () => boolean): Promise<void> {
    for (let i = 0; i < 200 && !done(); i++) await settle(5)
    expect(done()).toBe(true)
}

const BUSY = "send the transaction again shortly"
const REFUSED_BEFORE = "this node refused this transaction for its TLSNotary presentation and does not check it again"
const REFUSED_AT_TIP =
    "this node refused this transaction for its TLSNotary presentation at this block; send it again after the next block"
const UNTRUSTED_KEY = "not signed by a notary key the chain trusts at this height"

/**
 * Broadcasts `tx` to the RPC `times` times at the tip: the first is checked
 * and refused with `reason`, the others are refused unchecked and may be
 * sent again after the next block.
 */
async function refusedUntilTipMoves(tx: any, reason: string, times = 20): Promise<void> {
    const before = verifyCalls
    const first = await broadcast(tx)
    expect(first.success).toBe(false)
    expect(first.extra.message).toContain(reason)
    expect(first.extra.retryable).toBeUndefined()
    for (let i = 1; i < times; i++) {
        const again = await broadcast(tx)
        expect(again.success).toBe(false)
        expect(again.extra.message).toContain(REFUSED_AT_TIP)
        expect(again.extra.retryable).toBe(true)
    }
    expect(verifyCalls).toBe(before + 1)
    expect(submitted).toHaveLength(0)
}

/** Gives the vectors' notary key the block range `range`. */
function notaryKeyRange(range: { validFrom?: number; validUntil?: number }): void {
    getSharedState.forkConfig.tlsnVerified = {
        ...getSharedState.forkConfig.tlsnVerified,
        notaryKeys: [{ id: "spike-notary-k", alg: "k256", hex: TRUSTED_K256, ...range }],
    } as never
}

const saved = {
    forkConfig: getSharedState.forkConfig,
    lastBlockNumber: getSharedState.lastBlockNumber,
    PROD: getSharedState.PROD,
    prepareEntities: HandleGCR.prepareEntities,
    applyTransaction: HandleGCR.applyTransaction,
    validatorsAt: GCR.getGCRValidatorsAtBlock,
}
beforeEach(() => {
    getSharedState.forkConfig = cloneDefaultForkConfig()
    getSharedState.forkConfig.tlsnVerified = {
        ...getSharedState.forkConfig.tlsnVerified,
        activationHeight: 0,
        notaryKeys: [{ id: "spike-notary-k", alg: "k256", hex: TRUSTED_K256 }],
        verifierWasmSha256: TLSN_VERIFY_WASM_SHA256,
        maxPresentationBytes: 65536,
        freshnessWindowSec: 3600,
        futureSkewSec: 60,
    } as never
    getSharedState.lastBlockNumber = HEAD
    getSharedState.PROD = false
    ;(HandleGCR as any).prepareEntities = async () => ({})
    ;(HandleGCR as any).applyTransaction = async () => ({ success: true, message: "" })
    const { server, method, path } = GITHUB.meta.expect
    setTlsnIdentityEndpointsForTests({ github: { ...TLSN_IDENTITY_ENDPOINTS.github, server, method, path } })
    chain.requests.set(BIND.requestTxHash, {
        tokenId: BIND.requestTxHash,
        owner: SENDER,
        domain: server,
        proof: null,
        storageType: null,
        txhash: BIND.requestTxHash,
        proofTimestamp: "0",
        status: "pending",
        requestHeight: 400,
        expiresAtHeight: 900,
        attestationId: null,
        storedAtHeight: null,
    })
    chain.tipTimeSec = ATTESTED + 120
    chain.gate = null
    chain.tipFails = false
    chain.failedTipReads = 0
    chain.attestationUsed = false
    chain.requestGate = null
    referrals.gate = null
    referrals.lookups = 0
    Object.assign(reads, { started: 0, inFlight: 0, most: 0, linkHits: 0 })
    submitted.length = 0
    insert.refusal = null
    insert.throws = false
    onChain.clear()
    pooled.clear()
    verifyCalls = 0
    setPresentationVerifierForTests(null)
})
afterEach(() => {
    clock.useRealTimers()
    chain.gate = null
    chain.requestGate = null
    referrals.gate = null
    getSharedState.forkConfig = saved.forkConfig
    getSharedState.lastBlockNumber = saved.lastBlockNumber
    getSharedState.PROD = saved.PROD
    ;(HandleGCR as any).prepareEntities = saved.prepareEntities
    ;(HandleGCR as any).applyTransaction = saved.applyTransaction
    ;(GCR as any).getGCRValidatorsAtBlock = saved.validatorsAt
    setPresentationVerifierForTests(null)
    setTlsnIdentityEndpointsForTests(null)
})

describe("TLSN identity links broadcast to the RPC", () => {
    it("runs at most two presentation checks at once; the other broadcasts are refused unchecked and may be sent again", async () => {
        const tx = link(DECODE_JUNK)
        const release = holdTipReads()
        const replies = Array.from({ length: 8 }, () => broadcast(tx))
        await settle()
        release()
        const out = await Promise.all(replies)

        expect(verifyCalls).toBe(AT_ONCE)
        expect(constants.TLSN_BROADCAST_CHECKS_AT_ONCE).toBe(AT_ONCE)
        expect(out.every(r => r.success === false)).toBe(true)
        const busy = out.filter(r => r.extra?.retryable === true)
        expect(busy).toHaveLength(8 - AT_ONCE)
        for (const r of busy) expect(r.extra.message).toContain(BUSY)
        expect(submitted).toHaveLength(0)
    })

    it("does not check a transaction again once it was refused for its presentation", async () => {
        const tx = link(DECODE_JUNK)
        const first = await broadcast(tx)
        expect(first.success).toBe(false)
        expect(first.extra.message).toContain("Proof verification failed")
        expect(verifyCalls).toBe(1)

        for (let i = 0; i < 5; i++) {
            const again = await broadcast(tx)
            expect(again.success).toBe(false)
            expect(again.extra.message).toContain(REFUSED_BEFORE)
            expect(again.extra.retryable).toBeUndefined()
        }
        expect(verifyCalls).toBe(1)
    })

    it("frees a slot when its check ends, and checks a broadcast refused as busy when it is sent again", async () => {
        const held = link(DECODE_JUNK)
        const late = link(DECODE_JUNK)
        const release = holdTipReads()
        const running = [broadcast(held), broadcast(held)]
        await settle()

        const busy = await broadcast(late)
        expect(busy.success).toBe(false)
        expect(busy.extra.retryable).toBe(true)
        expect(busy.extra.message).toContain(BUSY)
        expect(verifyCalls).toBe(0)

        release()
        await Promise.all(running)
        expect(verifyCalls).toBe(2)

        const checked = await broadcast(late)
        expect(checked.extra.message).toContain("Proof verification failed")
        expect(verifyCalls).toBe(3)
    })

    it("admits a valid presentation", async () => {
        const tx = link(GITHUB.hex)
        const reply = await broadcast(tx)
        expect(reply.success).toBe(true)
        expect(reply.extra.message).toContain("TLSNotary presentation verified")
        expect(submitted).toEqual([tx.hash])
        expect(verifyCalls).toBe(1)
    })

    it("does not check again until the tip moves a presentation refused for being later than the block time plus the skew, and admits it at a later tip", async () => {
        const tx = link(GITHUB.hex)
        chain.tipTimeSec = ATTESTED - 120
        await refusedUntilTipMoves(tx, "from the future")

        getSharedState.lastBlockNumber = HEAD + 1
        chain.tipTimeSec = ATTESTED + 120
        const later = await broadcast(tx)
        expect(later.success).toBe(true)
        expect(submitted).toEqual([tx.hash])
        expect(verifyCalls).toBe(2)
    })

    it("checks again a presentation refused for a notary key before its validFrom, and admits it once the key is valid", async () => {
        // Admission judges for the block after the tip: block 501 at tip 500.
        notaryKeyRange({ validFrom: HEAD + 2 })
        const tx = link(GITHUB.hex)
        const early = await broadcast(tx)
        expect(early.success).toBe(false)
        expect(early.extra.message).toContain(UNTRUSTED_KEY)

        getSharedState.lastBlockNumber = HEAD + 1
        const later = await broadcast(tx)
        expect(later.extra.message).toContain("TLSNotary presentation verified")
        expect(later.success).toBe(true)
        expect(submitted).toEqual([tx.hash])
        expect(verifyCalls).toBe(2)
    })

    it("does not check again until the tip moves a presentation refused for a notary key from its validUntil on", async () => {
        notaryKeyRange({ validUntil: HEAD + 1 })
        const tx = link(GITHUB.hex)
        await refusedUntilTipMoves(tx, UNTRUSTED_KEY)
        expect(verifyCalls).toBe(1)

        getSharedState.lastBlockNumber = HEAD + 1
        await refusedUntilTipMoves(tx, UNTRUSTED_KEY)
        expect(verifyCalls).toBe(2)
    })

    it("does not check again until the tip moves a presentation refused for a stale attestation", async () => {
        chain.tipTimeSec = ATTESTED + 3600 + 120
        const tx = link(GITHUB.hex)
        await refusedUntilTipMoves(tx, "attestation is stale")
        expect(verifyCalls).toBe(1)

        getSharedState.lastBlockNumber = HEAD + 1
        await refusedUntilTipMoves(tx, "attestation is stale")
        expect(verifyCalls).toBe(2)
    })

    it("does not check again until the tip moves a presentation the wasm traps on, not for good", async () => {
        const tx = link(TRAP)
        await refusedUntilTipMoves(tx, "presentation does not verify: trap")
        expect(verifyCalls).toBe(1)

        getSharedState.lastBlockNumber = HEAD + 1
        await refusedUntilTipMoves(tx, "presentation does not verify: trap")
        expect(verifyCalls).toBe(2)
    })

    it("does not check again until the tip moves a link whose request is not on chain, and admits it once the request is", async () => {
        const request = chain.requests.get(BIND.requestTxHash)!
        chain.requests.delete(BIND.requestTxHash)
        const tx = link(GITHUB.hex)
        await refusedUntilTipMoves(tx, "X-Demos-Bind names no tlsn_request on chain")

        chain.requests.set(BIND.requestTxHash, request)
        const sameTip = await broadcast(tx)
        expect(sameTip.extra.message).toContain(REFUSED_AT_TIP)
        expect(verifyCalls).toBe(1)

        getSharedState.lastBlockNumber = HEAD + 1
        const later = await broadcast(tx)
        expect(later.success).toBe(true)
        expect(submitted).toEqual([tx.hash])
        expect(verifyCalls).toBe(2)
    })

    it("does not check again until the tip moves a link whose request another link used, and refuses the applied link sent again unchecked", async () => {
        const applied = link(GITHUB.hex)
        expect((await broadcast(applied)).success).toBe(true)
        // The block applied the link: it is on chain and its request is used.
        onChain.add(applied.hash)
        chain.requests.set(BIND.requestTxHash, { ...chain.requests.get(BIND.requestTxHash)!, status: "linked" })
        submitted.length = 0
        expect(await broadcast(applied)).toEqual(knownReply("Transaction already executed"))
        expect(verifyCalls).toBe(1)

        // The same presentation in another transaction.
        const tx = link(GITHUB.hex)
        await refusedUntilTipMoves(tx, "X-Demos-Bind names a tlsn_request already used")
        expect(verifyCalls).toBe(2)

        getSharedState.lastBlockNumber = HEAD + 1
        await refusedUntilTipMoves(tx, "X-Demos-Bind names a tlsn_request already used")
        expect(verifyCalls).toBe(3)
    })

    it("does not check again until the tip moves a link whose attestation already linked an identity", async () => {
        chain.attestationUsed = true
        const tx = link(GITHUB.hex)
        await refusedUntilTipMoves(tx, "this attestation already linked an identity")

        getSharedState.lastBlockNumber = HEAD + 1
        await refusedUntilTipMoves(tx, "this attestation already linked an identity")
        expect(verifyCalls).toBe(2)
    })

    it("still does not check again bytes the verifier refused, under a notary key range", async () => {
        notaryKeyRange({ validFrom: HEAD + 2 })
        const tx = link(DECODE_JUNK)
        const first = await broadcast(tx)
        expect(first.extra.message).toContain("Proof verification failed: presentation does not verify")
        getSharedState.lastBlockNumber = HEAD + 1
        const again = await broadcast(tx)
        expect(again.extra.message).toContain(REFUSED_BEFORE)
        expect(verifyCalls).toBe(1)
    })

    it("refuses bytes whose notary signature overruns them without a verifier instance, and does not check them again", async () => {
        for (const hex of [JUNK, JUNK_14K, "5a".repeat(8)]) {
            const tx = link(hex)
            const first = await broadcast(tx)
            expect(first.success).toBe(false)
            expect(first.extra.message).toContain("presentation does not verify: decode:")
            const again = await broadcast(tx)
            expect(again.extra.message).toContain(REFUSED_BEFORE)
        }
        expect(verifyCalls).toBe(0)
    })

    it("does not check again a transaction whose presentation proves another username", async () => {
        const tx = link(GITHUB.hex, { ...CLAIM, username: `${CLAIM.username}-not` })
        const first = await broadcast(tx)
        expect(first.extra.message).toContain("Username mismatch")
        const again = await broadcast(tx)
        expect(again.extra.message).toContain(REFUSED_BEFORE)
        expect(verifyCalls).toBe(1)
        expect(submitted).toHaveLength(0)
    })
})

describe("refusals kept for one tip", () => {
    it("keep a hash under the tip its check ran at, and are emptied when the tip moves", () => {
        const kept = nextHash()
        const late = nextHash()
        const lateSlot = startBroadcastCheck(late)
        const slot = startBroadcastCheck(kept)
        if (!slot.ok || !lateSlot.ok) throw new Error("no slot")
        slot.end("afterVerify")
        expect(startBroadcastCheck(kept)).toEqual({ ok: false, retryable: true, reason: REFUSED_AT_TIP })

        // A check that ends after the tip moved refuses nothing at the new tip.
        getSharedState.lastBlockNumber = HEAD + 1
        lateSlot.end("afterVerify")
        for (const hash of [kept, late]) {
            const again = startBroadcastCheck(hash)
            expect(again.ok).toBe(true)
            if (again.ok) again.end()
        }
    })

    it("never keep a check that ended without a kept refusal", () => {
        const hash = nextHash()
        for (let i = 0; i < 3; i++) {
            const slot = startBroadcastCheck(hash)
            expect(slot.ok).toBe(true)
            if (slot.ok) slot.end()
        }
    })

    it("keep a refusal after a check only when that check passed", () => {
        const unchecked = nextHash()
        refusedAfterCheck(unchecked, "Insufficient balance")
        const timedOut = nextHash()
        const slot = startBroadcastCheck(timedOut)
        if (slot.ok) slot.end()
        refusedAfterCheck(timedOut, "Insufficient balance")
        for (const hash of [unchecked, timedOut]) {
            const again = startBroadcastCheck(hash)
            expect(again.ok).toBe(true)
            if (again.ok) again.end()
        }
    })

    const KEPT = constants.TLSN_REFUSED_BROADCASTS_KEPT as number
    /** Ends a check of each of `hashes`, in order, with `refusal`. */
    function endChecks(hashes: string[], refusal: "permanent" | "afterVerify"): void {
        for (const hash of hashes) {
            const slot = startBroadcastCheck(hash)
            if (!slot.ok) throw new Error("no slot")
            slot.end(refusal)
        }
    }

    it("keep the last TLSN_REFUSED_BROADCASTS_KEPT after-verify refusals at one tip, and check a dropped one again", async () => {
        expect(KEPT).toBe(4096)
        chain.tipTimeSec = ATTESTED + 3600 + 120
        const tx = link(GITHUB.hex)
        await refusedUntilTipMoves(tx, "attestation is stale", 2)
        expect(verifyCalls).toBe(1)

        // KEPT more at the same tip: tx, the oldest, is dropped; the newest and the next oldest are kept.
        const later = Array.from({ length: KEPT }, () => nextHash())
        endChecks(later, "afterVerify")
        expect(startBroadcastCheck(later[KEPT - 1])).toEqual({ ok: false, retryable: true, reason: REFUSED_AT_TIP })
        expect(startBroadcastCheck(later[0])).toEqual({ ok: false, retryable: true, reason: REFUSED_AT_TIP })

        // Sent again at the same tip, tx gets a fresh check, not the retryable reply.
        const again = await broadcast(tx)
        expect(again.success).toBe(false)
        expect(again.extra.message).toContain("attestation is stale")
        expect(again.extra.message).not.toContain(REFUSED_AT_TIP)
        expect(again.extra.retryable).toBeUndefined()
        expect(verifyCalls).toBe(2)
    })

    it("keep the last TLSN_REFUSED_BROADCASTS_KEPT refusals after a passed check at one tip", () => {
        const hashes = Array.from({ length: KEPT + 1 }, () => nextHash())
        for (const hash of hashes) {
            const slot = startBroadcastCheck(hash)
            if (!slot.ok) throw new Error("no slot")
            slot.end("passed")
            refusedAfterCheck(hash, "TLSNotary store refused for token t: expired")
        }
        expect(startBroadcastCheck(hashes[KEPT])).toEqual({ ok: false, retryable: true, reason: REFUSED_AT_TIP })
        expect(startBroadcastCheck(hashes[1])).toEqual({ ok: false, retryable: true, reason: REFUSED_AT_TIP })
        const dropped = startBroadcastCheck(hashes[0])
        expect(dropped.ok).toBe(true)
        if (dropped.ok) dropped.end()
    })

    it("reuse a pass at the tip it was made at without a slot, never one from an earlier tip, and empty the passes when the tip moves", () => {
        const hash = nextHash()
        const slot = startBroadcastCheck(hash)
        if (!slot.ok) throw new Error("no slot")
        expect(slot.passed).toBeUndefined()
        slot.end("passed")

        // Both slots are held: a broadcast that needed one would be refused as busy.
        const free = holdSlots()
        try {
            expect(startBroadcastCheck(nextHash())).toMatchObject({ ok: false, retryable: true, reason: expect.stringContaining(BUSY) })
            for (let i = 0; i < 20; i++) {
                const reused = startBroadcastCheck(hash)
                expect(reused).toMatchObject({ ok: true, passed: { tip: HEAD } })
                if (reused.ok) reused.end("passed")
            }
        } finally {
            free()
        }

        // A check that started at HEAD and passed after the tip moved is not reused at the new tip.
        const late = nextHash()
        const lateSlot = startBroadcastCheck(late)
        if (!lateSlot.ok) throw new Error("no slot")
        getSharedState.lastBlockNumber = HEAD + 1
        const atNext = startBroadcastCheck(hash)
        expect(atNext.ok && atNext.passed).toBeUndefined()
        if (atNext.ok) atNext.end()
        lateSlot.end("passed")
        const lateAgain = startBroadcastCheck(late)
        expect(lateAgain.ok && lateAgain.passed).toBeUndefined()
        if (lateAgain.ok) lateAgain.end()

        // Back at HEAD (the tip moved twice), the passes made at HEAD were emptied, not only out of date.
        getSharedState.lastBlockNumber = HEAD
        const back = startBroadcastCheck(hash)
        expect(back.ok && back.passed).toBeUndefined()
        if (back.ok) back.end()
    })

    it("keep the last TLSN_REFUSED_BROADCASTS_KEPT passes at one tip, and check a dropped one again", () => {
        const hashes = Array.from({ length: KEPT + 1 }, () => nextHash())
        for (const hash of hashes) {
            const slot = startBroadcastCheck(hash)
            if (!slot.ok) throw new Error("no slot")
            slot.end("passed")
        }
        const free = holdSlots()
        try {
            for (const kept of [hashes[KEPT], hashes[1]]) {
                const reused = startBroadcastCheck(kept)
                expect(reused).toMatchObject({ ok: true, passed: { tip: HEAD } })
                if (reused.ok) reused.end("passed")
            }
            // The oldest was dropped: it needs a slot again, so it is refused as busy while both are held.
            expect(startBroadcastCheck(hashes[0])).toMatchObject({ ok: false, reason: expect.stringContaining(BUSY) })
        } finally {
            free()
        }
        const dropped = startBroadcastCheck(hashes[0])
        expect(dropped.ok).toBe(true)
        expect(dropped.ok && dropped.passed).toBeUndefined()
        if (dropped.ok) dropped.end()
    })

    it("keep the last TLSN_REFUSED_BROADCASTS_KEPT refusals for good, and check a dropped one again", () => {
        const hashes = Array.from({ length: KEPT + 1 }, () => nextHash())
        endChecks(hashes, "permanent")
        expect(startBroadcastCheck(hashes[KEPT])).toEqual({ ok: false, retryable: false, reason: REFUSED_BEFORE })
        expect(startBroadcastCheck(hashes[1])).toEqual({ ok: false, retryable: false, reason: REFUSED_BEFORE })
        const dropped = startBroadcastCheck(hashes[0])
        expect(dropped.ok).toBe(true)
        if (dropped.ok) dropped.end()
    })
})

describe("the check before a verifier instance", () => {
    it("lets every test vector the verifier decodes reach the verifier", () => {
        const decoded = readdirSync(VECTORS).filter(name => existsSync(join(VECTORS, name, "output.json")))
        expect(decoded.length).toBeGreaterThanOrEqual(5)
        for (const name of decoded) {
            judgePresentation(vectorFile(name, "presentation.bin").toString("hex"), {
                height: HEAD,
                blockTimeSec: ATTESTED,
            })
        }
        expect(verifyCalls).toBe(decoded.length)
    })
})

describe("TLSN identity links gossiped to this node", () => {
    it("runs at most two presentation checks at once, and does not check a refused transaction again", async () => {
        const tx = link(DECODE_JUNK)
        const release = holdTipReads()
        const verdicts = Array.from({ length: 8 }, () => checkIdentityAdmission(tx, 5_000, "gossip" as never))
        await settle()
        release()
        const out = await Promise.all(verdicts)

        expect(verifyCalls).toBe(AT_ONCE)
        expect(out.every(v => v.ok === false)).toBe(true)
        expect(out.filter(v => v.ok === false && v.reason.includes(BUSY))).toHaveLength(8 - AT_ONCE)

        const again = await checkIdentityAdmission(tx, 5_000, "gossip" as never)
        expect(again).toMatchObject({ ok: false })
        if (again.ok === false) expect(again.reason).toContain(REFUSED_BEFORE)
        // ingestGossiped passes this reason on, and the gossip metrics count
        // a reason containing "already" as a duplicate, not a rejection.
        if (again.ok === false) expect(again.reason).not.toContain("already")
        expect(verifyCalls).toBe(AT_ONCE)
    })

    it("admits a valid presentation", async () => {
        expect(await checkIdentityAdmission(link(GITHUB.hex), 5_000, "gossip" as never)).toEqual({ ok: true })
        expect(verifyCalls).toBe(1)
    })

    it("does not check again until the tip moves a link refused for its notary key, with a reason the gossip metrics count as a rejection", async () => {
        notaryKeyRange({ validUntil: HEAD + 1 })
        const tx = link(GITHUB.hex)
        const first = await checkIdentityAdmission(tx, 5_000, "gossip" as never)
        expect(first.ok === false ? first.reason : "").toContain(UNTRUSTED_KEY)
        for (let i = 0; i < 5; i++) {
            const again = await checkIdentityAdmission(tx, 5_000, "gossip" as never)
            expect(again.ok === false ? again.reason : "").toBe(REFUSED_AT_TIP)
            if (again.ok === false) expect(again.reason).not.toContain("already")
        }
        expect(verifyCalls).toBe(1)

        getSharedState.lastBlockNumber = HEAD + 1
        const later = await checkIdentityAdmission(tx, 5_000, "gossip" as never)
        expect(later.ok === false ? later.reason : "").toContain(UNTRUSTED_KEY)
        expect(verifyCalls).toBe(2)
    })

    it("answers links at the admission deadline and keeps their slots until their reads settle; the late reads start no verifier", async () => {
        clock.useFakeTimers()
        const release = holdTipReads()
        let answered = 0
        const timedOut = [viaGossip(link(DECODE_JUNK)), viaGossip(link(DECODE_JUNK))].map(v =>
            v.finally(() => answered++),
        )
        await flush()
        expect(reads.inFlight).toBe(AT_ONCE)
        clock.advanceTimersByTime(IDENTITY_ADMISSION_TIMEOUT_MS - 1)
        await flush()
        expect(answered).toBe(0)
        clock.advanceTimersByTime(1)
        for (const v of await Promise.all(timedOut)) {
            expect(v).toEqual({ ok: false, reason: "identity proof could not be verified in time" })
        }

        // Answered, the checks still hold both slots while their reads run.
        const third = link(DECODE_JUNK)
        expect((await viaGossip(third)).reason).toContain(BUSY)
        expect((await viaRpc(link(DECODE_JUNK))).reason).toContain(BUSY)
        const st = tlsnAdmissionCopy(store(DECODE_JUNK))
        expect(st.ok).toBe(false)
        if (st.ok === false) expect(st.reason).toContain(BUSY)
        expect(verifyCalls).toBe(0)

        release()
        await flush()
        expect(reads).toMatchObject({ started: AT_ONCE, inFlight: 0 })
        expect(verifyCalls).toBe(0)
        expect(slotsFree()).toBe(true)
        const checked = await viaGossip(third)
        expect(checked.reason).toContain("Proof verification failed")
        expect(verifyCalls).toBe(1)
    })

    it("does not remember a transaction whose check timed out without a verdict on its presentation", async () => {
        const tx = link(DECODE_JUNK)
        chain.tipFails = true
        const release = holdTipReads()
        const timedOut = await checkIdentityAdmission(tx, 20, "gossip" as never)
        // The admission and its check run to one deadline; on real timers
        // either one's not-in-time reply can reach the caller first.
        expect(timedOut.ok).toBe(false)
        expect(["identity proof could not be verified in time", NOT_IN_TIME]).toContain(
            timedOut.ok === false ? timedOut.reason : "",
        )
        release()
        await until(() => chain.failedTipReads === 1)
        await settle()

        chain.tipFails = false
        const again = await checkIdentityAdmission(tx, 5_000, "gossip" as never)
        expect(again.ok).toBe(false)
        if (again.ok === false) expect(again.reason).toContain("Proof verification failed")
        expect(verifyCalls).toBe(1)
    })
})

describe("a broadcast check answered at the admission deadline", () => {
    /** The two refusals a caller answered at the deadline gets: at the RPC, and gossiped. */
    const NOT_IN_TIME_GOSSIP = "identity proof could not be verified in time"

    it("keeps the chain reads broadcast checks have in flight within the slots while the database stalls", async () => {
        clock.useFakeTimers()
        const release = holdTipReads()
        try {
            // The first two take the slots, one sent to the RPC and one gossiped; their tip reads stall.
            const first = [viaRpc(link(GITHUB.hex)), viaGossip(link(GITHUB.hex))]
            await flush()
            expect(reads.inFlight).toBe(AT_ONCE)
            // Eight more, half to the RPC and half gossiped, are refused as busy before any read.
            const rest = await Promise.all(
                Array.from({ length: 8 }, (_, i) => (i % 2 === 0 ? viaRpc : viaGossip)(link(GITHUB.hex))),
            )
            for (const r of rest) {
                expect(r.ok).toBe(false)
                expect(r.reason).toContain(BUSY)
            }
            expect(reads.started).toBe(AT_ONCE)

            clock.advanceTimersByTime(IDENTITY_ADMISSION_TIMEOUT_MS)
            const [rpc, gossip] = await Promise.all(first)
            expect(rpc.ok).toBe(false)
            expect(rpc.reason).toContain(NOT_IN_TIME)
            expect(rpc.retryable).toBe(true)
            expect(gossip).toEqual({ ok: false, reason: NOT_IN_TIME_GOSSIP })
            for (const r of [rpc, gossip, ...rest]) expect(r.reason).not.toContain("already")
            expect(verifyCalls).toBe(0)
        } finally {
            release()
        }

        // The stalled reads return: the two abandoned checks make no verifier
        // call, start no other read and free their slots.
        await flush()
        expect(verifyCalls).toBe(0)
        expect(reads).toMatchObject({ started: AT_ONCE, inFlight: 0, most: AT_ONCE })
        expect(slotsFree()).toBe(true)
        expect(submitted).toHaveLength(0)

        const next = link(GITHUB.hex)
        expect((await viaRpc(next)).ok).toBe(true)
        expect(verifyCalls).toBe(1)
        expect(submitted).toEqual([next.hash])
        expect(reads.most).toBe(AT_ONCE)
    })

    it("answers a link whose tlsn_request read runs past the deadline; the check reads no links, keeps nothing and frees its slot when the read settles", async () => {
        clock.useFakeTimers()
        const release = holdRequestReads()
        const tx = link(GITHUB.hex)
        const reply = viaRpc(tx)
        await flush()
        expect(verifyCalls).toBe(1)
        expect(reads.inFlight).toBe(1)
        clock.advanceTimersByTime(IDENTITY_ADMISSION_TIMEOUT_MS)
        const answered = await reply
        expect(answered.ok).toBe(false)
        expect(answered.reason).toContain(NOT_IN_TIME)
        expect(answered.retryable).toBe(true)

        // Its slot stays taken until the read settles.
        const other = startBroadcastCheck(nextHash())
        expect(other.ok).toBe(true)
        expect(startBroadcastCheck(nextHash())).toMatchObject({ ok: false, retryable: true })
        if (other.ok) other.end()

        release()
        await flush()
        expect(reads).toMatchObject({ linkHits: 0, inFlight: 0 })
        expect(slotsFree()).toBe(true)
        expect(submitted).toHaveLength(0)

        // Nothing was kept: the same transaction is checked again at this tip.
        expect((await viaRpc(tx)).ok).toBe(true)
        expect(verifyCalls).toBe(2)
        expect(reads.linkHits).toBe(1)
        expect(submitted).toEqual([tx.hash])
    })

    it("does not keep a refusal the check returns after its caller was answered", async () => {
        clock.useFakeTimers()
        const release = holdRequestReads()
        const tx = link(GITHUB.hex)
        const reply = viaRpc(tx)
        await flush()
        clock.advanceTimersByTime(IDENTITY_ADMISSION_TIMEOUT_MS)
        expect((await reply).reason).toContain(NOT_IN_TIME)

        // The read finds no request: at this tip a refusal that is kept until the tip moves.
        const request = chain.requests.get(BIND.requestTxHash)!
        chain.requests.delete(BIND.requestTxHash)
        release()
        await flush()
        expect(slotsFree()).toBe(true)

        chain.requests.set(BIND.requestTxHash, request)
        expect((await viaRpc(tx)).ok).toBe(true)
        expect(verifyCalls).toBe(2)
    })

    it("frees the slot and keeps nothing when a stalled read throws after the deadline", async () => {
        clock.useFakeTimers()
        chain.tipFails = true
        const release = holdTipReads()
        const tx = link(GITHUB.hex)
        const reply = viaRpc(tx)
        await flush()
        clock.advanceTimersByTime(IDENTITY_ADMISSION_TIMEOUT_MS)
        expect((await reply).reason).toContain(NOT_IN_TIME)
        expect(slotsFree()).toBe(false)

        release()
        await flush()
        expect(chain.failedTipReads).toBe(1)
        expect(slotsFree()).toBe(true)

        chain.tipFails = false
        expect((await viaRpc(tx)).ok).toBe(true)
        expect(verifyCalls).toBe(1)
    })

    it("frees the slot and keeps nothing when the check itself throws after the deadline", async () => {
        clock.useFakeTimers()
        const tx = { hash: nextHash(), content: { timestamp: Date.now() } } as never
        let fail = (_: Error) => {}
        let started = 0
        const reply = inBroadcastCheck(tx, () => {
            started++
            return new Promise<{ success: boolean; message: string }>((_, reject) => {
                fail = reject
            })
        })
        clock.advanceTimersByTime(IDENTITY_ADMISSION_TIMEOUT_MS)
        expect(await reply).toEqual({ success: false, retryable: true, message: NOT_IN_TIME })
        expect(started).toBe(1)
        expect(slotsFree()).toBe(false)

        fail(new Error("database down"))
        await flush()
        expect(slotsFree()).toBe(true)
        const again = startCheck(tx)
        expect(again.ok).toBe(true)
        if (again.ok) again.end()
    })

    it("keeps the verdict of a check that ends before the deadline, and clears its timer", async () => {
        clock.useFakeTimers()
        notaryKeyRange({ validUntil: HEAD + 1 })
        const tx = link(GITHUB.hex)
        const first = await viaRpc(tx)
        expect(first.reason).toContain(UNTRUSTED_KEY)
        expect(first.retryable).toBeUndefined()
        expect(clock.getTimerCount()).toBe(0)

        clock.advanceTimersByTime(IDENTITY_ADMISSION_TIMEOUT_MS)
        const again = await viaRpc(tx)
        expect(again.reason).toContain(REFUSED_AT_TIP)
        expect(again.retryable).toBe(true)
        expect(verifyCalls).toBe(1)
    })

    it("starts nothing for a gossiped link whose referral lookup outlasts the admission deadline; its next broadcast is checked", async () => {
        clock.useFakeTimers()
        const releaseLookup = holdReferralLookups()
        const tx = referredLink(GITHUB.hex)
        let answered = false
        const reply = viaGossip(tx).finally(() => (answered = true))
        await flush()
        expect(referrals.lookups).toBe(1)
        clock.advanceTimersByTime(IDENTITY_ADMISSION_TIMEOUT_MS - 1)
        await flush()
        expect(answered).toBe(false)
        clock.advanceTimersByTime(1)
        expect(await reply).toEqual({ ok: false, reason: NOT_IN_TIME_GOSSIP })

        // The lookup ends after the caller was answered: the check takes no
        // slot (a tip read it started would hold one), reads nothing, makes
        // no verifier call and leaves no timer.
        const releaseTips = holdTipReads()
        try {
            releaseLookup()
            await flush()
            expect(reads.started).toBe(0)
            expect(slotsFree()).toBe(true)
            expect(verifyCalls).toBe(0)
            expect(clock.getTimerCount()).toBe(0)
        } finally {
            releaseTips()
        }
        await flush()
        expect(reads.started).toBe(0)

        // Nothing was kept: the next broadcast of the same link is checked and admitted.
        expect(await viaGossip(tx)).toEqual({ ok: true, reason: "" })
        expect(verifyCalls).toBe(1)
        expect(referrals.lookups).toBe(2)
    })

    it("answers a link that reaches its check 3 s into a 5 s admission deadline at 5 s, not 8 s, and holds its slot until its work settles", async () => {
        clock.useFakeTimers()
        const releaseLookup = holdReferralLookups()
        const releaseTips = holdTipReads()
        let answered = false
        try {
            // As checkIdentityAdmission passes it: the deadline its own timer runs to.
            const deadlineAt = performance.now() + IDENTITY_ADMISSION_TIMEOUT_MS
            const reply = handleIdentityRequest(referredLink(GITHUB.hex), SENDER, { broadcast: true, deadlineAt }).finally(
                () => (answered = true),
            )
            await flush()
            clock.advanceTimersByTime(3_000)
            releaseLookup()
            await flush()
            expect(reads.inFlight).toBe(1)
            clock.advanceTimersByTime(IDENTITY_ADMISSION_TIMEOUT_MS - 3_000 - 1)
            await flush()
            expect(answered).toBe(false)
            clock.advanceTimersByTime(1)
            await flush()
            expect(answered).toBe(true)
            expect(await reply).toEqual({ success: false, retryable: true, message: NOT_IN_TIME })

            // Answered, the check still holds its slot while its tip read runs.
            expect(slotsFree()).toBe(false)
        } finally {
            releaseTips()
        }
        await flush()
        expect(slotsFree()).toBe(true)
        expect(verifyCalls).toBe(0)
        expect(reads).toMatchObject({ started: 1, inFlight: 0 })
    })

    it("gives a link sent to the RPC, which has no admission deadline, the full 5 s from its slot", async () => {
        clock.useFakeTimers()
        const releaseLookup = holdReferralLookups()
        const releaseTips = holdTipReads()
        let answered = false
        try {
            const reply = viaRpc(referredLink(GITHUB.hex)).finally(() => (answered = true))
            await flush()
            expect(referrals.lookups).toBe(1)
            clock.advanceTimersByTime(3_000)
            releaseLookup()
            await flush()
            expect(reads.inFlight).toBe(1)
            clock.advanceTimersByTime(IDENTITY_ADMISSION_TIMEOUT_MS - 1)
            await flush()
            expect(answered).toBe(false)
            clock.advanceTimersByTime(1)
            await flush()
            expect(answered).toBe(true)
            const r = await reply
            expect(r.ok).toBe(false)
            expect(r.reason).toContain(NOT_IN_TIME)
            expect(r.retryable).toBe(true)
        } finally {
            releaseTips()
        }
        await flush()
        expect(verifyCalls).toBe(0)
        expect(slotsFree()).toBe(true)
    })
})

describe("TLSN identity links broadcast before tlsnVerified", () => {
    /** What the structure check refuses a link without a recvHash for. */
    const STRUCTURE = "Invalid TLSN recvHash"

    /** Puts tlsnVerified after the tip: verifyTLSNProof checks the structure only. */
    function beforeTlsnVerified(): void {
        getSharedState.forkConfig.tlsnVerified = {
            ...getSharedState.forkConfig.tlsnVerified,
            activationHeight: HEAD + 1,
        } as never
    }

    const expectStructureRefusal = (reply: any) => {
        expect(reply.success).toBe(false)
        expect(reply.extra.retryable).toBeUndefined()
        expect(reply.extra.message).toContain(STRUCTURE)
    }
    const expectStructureVerdict = (verdict: { ok: boolean; reason?: string }) => {
        expect(verdict.ok).toBe(false)
        expect(verdict.reason).toContain(STRUCTURE)
    }

    it("checks two concurrent broadcasts and a third, sent to the RPC or gossiped, and remembers none", async () => {
        beforeTlsnVerified()
        const tx = link(DECODE_JUNK)

        const replies = await Promise.all([broadcast(tx), broadcast(tx), broadcast(tx)])
        for (const reply of replies) expectStructureRefusal(reply)
        const verdicts = await Promise.all([
            checkIdentityAdmission(tx, 5_000, "gossip" as never),
            checkIdentityAdmission(tx, 5_000, "gossip" as never),
            checkIdentityAdmission(tx, 5_000, "gossip" as never),
        ])
        for (const verdict of verdicts) expectStructureVerdict(verdict)

        for (let i = 0; i < 3; i++) expectStructureRefusal(await broadcast(tx))
        expectStructureVerdict(await checkIdentityAdmission(tx, 5_000, "gossip" as never))
        expect(verifyCalls).toBe(0)
    })

    it("checks a broadcast while two checks hold the slots", async () => {
        const held = [startBroadcastCheck(nextHash()), startBroadcastCheck(nextHash())]
        try {
            expect(held.every(slot => slot.ok)).toBe(true)
            beforeTlsnVerified()
            const tx = link(DECODE_JUNK)
            expectStructureRefusal(await broadcast(tx))
            expectStructureVerdict(await checkIdentityAdmission(tx, 5_000, "gossip" as never))

            getSharedState.forkConfig.tlsnVerified = {
                ...getSharedState.forkConfig.tlsnVerified,
                activationHeight: HEAD,
            } as never
            const busy = await broadcast(link(DECODE_JUNK))
            expect(busy.success).toBe(false)
            expect(busy.extra.retryable).toBe(true)
            expect(busy.extra.message).toContain(BUSY)
        } finally {
            for (const slot of held) if (slot.ok) slot.end()
        }
        expect(verifyCalls).toBe(0)
    })
})

describe("checks broadcasts do not start", () => {
    it("the merge before blockCaps checks every presentation it is given, at once and again", async () => {
        const tx = link(DECODE_JUNK)
        await broadcast(tx)
        expect(verifyCalls).toBe(1)

        const release = holdTipReads()
        const verdicts = Array.from({ length: 4 }, () => checkIdentityAdmission(tx, 5_000, "ingest"))
        await settle()
        release()
        const out = await Promise.all(verdicts)
        for (const v of out) {
            expect(v.ok).toBe(false)
            if (v.ok === false) expect(v.reason).toContain("Proof verification failed")
        }
        expect(verifyCalls).toBe(5)
    })

    it("the merge under blockCaps admits a TLSN link unchecked, as before", async () => {
        const tx = link(DECODE_JUNK)
        await broadcast(tx)
        expect(await checkIdentityAdmission(tx, 5_000, "merge")).toEqual({ ok: true })
        expect(verifyCalls).toBe(1)
    })

    it("block apply checks an identity link every time, though its broadcast was refused", async () => {
        for (const [hex, atBroadcast] of [
            [DECODE_JUNK, 1],
            [JUNK, 0],
        ] as const) {
            verifyCalls = 0
            const tx = link(hex)
            await broadcast(tx)
            await broadcast(tx)
            expect(verifyCalls).toBe(atBroadcast)

            const payload = tx.content.data[1].payload
            for (let i = 0; i < 3; i++) {
                const applied = await withBlockTime(ATTESTED + 120, () => verifyTLSNProof(payload, { sender: SENDER }))
                expect(applied.success).toBe(false)
                expect(applied.message).toContain("Proof verification failed")
            }
            expect(verifyCalls).toBe(atBroadcast + 3)
        }
    })

    it("block apply admits a valid link after its broadcast was admitted", async () => {
        const tx = link(GITHUB.hex)
        expect((await broadcast(tx)).success).toBe(true)
        const payload = tx.content.data[1].payload
        const applied = await withBlockTime(ATTESTED + 120, () => verifyTLSNProof(payload, { sender: SENDER }))
        expect(applied.success).toBe(true)
        expect(verifyCalls).toBe(2)
    })
})

describe("tlsn_store broadcast to the RPC", () => {
    it("does not check a store again once it was refused for its presentation; block apply checks it every time", () => {
        for (const [hex, atBroadcast] of [
            [DECODE_JUNK, 1],
            [JUNK, 0],
        ] as const) {
            verifyCalls = 0
            const st = store(hex)
            const first = tlsnAdmissionCopy(st)
            expect(first.ok).toBe(false)
            if (first.ok === false) expect(first.reason).toContain("tlsn_store presentation refused")
            expect(verifyCalls).toBe(atBroadcast)

            const again = tlsnAdmissionCopy(st)
            expect(again.ok).toBe(false)
            if (again.ok === false) expect(again.reason).toContain(REFUSED_BEFORE)
            expect("retryable" in again).toBe(false)
            expect(verifyCalls).toBe(atBroadcast)

            for (let i = 0; i < 2; i++) {
                const refusals: string[] = []
                withBlockTime(ATTESTED + 120, () =>
                    prepareTlsnTransitions([st], {
                        height: HEAD + 1,
                        isRollback: false,
                        refuse: (_tx, why) => refusals.push(why),
                    }),
                )
                expect(refusals).toHaveLength(1)
                expect(refusals[0]).toContain("tlsn_store presentation refused")
            }
            expect(verifyCalls).toBe(atBroadcast + 2)
        }
    })

    it("refuses unchecked, with no decode and no slot, a store whose proof was refused as not JSON or over the size cap, at the same tip and a later one; block apply refuses it every time", () => {
        // maxPresentationBytes is 65536 (beforeEach).
        const overCap = "x".repeat(65536 * 2 + STORED_PROOF_ENVELOPE_CHARS + 1)
        for (const [proof, why] of [
            ["{bad", "proof is not JSON"],
            [overCap, "proof is larger than the 65536-byte presentation cap"],
        ] as const) {
            const st = store(JUNK)
            st.content.data[1].args[1] = proof
            const first = tlsnAdmissionCopy(st)
            expect(first.ok === false ? first.reason : "").toBe(`tlsn_store presentation refused: ${why}`)
            expect("retryable" in first).toBe(false)

            // A decode would refuse it with its own reason.
            const again = tlsnAdmissionCopy(st)
            expect(again.ok === false ? again.reason : "").toBe(REFUSED_BEFORE)
            expect("retryable" in again).toBe(false)

            // A send that needed a slot would be refused as busy.
            const release = holdSlots()
            try {
                const whileHeld = tlsnAdmissionCopy(st)
                expect(whileHeld.ok === false ? whileHeld.reason : "").toBe(REFUSED_BEFORE)

                getSharedState.lastBlockNumber = HEAD + 1
                const later = tlsnAdmissionCopy(st)
                expect(later.ok === false ? later.reason : "").toBe(REFUSED_BEFORE)
                expect("retryable" in later).toBe(false)
            } finally {
                release()
                getSharedState.lastBlockNumber = HEAD
            }
            expect(slotsFree()).toBe(true)

            for (let i = 0; i < 2; i++) {
                const refusals: string[] = []
                withBlockTime(ATTESTED + 120, () =>
                    prepareTlsnTransitions([st], {
                        height: HEAD + 1,
                        isRollback: false,
                        refuse: (_tx, reason) => refusals.push(reason),
                    }),
                )
                expect(refusals).toEqual([`tlsn_store presentation refused: ${why}`])
            }
            expect(verifyCalls).toBe(0)
        }
    })

    it("does not check again a store whose presentation verifies but binds an identity link", () => {
        // A store is judged at admission against the wall clock.
        setSystemTime(new Date((ATTESTED + 120) * 1000))
        try {
            const st = store(GITHUB.hex)
            const first = tlsnAdmissionCopy(st)
            expect(first.ok === false ? first.reason : "").toContain("not a store")
            const again = tlsnAdmissionCopy(st)
            expect(again.ok === false ? again.reason : "").toContain(REFUSED_BEFORE)
            expect(verifyCalls).toBe(1)
        } finally {
            setSystemTime()
        }
    })

    it("does not check again until the tip moves a store refused for a notary key before its validFrom, and checks it at a later tip", () => {
        setSystemTime(new Date((ATTESTED + 120) * 1000))
        try {
            notaryKeyRange({ validFrom: HEAD + 2 })
            const st = store(GITHUB.hex)
            const early = tlsnAdmissionCopy(st)
            expect(early.ok === false ? early.reason : "").toContain(UNTRUSTED_KEY)
            expect("retryable" in early).toBe(false)
            for (let i = 0; i < 19; i++) {
                const again = tlsnAdmissionCopy(st)
                expect(again.ok === false ? again.reason : "").toBe(REFUSED_AT_TIP)
                expect(again.ok === false && again.retryable).toBe(true)
            }
            expect(verifyCalls).toBe(1)

            // Past the key gate, the same bytes are refused for their transcript.
            getSharedState.lastBlockNumber = HEAD + 1
            const later = tlsnAdmissionCopy(st)
            expect(later.ok === false ? later.reason : "").toContain("not a store")
            expect(verifyCalls).toBe(2)
        } finally {
            setSystemTime()
        }
    })

    it("refuses a store unchecked while two identity checks run", async () => {
        const release = holdTipReads()
        const tx = link(DECODE_JUNK)
        const running = [broadcast(tx), broadcast(tx)]
        await settle()

        const st = store(DECODE_JUNK)
        const busy = tlsnAdmissionCopy(st)
        expect(busy.ok).toBe(false)
        if (busy.ok === false) expect(busy.reason).toContain(BUSY)
        expect(busy.ok === false && busy.retryable).toBe(true)
        expect(verifyCalls).toBe(0)

        release()
        await Promise.all(running)
        const checked = tlsnAdmissionCopy(st)
        expect(checked.ok).toBe(false)
        if (checked.ok === false) expect(checked.reason).toContain("tlsn_store presentation refused")
        expect(verifyCalls).toBe(3)
    })

    it("replies to a store sent to the RPC while two identity checks run with retryable in extra, and to a refused one without it", async () => {
        const release = holdTipReads()
        const tx = link(DECODE_JUNK)
        const running = [broadcast(tx), broadcast(tx)]
        await settle()

        const st = store(DECODE_JUNK)
        st.blockNumber = HEAD + 1
        st.content.reference_block = HEAD
        const busy = await broadcast(st)
        expect(busy.success).toBe(false)
        expect(busy.extra.error).toContain(BUSY)
        expect(busy.extra.retryable).toBe(true)
        expect(verifyCalls).toBe(0)

        release()
        await Promise.all(running)
        // The busy refusal was not remembered: the store is checked now.
        const refused = await broadcast(st)
        expect(refused.success).toBe(false)
        expect(refused.extra.error).toContain("tlsn_store presentation refused")
        expect("retryable" in refused.extra).toBe(false)
        expect(verifyCalls).toBe(3)

        const again = await broadcast(st)
        expect(again.success).toBe(false)
        expect(again.extra.error).toContain(REFUSED_BEFORE)
        expect("retryable" in again.extra).toBe(false)
        expect(verifyCalls).toBe(3)
        expect(submitted).toHaveLength(0)
    })
})

/**
 * The vectors' presentation, as a verifier would report it with its bind
 * header naming a store, so a store of it passes its presentation check.
 * The pinned wasm verifies no store vector, so a stand-in returns it; its
 * calls are counted.
 */
let storeVerifies = 0
function verifyAsStore(): void {
    const sent = Buffer.from(GITHUB.output.sent, "hex").toString("latin1")
    const at = sent.indexOf("demos-tlsn:v1:github:")
    expect(at).toBeGreaterThan(-1)
    const rewritten = sent.replace("demos-tlsn:v1:github:", "demos-tlsn:v1:store:")
    const shift = rewritten.length - sent.length
    const out = {
        ...GITHUB.output,
        sent: Buffer.from(rewritten, "latin1").toString("hex"),
        sentAuthed: GITHUB.output.sentAuthed.map(([s, e]: [number, number]) => [s > at ? s + shift : s, e > at ? e + shift : e]),
    }
    setPresentationVerifierForTests({
        wasmSha256: TLSN_VERIFY_WASM_SHA256,
        verify: () => {
            storeVerifies++
            return { ok: true, raw: "", out } as never
        },
    })
}

/** A tlsn_store of the vectors' presentation, as the RPC receives it; every call is a new transaction. */
function rpcStore(): any {
    const st = store(GITHUB.hex)
    st.blockNumber = HEAD + 1
    st.content.reference_block = HEAD
    return st
}

/**
 * The simulation of a store's derived edit on its token row, the request
 * row the chain holds changed by `change`, as GCRTLSNotaryRoutines applies
 * it. With `sameAttestation`, another token already stores the attestation.
 */
function simulateOnTokenRow(change: Record<string, unknown>, sameAttestation = false): void {
    const row = { ...chain.requests.get(BIND.requestTxHash), ...change }
    ;(HandleGCR as any).applyTransaction = async (_entities: unknown, tx: any) => {
        const edit = tx.content.gcr_edits.find((e: any) => e.type === "tlsnotary")
        expect(edit?.operation).toBe("verifiedStore")
        const other = { ...row, tokenId: "ee".repeat(32), status: "stored", attestationId: edit.data.attestationId }
        const rows = new Map(sameAttestation ? [[other.tokenId, other as never]] : [])
        return tlsnRoutines.apply(edit, row as never, true, rows)
    }
}

/** The reply a broadcast gets when the mempool refuses it as known (endpointExecution, Mempool.addTransaction). */
const knownReply = (error: string) => ({
    success: false,
    response: { message: "Failed to add transaction to mempool" },
    extra: { confirmationBlock: null, lastBlockNumber: HEAD, error },
    require_reply: false,
})

describe("a transaction this node holds or applied, sent to the RPC again", () => {
    beforeEach(() => {
        storeVerifies = 0
        // A store is judged at admission against the wall clock.
        setSystemTime(new Date((ATTESTED + 120) * 1000))
    })
    afterEach(() => {
        setSystemTime()
    })

    it("refuses a pending identity link before checking it again, with the reply the mempool gives a known transaction", async () => {
        const tx = link(GITHUB.hex)
        const first = await broadcast(tx)
        expect(first.success).toBe(true)
        expect(verifyCalls).toBe(1)

        for (let i = 0; i < 20; i++) {
            expect(await broadcast(tx)).toEqual(knownReply("Transaction already in mempool"))
        }
        expect(verifyCalls).toBe(1)
        expect(submitted).toEqual([tx.hash])
    })

    it("refuses a pending tlsn_store before checking it again, with the reply the mempool gives a known transaction", async () => {
        verifyAsStore()
        const st = rpcStore()
        const first = await broadcast(st)
        expect(first.success).toBe(true)
        expect(storeVerifies).toBe(1)

        for (let i = 0; i < 20; i++) {
            expect(await broadcast(st)).toEqual(knownReply("Transaction already in mempool"))
        }
        expect(storeVerifies).toBe(1)
        expect(submitted).toEqual([st.hash])
    })

    it("refuses an identity link or a tlsn_store already on chain without checking it", async () => {
        verifyAsStore()
        const tx = link(GITHUB.hex)
        const st = rpcStore()
        onChain.add(tx.hash)
        onChain.add(st.hash)
        for (let i = 0; i < 20; i++) {
            expect(await broadcast(tx)).toEqual(knownReply("Transaction already executed"))
            expect(await broadcast(st)).toEqual(knownReply("Transaction already executed"))
        }
        expect(verifyCalls).toBe(0)
        expect(storeVerifies).toBe(0)
        expect(submitted).toHaveLength(0)
    })

    it("does not check again until the tip moves a tlsn_store refused on its token row, with retryable refusals, and checks it at the next tip", async () => {
        verifyAsStore()
        const cases: [Record<string, unknown>, boolean, string][] = [
            [{ expiresAtHeight: HEAD }, false, "EXPIRED"],
            [{ status: "stored" }, false, "ALREADY_USED"],
            [{}, true, "is already stored on token"],
        ]
        for (const [change, sameAttestation, why] of cases) {
            storeVerifies = 0
            getSharedState.lastBlockNumber = HEAD
            simulateOnTokenRow(change, sameAttestation)
            const st = rpcStore()
            const first = await broadcast(st)
            expect(first.success).toBe(false)
            expect(first.extra.error).toContain(why)
            expect(first.extra.retryable).toBeUndefined()
            for (let i = 1; i < 20; i++) {
                const again = await broadcast(st)
                expect(again.success).toBe(false)
                expect(again.extra.error).toBe(REFUSED_AT_TIP)
                expect(again.extra.error).not.toContain("already")
                expect(again.extra.retryable).toBe(true)
            }
            expect(storeVerifies).toBe(1)

            getSharedState.lastBlockNumber = HEAD + 1
            const next = await broadcast(st)
            expect(next.extra.error).toContain(why)
            expect(storeVerifies).toBe(2)
        }
        expect(submitted).toHaveLength(0)
    })

    it("does not check again until the tip moves a tlsn_store the simulation refuses after its check passed, and checks it at the next tip", async () => {
        verifyAsStore()
        const st = rpcStore()
        ;(HandleGCR as any).applyTransaction = async () => ({ success: false, message: "Insufficient balance" })
        const first = await broadcast(st)
        expect(first.success).toBe(false)
        expect(first.extra.error).toContain("Insufficient balance")
        expect(first.extra.retryable).toBeUndefined()
        const again = await broadcast(st)
        expect(again.success).toBe(false)
        expect(again.extra.error).toBe(REFUSED_AT_TIP)
        expect(again.extra.retryable).toBe(true)
        expect(storeVerifies).toBe(1)

        getSharedState.lastBlockNumber = HEAD + 1
        expect((await broadcast(st)).extra.error).toContain("Insufficient balance")
        expect(storeVerifies).toBe(2)
        expect(submitted).toHaveLength(0)
    })

    // Was "checks again a tlsn_store whose simulation threw ...": the simulation still runs at each resend, but the
    // presentation check reuses the pass it made at this tip.
    it("simulates again a tlsn_store whose simulation threw, or could not read state, reusing its pass", async () => {
        verifyAsStore()
        const st = rpcStore()
        let simulations = 0
        ;(HandleGCR as any).applyTransaction = async () => {
            simulations++
            throw new StateReadError("tlsn token row", "database down")
        }
        await expect(broadcast(st)).rejects.toBeInstanceOf(StateReadError)
        await expect(broadcast(st)).rejects.toBeInstanceOf(StateReadError)
        expect(simulations).toBe(2)
        expect(storeVerifies).toBe(1)

        let entityReads = 0
        ;(HandleGCR as any).prepareEntities = async () => {
            entityReads++
            throw new StateReadError("tlsn token row", "database down")
        }
        await expect(broadcast(st)).rejects.toBeInstanceOf(StateReadError)
        await expect(broadcast(st)).rejects.toBeInstanceOf(StateReadError)
        expect(entityReads).toBe(2)
        expect(storeVerifies).toBe(1)
        expect(submitted).toHaveLength(0)

        // Checked again at the next tip.
        getSharedState.lastBlockNumber = HEAD + 1
        await expect(broadcast(st)).rejects.toBeInstanceOf(StateReadError)
        expect(storeVerifies).toBe(2)
    })
})

describe("a broadcast refused for its attested time, sent to the RPC again at the same tip", () => {
    beforeEach(() => {
        storeVerifies = 0
    })
    afterEach(() => {
        setSystemTime()
    })

    it("checks again a tlsn_store refused for an attestation from the future, and admits it once the wall clock catches up", async () => {
        verifyAsStore()
        // Attested 61 s after the wall clock, past the 60 s skew.
        setSystemTime(new Date((ATTESTED - 61) * 1000))
        const st = rpcStore()
        for (let i = 1; i <= 2; i++) {
            const early = await broadcast(st)
            expect(early.success).toBe(false)
            expect(early.extra.error).toContain("attestation is from the future")
            expect(early.extra.error).not.toContain(REFUSED_AT_TIP)
            expect(early.extra.retryable).toBeUndefined()
            expect(storeVerifies).toBe(i)
        }

        // One second later, at the same tip.
        setSystemTime(new Date((ATTESTED - 60) * 1000))
        const later = await broadcast(st)
        expect(getSharedState.lastBlockNumber).toBe(HEAD)
        expect(later.success).toBe(true)
        expect(storeVerifies).toBe(3)
        expect(submitted).toEqual([st.hash])
    })

    it("does not check again at the same tip a tlsn_store refused for a stale attestation while the wall clock reads the same time, and checks it at the next tip", async () => {
        verifyAsStore()
        setSystemTime(new Date((ATTESTED + 3600 + 120) * 1000))
        const st = rpcStore()
        const first = await broadcast(st)
        expect(first.success).toBe(false)
        expect(first.extra.error).toContain("attestation is stale")
        expect(first.extra.retryable).toBeUndefined()
        for (let i = 1; i < 20; i++) {
            const again = await broadcast(st)
            expect(again.success).toBe(false)
            expect(again.extra.error).toBe(REFUSED_AT_TIP)
            expect(again.extra.retryable).toBe(true)
        }
        expect(storeVerifies).toBe(1)

        getSharedState.lastBlockNumber = HEAD + 1
        expect((await broadcast(st)).extra.error).toContain("attestation is stale")
        expect(storeVerifies).toBe(2)
        expect(submitted).toHaveLength(0)
    })

    it("does not check again at the same tip a tlsn_store refused for a stale attestation once the wall clock reads later", async () => {
        verifyAsStore()
        // Attested 3601 s before the wall clock, past the 3600 s window.
        setSystemTime(new Date((ATTESTED + 3601) * 1000))
        const st = rpcStore()
        const first = await broadcast(st)
        expect(first.success).toBe(false)
        expect(first.extra.error).toContain("attestation is stale")
        expect(storeVerifies).toBe(1)

        setSystemTime(new Date((ATTESTED + 3602) * 1000))
        const later = await broadcast(st)
        expect(getSharedState.lastBlockNumber).toBe(HEAD)
        expect(later.success).toBe(false)
        expect(later.extra.error).toBe(REFUSED_AT_TIP)
        expect(later.extra.retryable).toBe(true)
        expect(storeVerifies).toBe(1)
        expect(submitted).toHaveLength(0)
    })

    it("checks again at the same tip a tlsn_store refused for a stale attestation once the wall clock reads earlier than when it was refused, and admits it", async () => {
        verifyAsStore()
        setSystemTime(new Date((ATTESTED + 3601) * 1000))
        const st = rpcStore()
        const first = await broadcast(st)
        expect(first.success).toBe(false)
        expect(first.extra.error).toContain("attestation is stale")
        expect(storeVerifies).toBe(1)

        // The wall clock is set back two seconds, at the same tip.
        setSystemTime(new Date((ATTESTED + 3599) * 1000))
        const back = await broadcast(st)
        expect(getSharedState.lastBlockNumber).toBe(HEAD)
        expect(back.success).toBe(true)
        expect(storeVerifies).toBe(2)
        expect(submitted).toEqual([st.hash])
    })

    it("does not check again until the tip moves a link refused for a stale attestation, though the wall clock reads earlier", async () => {
        // A link is judged at the tip block's time, which moves with the tip only.
        chain.tipTimeSec = ATTESTED + 3601
        setSystemTime(new Date((ATTESTED + 3601) * 1000))
        const tx = link(GITHUB.hex)
        const first = await broadcast(tx)
        expect(first.success).toBe(false)
        expect(first.extra.message).toContain("attestation is stale")
        expect(first.extra.retryable).toBeUndefined()

        setSystemTime(new Date((ATTESTED + 3599) * 1000))
        for (let i = 1; i < 20; i++) {
            const again = await broadcast(tx)
            expect(again.success).toBe(false)
            expect(again.extra.message).toContain(REFUSED_AT_TIP)
            expect(again.extra.retryable).toBe(true)
        }
        expect(verifyCalls).toBe(1)
        expect(submitted).toHaveLength(0)
    })

    it("does not check again until the tip moves a link refused for an attestation from the future, though the wall clock caught up", async () => {
        // A link is judged at the tip block's time, which moves with the tip only.
        chain.tipTimeSec = ATTESTED - 61
        setSystemTime(new Date((ATTESTED - 61) * 1000))
        const tx = link(GITHUB.hex)
        const first = await broadcast(tx)
        expect(first.success).toBe(false)
        expect(first.extra.message).toContain("attestation is from the future")
        expect(first.extra.retryable).toBeUndefined()

        setSystemTime(new Date((ATTESTED + 120) * 1000))
        for (let i = 1; i < 20; i++) {
            const again = await broadcast(tx)
            expect(again.success).toBe(false)
            expect(again.extra.message).toContain(REFUSED_AT_TIP)
            expect(again.extra.retryable).toBe(true)
        }
        expect(verifyCalls).toBe(1)
        expect(submitted).toHaveLength(0)
    })
})

describe("the pool's age check before a presentation check", () => {
    beforeEach(() => {
        storeVerifies = 0
    })
    afterEach(() => {
        setSystemTime()
    })

    it("refuses an expired link or tlsn_store with the pool's reply and no verifier instance, every time", async () => {
        verifyAsStore()
        const expired = rejectMessage("expired")
        const signedAt = Date.now() - getMempoolLimits().ttlMs - 1000
        const tx = link(GITHUB.hex)
        tx.content.timestamp = signedAt
        const st = rpcStore()
        st.content.timestamp = signedAt
        for (let i = 0; i < 3; i++) {
            const toRpc = await broadcast(tx)
            expect(toRpc.success).toBe(false)
            expect(toRpc.extra.message).toContain(expired)
            expect(toRpc.extra.retryable).toBeUndefined()
            expect(await checkIdentityAdmission(tx, 5_000, "gossip" as never)).toEqual({ ok: false, reason: expired })
            const stored = await broadcast(st)
            expect(stored.success).toBe(false)
            expect(stored.extra.error).toBe(expired)
            expect(stored.extra.retryable).toBeUndefined()
        }
        expect(verifyCalls).toBe(0)
        expect(storeVerifies).toBe(0)
        expect(submitted).toHaveLength(0)
    })

    it("refuses a future-dated tlsn_store with no verifier instance, keeps nothing, and checks and admits it once the clock reaches it at the same tip", async () => {
        verifyAsStore()
        setSystemTime(new Date((ATTESTED + 120) * 1000))
        const st = rpcStore()
        st.content.timestamp = Date.now() + getMempoolLimits().maxFutureSkewMs + 1000
        for (let i = 0; i < 3; i++) {
            const early = await broadcast(st)
            expect(early.success).toBe(false)
            expect(early.extra.error).toBe(rejectMessage("future_dated"))
            expect(early.extra.retryable).toBeUndefined()
        }
        expect(storeVerifies).toBe(0)

        // Two seconds later, at the same tip.
        setSystemTime(new Date((ATTESTED + 122) * 1000))
        const later = await broadcast(st)
        expect(getSharedState.lastBlockNumber).toBe(HEAD)
        expect(later.success).toBe(true)
        expect(storeVerifies).toBe(1)
        expect(submitted).toEqual([st.hash])
    })
})

describe("a TLSN broadcast refused after its check passed, sent to the RPC again", () => {
    beforeEach(() => {
        storeVerifies = 0
    })
    afterEach(() => {
        setSystemTime()
    })

    // Rewritten from "does not check again until the tip moves a link the mempool refuses for its nonce": a nonce
    // held by another pending transaction, or a full pool, is freed by the pool without a block, so the refusal is
    // not kept; the pass is, so a replay costs the pool's judgement and no check. Its simulation, stubbed here, takes a
    // slot ("the RPC simulation of a TLSN identity link" below), so these resends run with the slots free.
    it("keeps no refusal by the pool after a link's check passed: resent at the same tip it reuses the pass, with no check, and is admitted once the pool frees its nonce or space", async () => {
        for (const poolRefusal of [(hash: string) => `Invalid nonce for transaction: ${hash} (expected >= 2)`, () => rejectMessage("pool_full")]) {
            verifyCalls = 0
            const tx = link(GITHUB.hex)
            insert.refusal = poolRefusal(tx.hash)
            const first = await broadcast(tx)
            expect(first.success).toBe(false)
            expect(first.extra.error).toBe(insert.refusal)
            expect(first.extra.retryable).toBeUndefined()
            expect(verifyCalls).toBe(1)

            // Replayed while the pool still refuses it: each is judged by the pool again, none checked again.
            for (let i = 1; i < 20; i++) {
                const again = await broadcast(tx)
                expect(again.success).toBe(false)
                expect(again.extra.error).toBe(insert.refusal)
                expect(again.extra.retryable).toBeUndefined()
            }
            expect(verifyCalls).toBe(1)

            // The pool frees the nonce or space without a new block.
            insert.refusal = null
            const admitted = await broadcast(tx)
            expect(getSharedState.lastBlockNumber).toBe(HEAD)
            expect(admitted.success).toBe(true)
            expect(verifyCalls).toBe(1)
            expect(submitted).toEqual([tx.hash])
            expect(slotsFree()).toBe(true)
            submitted.length = 0
            pooled.clear()
        }
    })

    it("checks a link again at the next tip after the pool refused it at the last", async () => {
        const tx = link(GITHUB.hex)
        insert.refusal = rejectMessage("pool_full")
        expect((await broadcast(tx)).extra.error).toBe(insert.refusal)
        expect((await broadcast(tx)).extra.error).toBe(insert.refusal)
        expect(verifyCalls).toBe(1)

        getSharedState.lastBlockNumber = HEAD + 1
        const free = holdSlots()
        try {
            // The pass made at HEAD is not reused: the check needs a slot, and both are held.
            const busy = await broadcast(tx)
            expect(busy.extra.message).toContain(BUSY)
            expect(busy.extra.retryable).toBe(true)
        } finally {
            free()
        }
        expect((await broadcast(tx)).extra.error).toBe(insert.refusal)
        expect(verifyCalls).toBe(2)
        expect(submitted).toHaveLength(0)
    })

    it("judges again only the attested time of a tlsn_store the pool refused after its check passed, resent at the same tip: admitted in time, refused once stale, with no verifier or slot", async () => {
        verifyAsStore()
        // Attested 3590 s before the wall clock, within the 3600 s window.
        setSystemTime(new Date((ATTESTED + 3590) * 1000))
        const st = rpcStore()
        insert.refusal = rejectMessage("pool_full")
        expect((await broadcast(st)).extra.error).toBe(insert.refusal)
        expect(storeVerifies).toBe(1)

        const free = holdSlots()
        try {
            for (let i = 1; i < 20; i++) expect((await broadcast(st)).extra.error).toBe(insert.refusal)
            expect(storeVerifies).toBe(1)

            // 3601 s after its attested time, at the same tip: refused for it as the first check would be, and kept.
            setSystemTime(new Date((ATTESTED + 3601) * 1000))
            insert.refusal = null
            const stale = await broadcast(st)
            expect(getSharedState.lastBlockNumber).toBe(HEAD)
            expect(stale.success).toBe(false)
            expect(stale.extra.error).toContain("tlsn_store presentation refused: attestation is stale")
            expect(stale.extra.retryable).toBeUndefined()
            const again = await broadcast(st)
            expect(again.extra.error).toBe(REFUSED_AT_TIP)
            expect(again.extra.retryable).toBe(true)
            expect(storeVerifies).toBe(1)
            expect(submitted).toHaveLength(0)

            // The wall clock set back into the window, at the same tip: in time, it goes on to the pool.
            setSystemTime(new Date((ATTESTED + 3599) * 1000))
            const admitted = await broadcast(st)
            expect(admitted.success).toBe(true)
            expect(storeVerifies).toBe(1)
            expect(submitted).toEqual([st.hash])
        } finally {
            free()
        }
    })

    it("refuses a tlsn_store whose reused pass is now from the future by the wall clock, and keeps nothing", async () => {
        verifyAsStore()
        // Attested 60 s after the wall clock, within the 60 s skew; signed a second earlier.
        setSystemTime(new Date((ATTESTED - 60) * 1000))
        const st = rpcStore()
        st.content.timestamp = (ATTESTED - 61) * 1000
        insert.refusal = rejectMessage("pool_full")
        expect((await broadcast(st)).extra.error).toBe(insert.refusal)
        expect(storeVerifies).toBe(1)

        // The wall clock set back to 61 s before its attested time, past the 60 s skew, at the same tip.
        insert.refusal = null
        setSystemTime(new Date((ATTESTED - 61) * 1000))
        for (let i = 0; i < 2; i++) {
            const early = await broadcast(st)
            expect(early.success).toBe(false)
            expect(early.extra.error).toContain("attestation is from the future")
            expect(early.extra.retryable).toBeUndefined()
        }
        setSystemTime(new Date((ATTESTED - 60) * 1000))
        expect((await broadcast(st)).success).toBe(true)
        expect(storeVerifies).toBe(1)
        expect(submitted).toEqual([st.hash])
    })

    it("does not check again until the tip moves a link a production node that is not staked refuses", async () => {
        getSharedState.PROD = true
        ;(GCR as any).getGCRValidatorsAtBlock = async () => []
        const tx = link(GITHUB.hex)
        const first = await broadcast(tx)
        expect(first.success).toBe(false)
        expect(first.extra.error).toBe("NOT_A_VALIDATOR")
        const again = await broadcast(tx)
        expect(again.success).toBe(false)
        expect(again.extra.message).toContain(REFUSED_AT_TIP)
        expect(again.extra.retryable).toBe(true)
        expect(verifyCalls).toBe(1)
        expect(submitted).toHaveLength(0)
    })

    // Was "checks again a link ...": the pool still judges each resend, but now reuses the pass its check made at this tip.
    it("judges again at the pool, reusing its pass, a link whose insert threw, or was refused from a throw or failed read, or by the pool's age check", async () => {
        const tx = link(GITHUB.hex)
        insert.throws = true
        expect((await broadcast(tx)).extra.message).toBe("Failed to add transaction to mempool")
        insert.throws = false
        // Mempool.addTransaction's caught insert error, verifyRpcEdits' caught one, and the
        // age check at the insert, which a transaction crossing the window after its check meets.
        const refusals = [
            "Error: Failed to add transaction to mempool",
            "gcr_edits verification error: fork state: database down",
            rejectMessage("future_dated"),
            rejectMessage("expired"),
        ]
        for (const refusal of refusals) {
            insert.refusal = refusal
            const reply = await broadcast(tx)
            expect(reply.extra.error).toBe(refusal)
            expect(reply.extra.retryable).toBeUndefined()
        }
        expect(verifyCalls).toBe(1)
        expect(submitted).toHaveLength(0)
    })

    it("checks again a link whose simulation refused it because chain state could not be read", async () => {
        const tx = link(GITHUB.hex)
        // The simulation's TLSN edit verifies the link again (tlsnRoutines), here with the tip read failing.
        ;(HandleGCR as any).applyTransaction = async (_entities: unknown, sim: any) => {
            chain.tipFails = true
            try {
                const verdict = await verifyTLSNProof(sim.content.data[1].payload, { sender: SENDER })
                return { success: verdict.success, message: verdict.message }
            } finally {
                chain.tipFails = false
            }
        }
        for (let i = 0; i < 2; i++) {
            const reply = await broadcast(tx)
            expect(reply.success).toBe(false)
            expect(reply.extra.error).toContain("chain state could not be read; try again later")
            expect(reply.extra.retryable).toBeUndefined()
        }
        expect(chain.failedTipReads).toBe(2)
        expect(submitted).toHaveLength(0)
    })

    it("checks a valid link and a valid tlsn_store once each and admits them", async () => {
        const tx = link(GITHUB.hex)
        expect((await broadcast(tx)).success).toBe(true)
        expect(verifyCalls).toBe(1)

        verifyAsStore()
        setSystemTime(new Date((ATTESTED + 120) * 1000))
        const st = rpcStore()
        expect((await broadcast(st)).success).toBe(true)
        expect(storeVerifies).toBe(1)
        expect(submitted).toEqual([tx.hash, st.hash])
    })
})

describe("the RPC simulation of a TLSN identity link", () => {
    const BUSY_REPLY = { error: "this node is checking other TLSNotary presentations; send the transaction again shortly", retryable: true }

    /** `link(hex)` carrying the identity edit its block applies, which verifies its presentation (tlsnRoutines). */
    function linkWithEdit(hex: string, claim: Record<string, unknown> = CLAIM): any {
        const tx = link(hex, claim as never)
        const { context, proof, ...rest } = tx.content.data[1].payload
        tx.content.gcr_edits = [
            {
                type: "identity",
                context: "tlsn",
                operation: "add",
                account: SENDER,
                txhash: tx.hash,
                isRollback: false,
                data: { context, data: { ...rest, proof: JSON.stringify(proof) } },
            },
        ]
        return tx
    }

    /** The rows the simulation reads, in memory: the sender's account and the token of its tlsn_request on chain. */
    const onChainRows = async () => ({
        accounts: new Map([[SENDER, { pubkey: SENDER, balance: 10n ** 18n, nonce: 0, identities: { web2: {}, xm: {} } }]]),
        storagePrograms: new Map(),
        tlsNotaries: new Map([[BIND.requestTxHash, { ...chain.requests.get(BIND.requestTxHash) }]]),
        atomicWorks: new Map(),
        resourceSlots: new Map(),
    })

    /** How many slots are free now: takes every free one, then frees them. */
    function freeSlots(): number {
        const taken = []
        for (let slot = startBroadcastCheck(nextHash()); slot.ok; slot = startBroadcastCheck(nextHash())) taken.push(slot)
        for (const slot of taken) slot.end()
        return taken.length
    }

    /** Sends `tx`, which the pool refuses after its check passed: one verifier instance for the check, one for the simulation. */
    async function passedAndPoolRefused(tx: any): Promise<void> {
        insert.refusal = rejectMessage("pool_full")
        const first = await broadcast(tx)
        expect(first.extra.error).toBe(insert.refusal)
        expect(verifyCalls).toBe(2)
    }

    beforeEach(() => {
        Object.assign(HandleGCR, { applyTransaction: saved.applyTransaction, prepareEntities: onChainRows })
    })

    it("refuses a resend at its pass's tip as busy and retryable, with no verifier instance, while both slots are held, and keeps nothing", async () => {
        const tx = linkWithEdit(GITHUB.hex)
        await passedAndPoolRefused(tx)

        const free = holdSlots()
        try {
            for (let i = 0; i < 5; i++) {
                const busy = await broadcast(tx)
                expect(busy.success).toBe(false)
                expect(busy.response).toBe(false)
                expect(busy.extra).toEqual(BUSY_REPLY)
            }
            expect(verifyCalls).toBe(2)
        } finally {
            free()
        }

        // Not kept: with the slots free the same resend is simulated, and the pool judges it again.
        const again = await broadcast(tx)
        expect(again.extra.error).toBe(insert.refusal)
        expect(verifyCalls).toBe(3)
        insert.refusal = null
        expect((await broadcast(tx)).success).toBe(true)
        expect(verifyCalls).toBe(4)
        expect(submitted).toEqual([tx.hash])
    })

    it("refuses a link as busy and retryable when its first simulation finds both slots taken after its check passed, keeps nothing as refused, and simulates its resend once, with no check", async () => {
        const tx = linkWithEdit(GITHUB.hex)
        /** Verifier instances made when each simulation reads its entities. */
        const simulatedAt: number[] = []
        ;(HandleGCR as any).prepareEntities = async () => {
            simulatedAt.push(verifyCalls)
            return await onChainRows()
        }

        // The first send's check, after its verifier, waits on its tlsn_request read in one slot.
        const openRequests = holdRequestReads()
        const first = broadcast(tx)
        await until(() => verifyCalls === 1 && reads.inFlight === 1)
        expect(freeSlots()).toBe(AT_ONCE - 1)
        // Takes both slots at the first turn they are free: once the check has ended, before its simulation asks for one.
        let free = () => {}
        const held = (async () => {
            for (let turn = 0; turn < 100_000 && freeSlots() < AT_ONCE; turn++) await Promise.resolve()
            free = holdSlots()
        })()
        openRequests()
        const busy = await first
        await held
        try {
            expect(busy.success).toBe(false)
            expect(busy.response).toBe(false)
            expect(busy.extra).toEqual(BUSY_REPLY)
            // The check's instance only: the simulation did not run.
            expect(verifyCalls).toBe(1)
            expect(simulatedAt).toEqual([])
            // Kept as passed, not as refused: with both slots still held its hash takes no slot, and is refused neither for good nor until the tip moves.
            const probe = startBroadcastCheck(tx.hash)
            expect(probe).toMatchObject({ ok: true, passed: {} })
            if (probe.ok) probe.end()
        } finally {
            free()
        }

        // The resend at the same tip: no check (the verifier had made one instance when its simulation began), one instance by the simulation.
        expect(freeSlots()).toBe(AT_ONCE)
        const again = await broadcast(tx)
        expect(again.success).toBe(true)
        expect(simulatedAt).toEqual([1])
        expect(verifyCalls).toBe(2)
        expect(submitted).toEqual([tx.hash])
        expect(freeSlots()).toBe(AT_ONCE)
    })

    it("runs each resend's simulation in a slot and frees it when the simulation settles, also when it throws", async () => {
        const tx = linkWithEdit(GITHUB.hex)
        const during: number[] = []
        const fails = { entities: false, apply: false }
        ;(HandleGCR as any).prepareEntities = async () => {
            during.push(freeSlots())
            if (fails.entities) throw new StateReadError("account", "database down")
            return await onChainRows()
        }
        ;(HandleGCR as any).applyTransaction = async (...args: unknown[]) => {
            during.push(freeSlots())
            if (fails.apply) throw new StateReadError("account", "database down")
            return await (saved.applyTransaction as (...a: unknown[]) => Promise<unknown>).apply(HandleGCR, args)
        }
        await passedAndPoolRefused(tx)
        expect(freeSlots()).toBe(AT_ONCE)
        for (let i = 0; i < 3; i++) {
            expect((await broadcast(tx)).extra.error).toBe(insert.refusal)
            expect(freeSlots()).toBe(AT_ONCE)
        }
        for (const failing of ["apply", "entities"] as const) {
            fails[failing] = true
            await expect(broadcast(tx)).rejects.toBeInstanceOf(StateReadError)
            expect(freeSlots()).toBe(AT_ONCE)
            fails[failing] = false
        }
        // One slot held by the simulation, the other free, at each entity read and apply.
        expect(during).toEqual(Array(11).fill(AT_ONCE - 1))
        expect(verifyCalls).toBe(5)
        expect(submitted).toHaveLength(0)
    })

    it("runs at most two simulations of one passed link at once: of 30 concurrent resends at one tip the rest get the busy reply", async () => {
        const tx = linkWithEdit(GITHUB.hex)
        await passedAndPoolRefused(tx)

        // Entity reads wait until opened, so the simulations that took a slot are in flight while the others arrive.
        let open = () => {}
        const gate = new Promise<void>(resolve => {
            open = resolve
        })
        const simulating = { now: 0, most: 0 }
        ;(HandleGCR as any).prepareEntities = async () => {
            simulating.most = Math.max(simulating.most, ++simulating.now)
            await gate
            return await onChainRows()
        }
        ;(HandleGCR as any).applyTransaction = async (...args: unknown[]) => {
            try {
                return await (saved.applyTransaction as (...a: unknown[]) => Promise<unknown>).apply(HandleGCR, args)
            } finally {
                simulating.now--
            }
        }
        const replies: any[] = []
        const sends = Array.from({ length: 30 }, () => broadcast(tx).then(reply => replies.push(reply)))
        await until(() => replies.length === 28)
        expect(verifyCalls).toBe(2)
        open()
        await Promise.all(sends)

        const busy = replies.filter(reply => reply.extra?.error === BUSY_REPLY.error)
        expect(busy).toHaveLength(28)
        for (const reply of busy) expect(reply.extra).toEqual(BUSY_REPLY)
        expect(replies.filter(reply => reply.extra?.error === insert.refusal)).toHaveLength(2)
        expect(simulating.most).toBe(AT_ONCE)
        expect(verifyCalls).toBe(2 + AT_ONCE)
        expect(freeSlots()).toBe(AT_ONCE)
    })

    it("runs the simulation of a non-TLSN identity tx, a TLSN unlink, or a link before tlsnVerified without a slot", async () => {
        const simulated: string[] = []
        ;(HandleGCR as any).applyTransaction = async (_entities: unknown, sim: { hash: string }) => {
            simulated.push(sim.hash)
            return { success: true, message: "" }
        }
        const xmRemove = link(GITHUB.hex)
        xmRemove.content.data[1] = { method: "xm_identity_remove", context: "xm", payload: { chain: "evm", subchain: "mainnet", isEVM: true, targetAddress: "0x" + "aa".repeat(20) } }
        const unlink = link(GITHUB.hex)
        unlink.content.data[1] = { method: "tlsn_identity_remove", context: "tlsn", payload: { context: "github", username: CLAIM.username } }
        // Before tlsnVerified (and tlsnProofEnforcement) the check reads the structure of a claim its recv bytes carry.
        const recv = Buffer.from(GITHUB.output.recv, "hex")
        const early = link(GITHUB.hex, {
            ...CLAIM,
            recvHash: createHash("sha256").update(recv).digest("hex"),
            revealedRecv: Array.from(recv),
        } as never)

        const free = holdSlots()
        try {
            expect(await broadcast(xmRemove)).toMatchObject({ success: true })
            expect(await broadcast(unlink)).toMatchObject({ success: true })
            for (const fork of ["tlsnVerified", "tlsnProofEnforcement"] as const) {
                getSharedState.forkConfig[fork] = { ...getSharedState.forkConfig[fork], activationHeight: HEAD + 1 } as never
            }
            expect(await broadcast(early)).toMatchObject({ success: true })
        } finally {
            free()
        }
        expect(simulated).toEqual([xmRemove.hash, unlink.hash, early.hash])
        expect(submitted).toEqual([xmRemove.hash, unlink.hash, early.hash])
        expect(verifyCalls).toBe(0)
    })
})
