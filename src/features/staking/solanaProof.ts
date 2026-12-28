import type {
    Connection,
    ParsedAccountData,
    ParsedInstruction,
    ParsedTransactionMeta,
    ParsedTransactionWithMeta,
    PartiallyDecodedInstruction,
    TokenBalance,
} from "@solana/web3.js"
import { PublicKey } from "@solana/web3.js"
import bs58 from "bs58"
import type { ValidatorNftProof } from "./types"
import { rememberProofSlot, resetProvenProofSlotsForTesting } from "./provenProofSlots"
import {
    SOLANA_ACCOUNT_MAX_BYTES,
    SOLANA_TX_MAX_BYTES,
    SolanaAbsentError,
    SolanaReadBusyError,
    SolanaUnreachableError,
    SolanaLaggingError,
    askEverySolana,
    sharedSolanaRead,
    withSolana,
    type SolanaPoll,
    type SolanaReadLane,
} from "./solanaRpc"

/**
 * Verification of the Solana side of validator gating: the proof a wallet
 * signs to back a seat, the wallet still holding the NFT, and the transfer
 * a challenge cites as evidence that it no longer does.
 *
 * A result is `invalid` only when a healthy endpoint answered and the
 * answer fails a rule. Every transport failure is `unreachable`, so a
 * caller can tell "reject" from "try again". A stake's NFT proof, the
 * proof of the seat it would evict, and challenge evidence are judged only
 * when endpoints with two different host names return the same view of
 * the transaction (fetchAgreedBy).
 */

export type SolanaCheck =
    | { status: "valid"; slot: number; tokenAccount?: string }
    | { status: "invalid"; reason: string }
    | { status: "unreachable"; reason: string; busy?: boolean }

export const MEMO_PROGRAM_IDS = new Set([
    "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr",
    "Memo1UhkJRfHyvLMcVucJwxXeuD728EqVDDwQDxFMNo",
])

export const PROOF_MEMO_PREFIX = "demos-validator:"

/** Clock skew tolerated between the Solana block time and the Demos tx timestamp. */
export const PROOF_CLOCK_SKEW_SECONDS = 60

/** Oldest a proof may be at stake time. Consensus-relevant: every node holds the same value. */
export const PROOF_MAX_AGE_SECONDS = 86_400

const BASE58 = /^[1-9A-HJ-NP-Za-km-z]{32,88}$/

/** What the proof transaction itself says, independent of who stakes with it. */
type InspectedProof =
    | { status: "invalid"; reason: string }
    | Unreachable
    | { status: "valid"; slot: number; named: string; blockTime: number; tokenAccount?: string }

/** Inspections by signature, mint and owner. A verdict is kept for good. */
const proofCache = new Map<string, InspectedProof>()

/** A transport failure or unknown signature is kept this long, so a flood of made-up proofs or a Solana outage does not cost a read at every merge. */
export const UNREACHABLE_CACHE_MS = 60_000
type Unreachable = { status: "unreachable"; reason: string; busy?: boolean; lagging?: boolean }
const unreachableUntil = new Map<string, { until: number; result: Unreachable }>()

/**
 * Keys are chosen by senders, so each cache holds at most this many, losing
 * its oldest entry past it. Emptying it instead would let a flood of made-up
 * proofs lift every outage mark at once.
 */
export const CACHE_CAP = 10_000

function remember<K, V>(cache: Map<K, V>, key: K, value: V): void {
    cache.delete(key)
    while (cache.size >= CACHE_CAP) {
        const oldest = cache.keys().next()
        if (oldest.done) break
        cache.delete(oldest.value)
    }
    cache.set(key, value)
}

/**
 * How a check reads Solana. Admission takes the default and may answer from
 * the unreachable cache. The merge and the block-building re-judge pass
 * `fresh`: a cached outage there would keep one member refusing a seat its
 * peers already read as recovered, and the members would build different
 * blocks for up to UNREACHABLE_CACHE_MS. A fresh read still records an
 * outage it meets, so admission stays throttled.
 */
export interface SolanaReadOptions {
    fresh?: boolean
    /**
     * Keep no outage mark: the read runs alongside another whose verdict
     * decides whether its answer is needed. keepOutage keeps it once it is.
     */
    unmarked?: boolean
    /** Solana read lane (`intake` by default). */
    lane?: SolanaReadLane
    local?: boolean
    parallel?: boolean
    onBeforeRead?: () => string | null
    /**
     * Whether `seatHolderChallenge` is active for this judgement: enables
     * 32-byte current-holder and burn challenge evidence and current-holding
     * cross-owner rebinds.
     */
    seatHolderChallenge?: boolean
}

function recentlyUnreachable(key: string, options: SolanaReadOptions): Unreachable | null {
    const recent = options.fresh ? undefined : unreachableUntil.get(key)
    if (recent !== undefined && recent.until > Date.now()) return recent.result
    const refused = options.onBeforeRead?.()
    return refused ? { status: "unreachable", reason: refused, busy: true } : null
}

/** The outage key of each result an `unmarked` read did not mark. */
const unkeptOutages = new WeakMap<Unreachable, string>()

function markUnreachable(key: string, result: Unreachable, options: SolanaReadOptions = {}): Unreachable {
    // Neither a local busy refusal nor hosts still catching up is an outage
    if (result.busy || result.lagging) return result
    if (options.unmarked) unkeptOutages.set(result, key)
    else remember(unreachableUntil, key, { until: Date.now() + UNREACHABLE_CACHE_MS, result })
    return result
}

/**
 * Mark the outage an `unmarked` read met, now that its answer was needed.
 * Once: a later read answered from that mark returns the same result, and
 * must not extend it.
 */
export function keepOutage(check: SolanaCheck): void {
    if (check.status !== "unreachable") return
    const key = unkeptOutages.get(check)
    unkeptOutages.delete(check)
    if (key !== undefined) markUnreachable(key, check)
}

/** An answer came back, so admission need not wait out an outage already over. */
function answered(key: string): void {
    unreachableUntil.delete(key)
}

export function resetSolanaProofCacheForTesting(): void {
    proofCache.clear()
    unreachableUntil.clear()
    heldBackAt.clear()
    resetProvenProofSlotsForTesting()
}

function invalid(reason: string): { status: "invalid"; reason: string } {
    return { status: "invalid", reason }
}

function unreachable(e: unknown): Unreachable {
    return {
        status: "unreachable",
        reason: e instanceof Error ? e.message : String(e),
        ...(e instanceof SolanaReadBusyError ? { busy: true } : {}),
        ...(e instanceof SolanaLaggingError ? { lagging: true } : {}),
    }
}

/** The memo text of a parsed instruction from the Memo program, or null. */
function memoOf(
    instruction: ParsedInstruction | PartiallyDecodedInstruction,
): string | null {
    if (!MEMO_PROGRAM_IDS.has(instruction.programId.toBase58())) return null
    const parsed = (instruction as ParsedInstruction).parsed
    return typeof parsed === "string" ? parsed : null
}

/** The memos in a transaction's top-level instructions, in order. */
export function memosOf(tx: ParsedTransactionWithMeta): string[] {
    const memos: string[] = []
    for (const instruction of tx.transaction.message.instructions) {
        const memo = memoOf(instruction)
        if (memo !== null) memos.push(memo)
    }
    return memos
}

/** Whether `owner` signed the transaction. */
export function signedBy(tx: ParsedTransactionWithMeta, owner: string): boolean {
    return tx.transaction.message.accountKeys.some(
        key => key.signer && key.pubkey.toBase58() === owner,
    )
}

/** The raw amount of `mint` held by `owner` across its token accounts in a balance list, "0" when absent. */
export function balanceOf(
    balances: TokenBalance[] | null | undefined,
    mint: string,
    owner: string,
): string {
    let total = 0n
    for (const balance of balances ?? []) {
        if (balance.mint === mint && balance.owner === owner) {
            total += BigInt(balance.uiTokenAmount.amount)
        }
    }
    return total.toString()
}

/** A finalized transaction with its metadata and both token balance lists. */
type BalancedTransaction = ParsedTransactionWithMeta & {
    meta: ParsedTransactionMeta & { preTokenBalances: TokenBalance[]; postTokenBalances: TokenBalance[] }
}

/** A finalized transaction with everything the rules below read from it. */
type FullTransaction = BalancedTransaction & { blockTime: number }

/** Whether an answer carries its metadata and both token balance lists. */
function hasBalances(tx: ParsedTransactionWithMeta): tx is BalancedTransaction {
    return !!tx.meta && Array.isArray(tx.meta.preTokenBalances) && Array.isArray(tx.meta.postTokenBalances)
}

/** Whether an answer carries a numeric slot; its metadata and balances are not read. */
function hasSlot(tx: ParsedTransactionWithMeta): tx is ParsedTransactionWithMeta {
    return typeof tx.slot === "number"
}

/** Whether `instruction` is a memo; one this node cannot read is not. */
function isMemo(instruction: ParsedInstruction | PartiallyDecodedInstruction): boolean {
    try {
        return memoOf(instruction) !== null
    } catch {
        return false
    }
}

/** `fields` without the ones that are undefined. */
function present<T extends object>(fields: T): Partial<T> {
    return Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined)) as Partial<T>
}

/** The mint and owner whose balances a check reads. */
type Holder = { mint: string; owner: string }

/** Post-balance token account addresses kept outside the shared tx shape. */
const txTokenAccounts = new WeakMap<ParsedTransactionWithMeta, Map<number, string>>()

/**
 * What the shared read keeps of an answer: what some check reads from it
 * (slot, block time, outcome, the token balances of `holder`, the signing
 * keys and the memo instructions), not each endpoint's whole transaction
 * with its logs, inner instructions and every other account's balances.
 * `holder` null keeps no balances.
 */
function keptOf(tx: ParsedTransactionWithMeta | null, holder: Holder | null): ParsedTransactionWithMeta | null {
    if (tx === null || typeof tx !== "object") return null
    const { meta, transaction } = tx
    const message = transaction?.message
    const held = (list: TokenBalance[] | null | undefined): TokenBalance[] | null | undefined =>
        Array.isArray(list)
            ? list.filter(b => holder !== null && b?.mint === holder.mint && b?.owner === holder.owner)
            : list
    const kept = present({
        slot: tx.slot,
        blockTime: tx.blockTime,
        meta: meta
            ? present({
                  err: meta.err,
                  preTokenBalances: held(meta.preTokenBalances),
                  postTokenBalances: held(meta.postTokenBalances),
              })
            : meta,
        transaction: message
            ? {
                  message: {
                      accountKeys: (message.accountKeys ?? []).filter(key => key?.signer === true),
                      instructions: (message.instructions ?? []).filter(isMemo),
                  },
              }
            : transaction,
    }) as unknown as ParsedTransactionWithMeta
    const rawKeys = message?.accountKeys
    const keptPost = kept.meta?.postTokenBalances
    if (Array.isArray(rawKeys) && Array.isArray(keptPost)) {
        const accounts = new Map<number, string>()
        for (const balance of keptPost) {
            if (typeof balance?.accountIndex !== "number") continue
            const entry = rawKeys[balance.accountIndex] as { pubkey?: unknown } | undefined
            const pubkey = entry && typeof entry === "object" && "pubkey" in entry ? entry.pubkey : entry
            const addr = typeof pubkey === "string" ? pubkey : (pubkey as { toBase58?: () => string } | undefined)?.toBase58?.()
            if (typeof addr === "string" && addr.length > 0) accounts.set(balance.accountIndex, addr)
        }
        if (accounts.size > 0) txTokenAccounts.set(kept, accounts)
    }
    return kept
}

/** Token account that `tx`'s post token balances leave `mint` in for `owner`, or null. */
function proofTokenAccount(tx: BalancedTransaction, mint: string, owner: string): string | null {
    const accounts = txTokenAccounts.get(tx)
    if (!accounts) return null
    const matched = tx.meta.postTokenBalances.filter(
        b => b.mint === mint && b.owner === owner && b.uiTokenAmount?.amount === "1",
    )
    if (matched.length !== 1 || typeof matched[0].accountIndex !== "number") return null
    return accounts.get(matched[0].accountIndex) ?? null
}

/** Whether an answer carries what a check reads from it. */
type Carries<T extends ParsedTransactionWithMeta> = (tx: ParsedTransactionWithMeta) => tx is T

/** The fields of a transaction a check compares across endpoints. */
type TransactionView<T> = (tx: T) => unknown[]

function agreeOnView<T extends ParsedTransactionWithMeta>(poll: SolanaPoll<ParsedTransactionWithMeta | null>, what: string, carries: Carries<T>, view: TransactionView<T>, timed: boolean): { ok: true; tx: T } | { ok: false; reason: string } {
    const groups = new Map<string, { tx: T; hosts: Set<string> }>()
    let positive = 0
    for (let i = 0; i < poll.answers.length; i++) {
        const tx = poll.answers[i]
        if (tx === null || !carries(tx) || (timed && typeof tx.blockTime !== "number")) continue
        let key: string
        try { key = JSON.stringify(timed ? [...view(tx), tx.blockTime] : view(tx)) } catch { continue }
        positive++
        const group = groups.get(key) ?? { tx, hosts: new Set<string>() }
        if (!groups.has(key)) groups.set(key, group)
        if (poll.hostKeys[i] !== null) group.hosts.add(poll.hostKeys[i]!)
    }
    const agreed = [...groups.values()].filter(g => g.hosts.size >= 2)
    if (agreed.length === 1) return { ok: true, tx: agreed[0].tx }
    if (agreed.length > 1) return { ok: false, reason: `${what}: the endpoints that answered disagree (${agreed.length} views each on at least two hosts)` }
    if (positive === 0) return { ok: false, reason: `${what}: not found${timed ? " with a block time" : ""} at the ${poll.answers.length} endpoints that answered` }
    if (groups.size > 1) return { ok: false, reason: `${what}: the endpoints that answered disagree (${positive} of ${poll.answers.length} return it, no view on two hosts)` }
    return { ok: false, reason: `${what}: returned${timed ? " with a block time" : ""} from ${[...groups.values()][0].hosts.size} host name(s) of ${poll.endpoints} endpoints; two must agree` }
}

/**
 * `signature` as endpoints with at least two different host names (endpointHostKey)
 * return it alike; `null`, malformed/partial answers, errors and timeouts abstain.
 * A unique view returned by at least two distinct host names agrees; anything else
 * is unreachable. Shared past the read only when decided or every endpoint answered.
 */
function fetchAgreedBy<T extends ParsedTransactionWithMeta>(
    signature: string,
    what: string,
    carries: Carries<T>,
    viewName: string,
    view: TransactionView<T>,
    holder: Holder | null,
    timed: true,
    lane?: SolanaReadLane,
): Promise<T & { blockTime: number }>
function fetchAgreedBy<T extends ParsedTransactionWithMeta>(
    signature: string,
    what: string,
    carries: Carries<T>,
    viewName: string,
    view: TransactionView<T>,
    holder: Holder | null,
    timed: false,
    lane?: SolanaReadLane,
): Promise<T>
async function fetchAgreedBy<T extends ParsedTransactionWithMeta>(
    signature: string,
    what: string,
    carries: Carries<T>,
    viewName: string,
    view: TransactionView<T>,
    holder: Holder | null,
    timed: boolean,
    lane: SolanaReadLane = "intake",
): Promise<T> {
    const key = `agreed:${viewName}:${carries.name}:${timed ? "timed" : "untimed"}:${signature}`
    const poll = await sharedSolanaRead(key, async () => {
        const asked = await askEverySolana(what, connection =>
            connection.getParsedTransaction(signature, {
                commitment: "finalized",
                maxSupportedTransactionVersion: 0,
            }),
        lane, SOLANA_TX_MAX_BYTES)
        // Nothing answered: a transport failure, not shared past this read.
        if (asked.answers.length === 0) {
            throw new SolanaUnreachableError(`${what}: ${asked.failures.join("; ")}`)
        }
        return { ...asked, answers: asked.answers.map(tx => keptOf(tx, holder)) }
    }, lane, asked => agreeOnView(asked, what, carries, view, timed).ok || (asked.failures.length === 0 && asked.answers.every(tx => tx === null)))
    const outcome = agreeOnView(poll, what, carries, view, timed)
    if (outcome.ok === false) throw new SolanaUnreachableError(outcome.reason)
    return outcome.tx
}

/** What the proof rules read from a transaction for `proof`'s mint and owner. */
function proofView(tx: BalancedTransaction, proof: ValidatorNftProof, withTokenAccount = false): unknown[] {
    return [
        tx.slot,
        tx.meta.err === null,
        signedBy(tx, proof.owner),
        balanceOf(tx.meta.preTokenBalances, proof.mint, proof.owner),
        balanceOf(tx.meta.postTokenBalances, proof.mint, proof.owner),
        memosOf(tx).filter(m => m.startsWith(PROOF_MEMO_PREFIX)),
        ...(withTokenAccount ? [proofTokenAccount(tx, proof.mint, proof.owner)] : []),
    ]
}

/** What a challenge reads from a transaction: its slot, whether it failed, and the balances of the recorded mint and owner. */
function challengeView(tx: BalancedTransaction, recorded: ValidatorNftProof): unknown[] {
    return [
        tx.slot,
        tx.meta.err === null,
        balanceOf(tx.meta.preTokenBalances, recorded.mint, recorded.owner),
        balanceOf(tx.meta.postTokenBalances, recorded.mint, recorded.owner),
    ]
}

/**
 * Check a stake's NFT proof against the chain. `validatorAddress` is the
 * Demos address the memo must name; `txTimestampMs` is the stake tx's
 * signed timestamp, which bounds the proof's age by `maxAgeSeconds`. The
 * proof is judged, and its verdict kept, only when endpoints with two
 * different host names return it alike (fetchAgreedBy, proofView).
 */
export function proofCached(proof: ValidatorNftProof, withTokenAccount = false): boolean {
    const key = `${proof.proofTx}:${proof.mint}:${proof.owner}${withTokenAccount ? ":ta" : ""}`
    return proofCache.has(key) || (unreachableUntil.get(key)?.until ?? 0) > Date.now()
}

export async function verifyNftProof(
    proof: ValidatorNftProof,
    validatorAddress: string,
    txTimestampMs: number,
    maxAgeSeconds: number = PROOF_MAX_AGE_SECONDS,
    options: SolanaReadOptions = {},
): Promise<SolanaCheck> {
    for (const key of ["mint", "owner", "proofTx"] as const) {
        if (!BASE58.test(proof[key])) return invalid(`nft.${key} is not base58`)
    }
    const cacheKey = `${proof.proofTx}:${proof.mint}:${proof.owner}${options.seatHolderChallenge ? ":ta" : ""}`
    const cached = proofCache.get(cacheKey)
    if (cached === undefined) {
        const recent = recentlyUnreachable(cacheKey, options)
        if (recent !== null) return recent
    }
    const inspected = cached ?? (await inspectProof(proof, Boolean(options.seatHolderChallenge), options.lane))
    if (inspected.status === "unreachable") return markUnreachable(cacheKey, inspected)
    if (cached === undefined) {
        answered(cacheKey)
        remember(proofCache, cacheKey, inspected)
    }
    if (inspected.status === "invalid") return inspected
    rememberProofSlot(proof.proofTx, inspected.slot)

    const expected = validatorAddress.toLowerCase()
    if (inspected.named !== (expected.startsWith("0x") ? expected : `0x${expected}`)) {
        return invalid(`proof memo names ${inspected.named}, not ${validatorAddress}`)
    }
    const txSeconds = Math.floor(txTimestampMs / 1000)
    const maxAge = maxAgeSeconds
    if (inspected.blockTime > txSeconds + PROOF_CLOCK_SKEW_SECONDS) {
        return invalid("proof is later than the stake transaction")
    }
    if (txSeconds - inspected.blockTime > maxAge) {
        return invalid(`proof is older than ${maxAge}s`)
    }
    return {
        status: "valid",
        slot: inspected.slot,
        ...(inspected.tokenAccount ? { tokenAccount: inspected.tokenAccount } : {}),
    }
}

/** The rules on the proof transaction itself, independent of who stakes with it. */
async function inspectProof(
    proof: ValidatorNftProof,
    withTokenAccount = false,
    lane?: SolanaReadLane,
): Promise<InspectedProof> {
    let tx: FullTransaction
    try {
        tx = await fetchAgreedBy(
            proof.proofTx,
            "getParsedTransaction(proof)",
            hasBalances,
            `proofView:${proof.mint}:${proof.owner}${withTokenAccount ? ":ta" : ""}`,
            t => proofView(t, proof, withTokenAccount),
            { mint: proof.mint, owner: proof.owner },
            true,
            lane,
        )
    } catch (e) {
        return unreachable(e)
    }
    if (tx.meta.err !== null) return invalid("proof transaction failed on Solana")
    if (!signedBy(tx, proof.owner)) return invalid("proof is not signed by nft.owner")
    if (balanceOf(tx.meta.postTokenBalances, proof.mint, proof.owner) !== "1") {
        return invalid("proof does not leave the NFT with nft.owner")
    }
    const memos = memosOf(tx).filter(m => m.startsWith(PROOF_MEMO_PREFIX))
    if (memos.length !== 1) return invalid("proof must carry exactly one demos-validator memo")
    const named = memos[0].slice(PROOF_MEMO_PREFIX.length).trim().toLowerCase()
    if (!/^(0x)?[0-9a-f]{64}$/.test(named)) {
        return invalid("proof memo does not name a Demos address")
    }
    const tokenAccount = withTokenAccount ? proofTokenAccount(tx, proof.mint, proof.owner) : null
    return {
        status: "valid",
        slot: tx.slot,
        named: named.startsWith("0x") ? named : `0x${named}`,
        blockTime: tx.blockTime,
        ...(tokenAccount ? { tokenAccount } : {}),
    }
}

/** What the shared owner read keeps of an answer. */
type Holding = { slot: number; holds: boolean }

const ASSOCIATED_TOKEN_PROGRAM = new PublicKey("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL")
/** SPL Token and Token-2022: a wallet's associated account differs per program. */
const TOKEN_PROGRAMS = [
    new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"),
    new PublicKey("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb"),
]

/** The accounts a wallet keeps `mint` in by default, one per token program. */
export function associatedTokenAccounts(owner: PublicKey, mint: PublicKey): PublicKey[] {
    return TOKEN_PROGRAMS.map(
        program =>
            PublicKey.findProgramAddressSync(
                [owner.toBuffer(), program.toBuffer(), mint.toBuffer()],
                ASSOCIATED_TOKEN_PROGRAM,
            )[0],
    )
}

/**
 * Whether `ownerKey` holds the single-supply NFT `mintKey` on one endpoint.
 * The wallet's associated token accounts are read first: public endpoints
 * serve plain account reads, while most refuse or throttle the indexed ones
 * (getTokenAccountsByOwner, getTokenLargestAccounts). An NFT found there is
 * held; one not found there may sit in another account of the wallet, so
 * only an indexed read may say it is gone.
 */
async function readHoldingOnEndpoint(
    connection: Connection,
    mintKey: PublicKey,
    ownerKey: PublicKey,
): Promise<Holding> {
    const mint = mintKey.toBase58()
    const owner = ownerKey.toBase58()
    const isHolding = (value: ParsedAccountResponse["value"]): boolean => {
        const account = parseTokenAccount({ value })
        return account !== null && account.mint === mint && account.owner === owner && account.amount === "1"
    }
    const associated = await connection.getMultipleParsedAccounts(
        associatedTokenAccounts(ownerKey, mintKey),
        { commitment: "finalized" },
    )
    if (typeof associated?.context?.slot !== "number") {
        throw new Error("getMultipleParsedAccounts returned no slot")
    }
    if (associated.value.some(isHolding)) return { slot: associated.context.slot, holds: true }

    let owned: Awaited<ReturnType<Connection["getParsedTokenAccountsByOwner"]>>
    try {
        owned = await connection.getParsedTokenAccountsByOwner(ownerKey, { mint: mintKey }, "finalized")
    } catch {
        // Not served here, or too many accounts for the reply cap
        return readHoldingFromLargest(connection, mintKey, mint, owner)
    }
    if (typeof owned?.context?.slot !== "number" || !Array.isArray(owned.value)) {
        throw new Error("getParsedTokenAccountsByOwner returned no slot or account list")
    }
    return { slot: owned.context.slot, holds: owned.value.some(entry => isHolding(entry.account)) }
}

/**
 * The same answer from the mint's side: reads its bounded largest-accounts
 * list, then the sole holding token account, and checks that account's mint,
 * owner and amount.
 */
async function readHoldingFromLargest(
    connection: Connection,
    mintKey: PublicKey,
    expectedMint: string,
    expectedOwner: string,
): Promise<Holding> {
    const largest = await connection.getTokenLargestAccounts(mintKey, "finalized")
    if (typeof largest?.context?.slot !== "number") {
        throw new Error("getTokenLargestAccounts returned no slot")
    }
    const holders = (largest.value ?? []).filter(entry => entry?.amount === "1")
    if (holders.length === 0) {
        return { slot: largest.context.slot, holds: false }
    }
    if (holders.length > 1) {
        throw new Error(`getTokenLargestAccounts returned ${holders.length} accounts holding 1 token`)
    }
    const holderKey =
        holders[0].address instanceof PublicKey
            ? holders[0].address
            : new PublicKey(holders[0].address)
    const info = await connection.getParsedAccountInfo(holderKey, "finalized")
    if (typeof info?.context?.slot !== "number") {
        throw new Error("getParsedAccountInfo(token) returned no slot")
    }
    const account = parseTokenAccount(info)
    if (!account || account.mint !== expectedMint || account.amount !== "1") {
        throw new Error("holding token account state did not match largest-account read")
    }
    return { slot: info.context.slot, holds: account.owner === expectedOwner }
}

/** One host's answer to the owner read: held only if every answer from it says so. */
type HostHolding = { host: string; holds: boolean; slot: number }

/**
 * Each host name's answer (endpointHostKey). A host with both answers counts
 * as gone only, so it cannot also vouch for the holding; its slot is that of
 * the answers it is counted by.
 */
function holdingByHost(poll: SolanaPoll<Holding>): HostHolding[] {
    const byHost = new Map<string, HostHolding>()
    poll.answers.forEach((answer, i) => {
        // An endpoint without a host name is its own voice: it shares no name with another.
        const host = poll.hostKeys[i] ?? `#${i}`
        const seen = byHost.get(host)
        if (!seen || (seen.holds && !answer.holds)) {
            byHost.set(host, { host, holds: answer.holds, slot: answer.slot })
        } else if (seen.holds === answer.holds) {
            seen.slot = Math.max(seen.slot, answer.slot)
        }
    })
    return [...byHost.values()]
}

/**
 * How far past the slot of every answer on the other side an answer may be
 * read and still count as newer: about a minute of slots. Finalized slots of
 * honest hosts stay within seconds of each other, and every node holds a
 * verdict back for as long as one host may lead, so one host answering some
 * nodes alone must not hold them for longer than a lagging host could.
 */
export const OWNER_SLOT_MAX_LEAD = 150

/**
 * A minority answer read at a later slot than every answer of the majority
 * is held back once: the majority may not have seen a transfer yet. The
 * slot it was first read at is kept here for as long as the host keeps
 * disagreeing, so a later read whose majority is already past that slot
 * outvotes the host, which would otherwise hold every read back by naming
 * a slot just ahead of the others.
 */
const heldBackAt = new Map<string, number>()

type OwnerVerdict =
    | { status: "valid"; slot: number }
    | { status: "invalid" }
    | { status: "unreachable"; reason: string }

/**
 * The verdict of one owner read, counted by host name. A verdict needs at
 * least two hosts (one when one endpoint is configured) and more hosts on
 * its side than on the other; the other side is outvoted unless one of its
 * hosts read at a later slot than every host of the majority, which holds
 * the verdict back for a later read.
 */
function ownerVerdict(key: string, poll: SolanaPoll<Holding>): OwnerVerdict {
    const hosts = holdingByHost(poll)
    const held = hosts.filter(h => h.holds)
    const gone = hosts.filter(h => !h.holds)
    const needed = Math.min(2, poll.endpoints)
    const [major, minor] = held.length > gone.length ? [held, gone] : [gone, held]
    if (major.length < needed || major.length === minor.length) {
        const why = held.length > 0 && gone.length > 0
            ? `endpoints disagree on whether nft.owner holds the NFT (${held.length} of ${hosts.length} hosts say it does)`
            : `only ${hosts.length} of ${poll.endpoints} endpoints answered whether nft.owner holds the NFT; ${needed} must agree`
        return { status: "unreachable", reason: why }
    }
    const majorSlot = Math.max(...major.map(h => h.slot))
    const majorFloor = Math.min(...major.map(h => h.slot))
    const newer = minor.filter(h => {
        const heldBack = heldBackAt.get(`${key}:${h.host}`)
        // Its earlier claim is behind every majority host now: the majority saw past it
        if (heldBack !== undefined && heldBack <= majorFloor) return false
        return h.slot > majorSlot && h.slot - majorSlot <= OWNER_SLOT_MAX_LEAD
    })
    // One host alone, lagging, pruned or hostile, never holds back what the
    // others agree on: members asking other endpoints would judge the seat
    // differently, and the host could hold it again each time it rejoins.
    // A seat taken on a stale majority is still open to the holder challenge.
    if (newer.length >= needed && newer.length > 1) {
        for (const h of newer) {
            if (!heldBackAt.has(`${key}:${h.host}`)) remember(heldBackAt, `${key}:${h.host}`, h.slot)
        }
        return {
            status: "unreachable",
            reason: `${newer.length} host(s) read whether nft.owner holds the NFT at a later slot than the ${major.length} that agree; judged again later`,
        }
    }
    // A host that agrees again may be held back afresh when it next disagrees
    for (const h of major) heldBackAt.delete(`${key}:${h.host}`)
    return major === held
        ? { status: "valid", slot: majorSlot }
        : { status: "invalid" }
}

/**
 * Whether `owner` holds `mint` now, at finalized commitment. Every endpoint
 * is asked: a lagging or pruned one answers an empty account list, and
 * taking that first answer as "no longer holds" would refuse a seat that
 * nodes with other endpoints accept. The answers are counted by host name
 * (ownerVerdict): the majority of at least two hosts decides, unless a
 * host on the other side read at a later slot.
 */
export async function verifyCurrentOwner(
    mint: string,
    owner: string,
    options: SolanaReadOptions = {},
): Promise<SolanaCheck> {
    const key = `owner:${mint}:${owner}`
    const recent = recentlyUnreachable(key, options)
    if (recent !== null) return recent
    let poll: SolanaPoll<Holding>
    try {
        poll = await sharedSolanaRead(key, async () => {
            const asked = await askEverySolana("NFT owner read", async connection =>
                readHoldingOnEndpoint(connection, new PublicKey(mint), new PublicKey(owner)),
            options.lane, SOLANA_ACCOUNT_MAX_BYTES)
            // Nothing answered: a transport failure, not shared past this read.
            if (asked.answers.length === 0) {
                throw new SolanaUnreachableError(
                    `NFT owner read: ${asked.failures.join("; ")}`,
                )
            }
            return asked
        }, options.lane, asked => asked.failures.length === 0)
    } catch (e) {
        return markUnreachable(key, unreachable(e), options)
    }
    const verdict = ownerVerdict(key, poll)
    if (verdict.status === "unreachable") return markUnreachable(key, verdict, options)
    answered(key)
    return verdict.status === "valid" ? verdict : invalid("nft.owner no longer holds the NFT")
}

type ParsedAccountResponse = Awaited<ReturnType<Connection["getParsedAccountInfo"]>>
type TokenAccountState = { mint: string; owner: string; amount: string }
type MintAccountState = { supply: string; decimals: number }

const TOKEN_PROGRAM_NAMES = new Set(["spl-token", "spl-token-2022"])

type AccountValue = Pick<ParsedAccountResponse, "value">

function parsedSplData(res: AccountValue): ParsedAccountData | null {
    const data = res?.value?.data
    if (!data || typeof data !== "object" || Array.isArray(data) || Buffer.isBuffer(data) || data instanceof Uint8Array) return null
    const parsed = data as ParsedAccountData
    return TOKEN_PROGRAM_NAMES.has(parsed.program) ? parsed : null
}

function parseTokenAccount(res: AccountValue): TokenAccountState | null {
    const data = parsedSplData(res)
    if (!data || data.parsed?.type !== "account") return null
    const info = data.parsed.info as { mint?: unknown; owner?: unknown; tokenAmount?: { amount?: unknown } } | undefined
    if (typeof info?.mint !== "string" || typeof info?.owner !== "string" || typeof info?.tokenAmount?.amount !== "string") return null
    return { mint: info.mint, owner: info.owner, amount: info.tokenAmount.amount }
}

function parseMintAccount(res: ParsedAccountResponse): MintAccountState | null {
    const data = parsedSplData(res)
    if (!data || data.parsed?.type !== "mint") return null
    const info = data.parsed.info as { supply?: unknown; decimals?: unknown } | undefined
    if (typeof info?.supply !== "string" || typeof info?.decimals !== "number") return null
    return { supply: info.supply, decimals: info.decimals }
}

type AgreedState<T> = { state: T; slot: number } | { reason: string }

/**
 * Current account state (token account, mint) under the rule of
 * `agreeOnView`: one view returned by at least two host names agrees;
 * failures and "not found" next to a found answer abstain, so one host
 * that lags or fails cannot hold a challenge back.
 */
async function fetchAgreedState<T>(
    address: string,
    what: string,
    parse: (res: ParsedAccountResponse) => T | null,
    view: (item: T) => unknown[],
    lane?: SolanaReadLane,
    minSlot = 0,
): Promise<AgreedState<T>> {
    let pubkey: PublicKey
    try {
        pubkey = new PublicKey(address)
    } catch (e) {
        throw new SolanaUnreachableError(`${what}: ${e instanceof Error ? e.message : String(e)}`)
    }
    const asked = await sharedSolanaRead(`${what}:${address}`, async () => {
        const poll = await askEverySolana(
            what,
            connection => connection.getParsedAccountInfo(pubkey, "finalized"),
            lane,
            SOLANA_ACCOUNT_MAX_BYTES,
        )
        if (poll.answers.length === 0) throw new SolanaUnreachableError(`${what}: ${poll.failures.join("; ")}`)
        // Only the parsed fields are kept, never the raw account data
        return { ...poll, answers: poll.answers.map(a => ({ state: parse(a), slot: a.context.slot })) }
    }, lane, poll => poll.failures.length === 0)
    const groups = new Map<string, { state: T; slot: number; hosts: Set<string> }>()
    let positive = 0
    const absentOn = new Set<string>()
    let stale = 0
    asked.answers.forEach(({ state, slot }, i) => {
        // An answer from before minSlot abstains, present or absent alike
        if (slot < minSlot) {
            stale++
            return
        }
        if (state === null) {
            const host = asked.hostKeys[i]
            if (host !== null) absentOn.add(host)
            return
        }
        let key: string
        try { key = JSON.stringify(view(state)) } catch { return }
        positive++
        const group = groups.get(key) ?? { state, slot, hosts: new Set<string>() }
        groups.set(key, group)
        group.slot = Math.max(group.slot, slot)
        const host = asked.hostKeys[i]
        if (host !== null) group.hosts.add(host)
    })
    const agreed = [...groups.values()].filter(g => g.hosts.size >= 2)
    if (agreed.length === 1) return { state: agreed[0].state, slot: agreed[0].slot }
    if (agreed.length > 1) throw new SolanaUnreachableError(`${what}: the endpoints that answered disagree (${agreed.length} views each on at least two hosts)`)
    const lagging = stale > 0 ? ` (${stale} answered from before slot ${minSlot})` : ""
    const Unagreed = stale > 0 ? SolanaLaggingError : SolanaUnreachableError
    if (positive === 0) {
        // Absence decides a verdict too, so it needs two host names as well
        if (absentOn.size >= 2) return { reason: `${what}: not found at the ${asked.answers.length} endpoints that answered` }
        throw new Unagreed(`${what}: not found on ${absentOn.size} host name(s) of ${asked.endpoints} endpoints; two must agree${lagging}`)
    }
    if (groups.size > 1) throw new Unagreed(`${what}: the endpoints that answered disagree (${positive} of ${asked.answers.length} return it, no view on two hosts)${lagging}`)
    throw new Unagreed(`${what}: returned from ${[...groups.values()][0].hosts.size} host name(s) of ${asked.endpoints} endpoints; two must agree${lagging}`)
}

const readHolderAccount = (address: string, lane?: SolanaReadLane, minSlot = 0) =>
    fetchAgreedState(address, "getParsedAccountInfo(token)", parseTokenAccount, a => [a.mint, a.owner, a.amount], lane, minSlot)
const readMintState = (mint: string, lane?: SolanaReadLane) =>
    fetchAgreedState(mint, "getParsedAccountInfo(mint)", parseMintAccount, m => [m.supply, m.decimals], lane)

/** The token account counts only answers from `minSlot` on. */
async function readHolderAndMint(tokenAccount: string, mint: string, key: string, options: SolanaReadOptions, minSlot: number): Promise<Unreachable | { account: TokenAccountState; mintState: MintAccountState; slot: number }> {
    const [accountRead, mintRead] = await Promise.allSettled([
        readHolderAccount(tokenAccount, options.lane, minSlot),
        readMintState(mint, options.lane),
    ])
    if (accountRead.status === "rejected" || mintRead.status === "rejected" || "reason" in accountRead.value || "reason" in mintRead.value) {
        const why = [accountRead, mintRead].flatMap(r =>
            r.status === "rejected" ? [unreachable(r.reason)] : "reason" in r.value ? [{ reason: r.value.reason }] : [],
        )
        // A local busy refusal is not a Solana outage: it must not be kept as one
        const busy = why.some(w => "busy" in w && w.busy)
        const lagging = why.some(w => "lagging" in w && w.lagging)
        return markUnreachable(
            key,
            { status: "unreachable", reason: why.map(w => w.reason).join("; "), ...(busy ? { busy: true } : {}), ...(lagging ? { lagging: true } : {}) },
            options,
        )
    }
    answered(key)
    return {
        account: accountRead.value.state,
        mintState: mintRead.value.state,
        slot: Math.max(accountRead.value.slot, mintRead.value.slot),
    }
}

/** Verify `mint` is a single-supply zero-decimal NFT on current Solana state. */
export async function verifyHolderMint(mint: string, options: SolanaReadOptions = {}): Promise<SolanaCheck> {
    const key = `mint:${mint}`
    const recent = recentlyUnreachable(key, options)
    if (recent !== null) return recent
    try {
        const res = await readMintState(mint, options.lane)
        if ("reason" in res) return markUnreachable(key, { status: "unreachable", reason: res.reason }, options)
        answered(key)
        return res.state.supply === "1" && res.state.decimals === 0
            ? { status: "valid", slot: res.slot }
            : invalid("NFT mint is not a single-supply zero-decimal token")
    } catch (e) {
        return markUnreachable(key, unreachable(e), options)
    }
}

/**
 * Verify `tokenAccount` currently holds `mint` (amount 1, supply 1, decimals 0)
 * for `expectedOwner`, counting only answers from `minSlot` on.
 */
export async function verifyHolderAccount(tokenAccount: string, mint: string, expectedOwner: string, options: SolanaReadOptions = {}, mintCheck?: SolanaCheck, minSlot = 0): Promise<SolanaCheck> {
    const checkedMint = mintCheck ?? (await verifyHolderMint(mint, options))
    if (checkedMint.status === "unreachable") return checkedMint
    if (checkedMint.status === "invalid") return invalid("proof token account does not hold the NFT for nft.owner")
    const key = `rebind:${tokenAccount}:${mint}:${expectedOwner}`
    const recent = recentlyUnreachable(key, options)
    if (recent !== null) return recent
    try {
        const res = await readHolderAccount(tokenAccount, options.lane, minSlot)
        answered(key)
        if ("reason" in res || res.state.mint !== mint || res.state.owner !== expectedOwner || res.state.amount !== "1") {
            return invalid("proof token account does not hold the NFT for nft.owner")
        }
        return { status: "valid", slot: Math.max(res.slot, checkedMint.slot) }
    } catch (e) {
        return markUnreachable(key, unreachable(e), options)
    }
}

/**
 * Verify challenge evidence: under `seatHolderChallenge`, a 32-byte
 * `evidenceTx` checks either a burned mint (`evidenceTx === recorded.mint`,
 * supply 0) or a current-holder token account (mint matches, amount 1, owner
 * differs from `recorded.owner`, supply 1, decimals 0) via current state
 * from the slot of the seat's proof on: the slot kept with the seat
 * (`recorded.proofSlot`), or read from history, as for a rebind, for a seat
 * kept without one. A 64-byte signature (or any evidence while dormant) verifies a finalized
 * transfer after the recorded proof.
 */
export async function verifyChallengeEvidence(
    evidenceTx: string,
    recorded: ValidatorNftProof & { proofSlot?: number | null },
    options: SolanaReadOptions = {},
): Promise<SolanaCheck> {
    if (!BASE58.test(evidenceTx)) return invalid("evidenceTx is not base58")
    if (options.seatHolderChallenge && bs58.decode(evidenceTx).length === 32) {
        const key = `holder:${evidenceTx}:${recorded.proofTx}`
        const recent = recentlyUnreachable(key, options)
        if (recent !== null) return recent
        if (evidenceTx === recorded.mint) {
            try {
                const res = await readMintState(recorded.mint, options.lane)
                if ("reason" in res) return markUnreachable(key, { status: "unreachable", reason: res.reason }, options)
                answered(key)
                return res.state.supply === "0" ? { status: "valid", slot: res.slot } : invalid("NFT mint supply is not 0")
            } catch (e) {
                return markUnreachable(key, unreachable(e), options)
            }
        }
        // Hosts that lag behind the seat's proof may still show the holder
        // the proof moved the NFT away from, so only token account answers
        // from the proof's slot on count; older ones abstain.
        const proofSlot = await seatProofSlot(recorded.proofTx, recorded.proofSlot, options)
        if (proofSlot.status !== "valid") return proofSlot
        const loaded = await readHolderAndMint(evidenceTx, recorded.mint, key, options, proofSlot.slot)
        if ("status" in loaded) return loaded
        const { account, mintState, slot } = loaded
        if (account.mint !== recorded.mint) return invalid("token account holds another mint")
        if (account.amount !== "1") return invalid("token account does not hold the NFT")
        if (account.owner === recorded.owner) return invalid("token account belongs to the recorded owner")
        if (mintState.supply !== "1" || mintState.decimals !== 0) return invalid("NFT mint is not a single-supply zero-decimal token")
        return { status: "valid", slot }
    }
    const key = `evidence:${evidenceTx}:${recorded.proofTx}`
    const recent = recentlyUnreachable(key, options)
    if (recent !== null) return recent
    const [proofRead, evidenceRead] = await Promise.allSettled([
        fetchAgreedBy(recorded.proofTx, "getParsedTransaction(proof)", hasBalances, `challengeView:${recorded.mint}:${recorded.owner}`, tx => challengeView(tx, recorded), recorded, false, options.lane),
        fetchAgreedBy(evidenceTx, "getParsedTransaction(evidence)", hasBalances, `challengeView:${recorded.mint}:${recorded.owner}`, tx => challengeView(tx, recorded), recorded, false, options.lane),
    ])
    if (proofRead.status === "rejected" || evidenceRead.status === "rejected") {
        const failed = [evidenceRead, proofRead].flatMap(r => r.status === "rejected" ? [unreachable(r.reason)] : [])
        return markUnreachable(key, { status: "unreachable", reason: failed.map(f => f.reason).join("; "), ...(failed.some(f => f.busy) ? { busy: true } : {}) })
    }
    const proof = proofRead.value
    const evidence = evidenceRead.value
    answered(key)
    if (evidence.meta.err !== null) return invalid("evidence transaction failed on Solana")
    if (evidence.slot <= proof.slot) return invalid("evidence is not later than the proof")
    const before = balanceOf(evidence.meta.preTokenBalances, recorded.mint, recorded.owner)
    const after = balanceOf(evidence.meta.postTokenBalances, recorded.mint, recorded.owner)
    if (before !== "1" || after !== "0") {
        return invalid("evidence does not move the NFT out of the recorded owner")
    }
    return { status: "valid", slot: evidence.slot }
}

/**
 * Evidence for a challenge this node files against a seat whose owner no
 * longer holds its NFT (seatWatch): the mint when two hosts agree it is
 * burned, else the token account that holds the NFT now, as most hosts
 * name it. Null when no host names a holder; throws when Solana cannot be
 * read. Whether the evidence counts is decided by verifyChallengeEvidence,
 * when the challenge is judged.
 */
export async function findChallengeEvidence(mint: string, lane: SolanaReadLane = "pool"): Promise<string | null> {
    const minted = await readMintState(mint, lane)
    if (!("reason" in minted) && minted.state.supply === "0") return mint
    const asked = await askEverySolana("getTokenLargestAccounts", connection =>
        connection.getTokenLargestAccounts(new PublicKey(mint), "finalized"),
    lane, SOLANA_ACCOUNT_MAX_BYTES)
    return mostNamedHolder(asked.answers, asked.hostKeys)
}

type LargestAccounts = Awaited<ReturnType<Connection["getTokenLargestAccounts"]>>

/** The token account holding exactly one token that the most host names report. */
export function mostNamedHolder(answers: LargestAccounts[], hostKeys: (string | null)[]): string | null {
    const named = new Map<string, Set<string>>()
    answers.forEach((answer, i) => {
        const host = hostKeys[i] ?? `#${i}`
        for (const entry of answer?.value ?? []) {
            if (entry?.amount !== "1") continue
            const address = entry.address.toBase58()
            const hosts = named.get(address) ?? new Set<string>()
            hosts.add(host)
            named.set(address, hosts)
        }
    })
    let best: string | null = null
    let most = 0
    for (const [address, hosts] of named) {
        if (hosts.size > most) [best, most] = [address, hosts.size]
    }
    return best
}

/**
 * The slot of the proof a seat was taken with, for proofSupersedes. The
 * seat's proof counts only when endpoints with two different host names
 * return it at the same slot (fetchAgreedBy, hasSlot); its block time,
 * metadata and token balances are not read.
 */
export async function readRecordedProofSlot(
    recordedProofTx: string,
    options: SolanaReadOptions = {},
): Promise<SolanaCheck> {
    if (!BASE58.test(recordedProofTx)) return invalid("recorded proof is not base58")
    const key = `supersedes:${recordedProofTx}`
    const recent = recentlyUnreachable(key, options)
    if (recent !== null) return recent
    let recorded: ParsedTransactionWithMeta
    try {
        recorded = await fetchAgreedBy(recordedProofTx, "getParsedTransaction(recorded proof)", hasSlot, "slotView", tx => [tx.slot], null, false, options.lane)
    } catch (e) {
        return markUnreachable(key, unreachable(e), options)
    }
    answered(key)
    rememberProofSlot(recordedProofTx, recorded.slot)
    return { status: "valid", slot: recorded.slot }
}

/**
 * The slot of a seat's proof: the one kept with the seat when it has one,
 * so history is read only for a seat kept without it.
 */
export function seatProofSlot(
    proofTx: string,
    kept: number | null | undefined,
    options: SolanaReadOptions = {},
): Promise<SolanaCheck> | SolanaCheck {
    if (typeof kept === "number" && Number.isSafeInteger(kept) && kept >= 0) return { status: "valid", slot: kept }
    return readRecordedProofSlot(proofTx, options)
}

/**
 * Check that a proof at `newSlot` is later on Solana than the proof a seat
 * was taken with (`recorded`, from readRecordedProofSlot), so a fresh
 * binding evicts the seat and a stale one cannot.
 */
export function proofSupersedes(newSlot: number, recorded: SolanaCheck): SolanaCheck {
    if (recorded.status !== "valid") return recorded
    if (newSlot <= recorded.slot) {
        return invalid(`proof at slot ${newSlot} is not later than the seat's proof at slot ${recorded.slot}`)
    }
    return { status: "valid", slot: newSlot }
}

export { SolanaUnreachableError }
