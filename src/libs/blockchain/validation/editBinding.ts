/* LICENSE

© 2023 by KyneSys Labs, licensed under CC BY-NC-ND 4.0

Full license text: https://creativecommons.org/licenses/by-nc-nd/4.0/legalcode
Human readable license: https://creativecommons.org/licenses/by-nc-nd/4.0/

KyneSys Labs: https://www.kynesys.xyz/

*/

/**
 * Binding of a transaction's shipped `gcr_edits` to the signed body, for every
 * transaction type.
 *
 * The signature proves who authored a transaction, not that the state changes
 * it carries are the ones its body implies. `handleGCR` applies the shipped
 * edits of any type as written, and nothing else in the pipeline re-derives
 * them: each committee member builds its candidate block from its own merged
 * pool and the committee only compares hashes. The edit set therefore has to
 * be bound where a transaction enters a pool and where a block applies it.
 *
 * Two entry points:
 *  - `verifyAdmissionEdits`: gossip ingest and the consensus mempool merge.
 *  - `verifyEditsAtApply`: the apply step.
 * Both are behind the `editBinding` fork. Inactive, admission keeps the
 * checks it had before the fork, so nodes on either side of a rollout admit
 * the same transactions and older clients keep working until the height.
 * Active, both run the same rule. The fork and the denomination shape are
 * judged from one source, the chain tip, so one call cannot straddle them.
 *
 * The comparison is exact and ordered, and it never reinterprets what a peer
 * shipped. Apply runs the shipped edits as they are, so a shipped amount is
 * compared in the shape it will be applied in: only the regenerated side is
 * brought to the wire shape, the one the SDK serialiser emits. Normalising
 * both sides would accept a DEM number where an OS string is expected, and the
 * balance routines would then apply it as that many OS.
 */

import type { GCREdit, Transaction } from "@kynesyslabs/demosdk/types"
import { denomination } from "@kynesyslabs/demosdk"
import { GCRGeneration } from "@kynesyslabs/demosdk/websdk"

import Chain from "src/libs/blockchain/chain"
import log from "src/utilities/logger"
import { isForkActive } from "@/forks/forkGates"
import { l2psBatchSeatsActive } from "@/forks/l2psBatchSeatsGate"
import { readState, StateReadError } from "@/libs/blockchain/gcr/stateReadError"
import { ensureNetworkParametersCurrent } from "@/libs/blockchain/routines/loadNetworkParameters"
import { governanceGateRefusal } from "@/forks/governanceGate"
import { tokenStakingOpen, tokenStakingRefusal } from "@/forks/tokenStakingGate"
import { l2psGateRefusal, l2psOffAt } from "@/forks/l2psGate"
import { tlsnDisabledAt, tlsnDisabledRefusal } from "@/forks/tlsnDisabledGate"
import {
    isGaslessTxType,
    nftGatingActive,
    nftGatingAtTip,
    nftGatingRefusal,
} from "@/forks/nftValidatorGatingGate"
import { awardBucketRefusal } from "@/libs/blockchain/gcr/awardBuckets"
import { getSharedState } from "@/utilities/sharedState"
import { web2ResultRefusal } from "@/features/web2/dahr/responseMatch"
import { carriesWorkEdits, WORK_DORMANT_REFUSAL } from "@/libs/atomic-work/atomicApply"
import { tlsnArgsRefusal, tlsnVerifiedAtTip } from "@/libs/blockchain/gcr/tlsnTransitions"
import type { ProofChecks } from "@/libs/l2ps/settlement/admission"
import { generateGcrEdits } from "./generateGcrEdits"
import { valueRulesRefusal, type ValueRules } from "./nativeValueRules"
import {
    blockTxTypeRefusal,
    genesisTxRefusal,
    isNodeMessage,
    nodeMessageRefusal,
    settlementBoundNativeRefusal,
    validatorKeysAt,
} from "./txTypes"
import { txShapeRefusal } from "./txShapeRules"
import {
    canonical,
    verifyGcrEditsMatch,
    verifyNoUnexplainedValueEdits,
} from "./verifyGcrEdits"

export interface EditVerdict {
    ok: boolean
    reason?: string
}

const OK: EditVerdict = { ok: true }

function refuse(reason: string): EditVerdict {
    return { ok: false, reason }
}

/**
 * Node-authored transactions that never carry edits. They are not built with
 * the SDK, so regeneration would add the universal gas and nonce edits they
 * deliberately do not have; the rule for them is that they ship none, because
 * anything they shipped would be applied.
 */
const EDIT_FREE_TYPES = new Set<string>(["l2psBatch", "genesis"])

/**
 * The signalling server stores messages as `instantMessaging` transactions
 * signed by the node, with no edits; under `instantMessagingBinding` only a
 * staked validator may sign one. A client-signed one carries the universal
 * edits instead and is compared like any other type.
 */
const EDIT_FREE_OR_BOUND_TYPES = new Set<string>(["instantMessaging"])

/** The txhash is stamped on an edit when it is applied, so it is not part of what was signed. */
function blankTxhash(edits: GCREdit[]): GCREdit[] {
    return edits.map(e => ({ ...e, txhash: "" }) as GCREdit)
}

/**
 * Brings edits to the wire shape the SDK emits: OS strings once
 * osDenomination is active, DEM numbers before. Only the edits are passed to
 * the serialiser, so an unrelated malformed field of the transaction cannot
 * fail the comparison of its edits.
 */
function toWireShape(edits: GCREdit[], postFork: boolean): GCREdit[] {
    const serialised = denomination.serializeTransactionContent(
        { gcr_edits: edits } as never,
        postFork,
    )
    const parsed = JSON.parse(serialised) as { gcr_edits?: GCREdit[] }
    return parsed.gcr_edits ?? []
}

/**
 * The gas edit every SDK builder ships for a transaction of `type` sent by
 * `account`, in the chain's wire shape; null for the types that pay none.
 * Derived, not read from the shipped edits: without editBinding a sender
 * could leave it out.
 */
export async function derivedGasEdit(
    type: string,
    account: string,
    postFork: boolean,
    nftGating: boolean = nftGatingAtTip(),
): Promise<GCREdit | null> {
    if (isGaslessTxType(type, nftGating)) return null
    const gas = (await GCRGeneration.createGasEdit(account, "", false)) as GCREdit
    return toWireShape([gas], postFork)[0] ?? null
}

async function osDenominationActive(): Promise<boolean> {
    return isForkActive("osDenomination", await Chain.getLastBlockNumber())
}

/**
 * Whether edits are bound, and the denomination shape expected, from one read
 * of the chain tip (the source the native edit check always used for the
 * shape). A fork activating at height H binds the block applied on tip H,
 * which is block H + 1. `governance`, `typeAllowList`, `messageBinding` and
 * `stakeChecks` are the `networkGovernance`, `txTypeAllowList`,
 * `instantMessagingBinding` and `stakeApplyChecks` states, read from the same
 * tip so admission and apply judge them alike, and so are the value rules
 * (`nativeSendBinding`, `feeBinding`) and
 * `stakingOpen`, whether token staking is open (`tokenStakingGate`,
 * `tokenStaking`), and `l2psOff` and `tlsnOff`, the `l2psGate` and
 * `tlsnDisabled` states, and `nftGating`, the `nftValidatorGating` state;
 * `tip` is that tip.
 */
export interface EditBindingState extends ValueRules {
    active: boolean
    postFork: boolean
    nonceBound: boolean
    governance: boolean
    typeAllowList: boolean
    /** genesisTxBinding: a genesis transaction belongs to block 0 only. */
    genesisBound: boolean
    messageBinding: boolean
    stakeChecks: boolean
    stakingOpen: boolean
    l2psOff: boolean
    tlsnOff: boolean
    nftGating: boolean
    /** l2psSettlement: a batch settles through its record, so it is admitted as one. */
    settling: boolean
    /** l2psSettlementBinding: an L2PS transfer's inner transaction moves value only through settlement. */
    settlementBound: boolean
    /** txShapeBinding: the signed body has the shape its rules read (`txShapeRefusal`). */
    shapeBound: boolean
    /** atomicWork: Work edits apply. */
    workActive?: boolean
    tip: number
}

export async function editBindingState(): Promise<EditBindingState> {
    const tip = await Chain.getLastBlockNumber()
    return {
        active: isForkActive("editBinding", tip),
        postFork: isForkActive("osDenomination", tip),
        nonceBound: isForkActive("nonceIntegrity", tip),
        governance: isForkActive("networkGovernance", tip),
        typeAllowList: isForkActive("txTypeAllowList", tip),
        genesisBound: isForkActive("genesisTxBinding", tip),
        messageBinding: isForkActive("instantMessagingBinding", tip),
        stakeChecks: isForkActive("stakeApplyChecks", tip),
        stakingOpen: tokenStakingOpen(tip),
        l2psOff: l2psOffAt(tip),
        tlsnOff: tlsnDisabledAt(tip),
        nftGating: nftGatingActive(tip),
        settling: isForkActive("l2psSettlement", tip),
        settlementBound: isForkActive("l2psSettlementBinding", tip),
        shapeBound: isForkActive("txShapeBinding", tip),
        sendBound: isForkActive("nativeSendBinding", tip),
        feeBound: isForkActive("feeBinding", tip),
        workActive: isForkActive("atomicWork", tip),
        tip,
    }
}

/**
 * `state` for block `blockNumber` when its height is known (block apply and
 * sync): `l2psSettlementBinding` and `txShapeBinding` judged on the tip that
 * block is applied on, `blockNumber - 1`, not on the live tip. Without one
 * (pool admission, the consensus merge) the live tip stands, the tip the
 * next block is built on.
 */
export function settlementBoundForBlock(
    state: EditBindingState,
    blockNumber: number | undefined,
): EditBindingState {
    if (blockNumber === undefined) return state
    return {
        ...state,
        settlementBound: isForkActive("l2psSettlementBinding", blockNumber - 1),
        shapeBound: isForkActive("txShapeBinding", blockNumber - 1),
    }
}

/**
 * The reads admission makes that do not depend on the transaction: the fork
 * state at the tip, for fee-free messages the validators staked there, and
 * under `feeBinding` a refresh of network parameters a failed read left stale.
 * A batch (the consensus merge) shares one instance, so each is read once per
 * batch rather than once per transaction; the validator set only when a
 * message needs it. A failed read refuses every transaction that needs it,
 * as it would one by one, unless the batch loaded them first (see
 * `loadAdmissionReads`).
 */
export interface AdmissionReads {
    state(): Promise<EditBindingState>
    validators(): Promise<ReadonlySet<string>>
    parameters(): Promise<void>
    pendingBatches(): Promise<{ hash: string; content?: unknown }[]>
    pendingProjection?(settlement: import("@/libs/l2ps/settlement/validation").ParsedSettlement, hash: string,
        readNonces: import("@/libs/l2ps/settlement/batchSeats").TipL2PSNonces): Promise<string | null>
    cheapRefusal?(
        tx: { hash?: unknown; content?: unknown },
        validators: ReadonlySet<string>,
    ): Promise<import("@/libs/l2ps/settlement/admission").SettlementCheapResult>
    producerFeeRefusal(tx: { hash: string; content?: unknown }): Promise<string | null>
    tipL2PSNonces(signers: string[], uid: string): Promise<Map<string, bigint>>
    /** Balances and L2PS subnets at the tip, for settlement coverage and the subnet limit. */
    tipAccounts(accounts: string[]): ReturnType<import("@/libs/l2ps/settlement/batchSeats").TipAccounts>
    acceptedBatch?(tx: { hash: string; content?: unknown }): void
    /** The txs restore a locked candidate (`ReceiveOptions.lockedCandidate`). */
    readonly lockedCandidate: boolean
    /** The txs are a released list's (`ReceiveOptions.listChecks`). */
    readonly listChecks?: ProofChecks
    /**
     * Set for a peer's merge (`Mempool.receive` without `rebuild`): the
     * settlement batches whose proofs it leaves unchecked, which
     * `loadAdmissionReads` adds.
     */
    readonly mergeUnchecked?: Set<string>
    /** The merge request's authenticated sender (`ReceiveOptions.mergePeer`). */
    readonly mergePeer?: string
}

export function admissionReads(
    options: { lockedCandidate?: boolean; listChecks?: ProofChecks; merge?: boolean; mergePeer?: string } = {},
): AdmissionReads {
    let state: Promise<EditBindingState> | undefined
    let validators: Promise<ReadonlySet<string>> | undefined
    let parameters: Promise<void> | undefined
    let pendingBatches: Promise<{ hash: string; content?: unknown }[]> | undefined
    const feeRefusals = new Map<string, Promise<string | null>>()
    const feeBalanceCache = new Map<string, bigint>()
    const cheapRefusals = new Map<
        string,
        {
            validators: ReadonlySet<string>
            result: Promise<import("@/libs/l2ps/settlement/admission").SettlementCheapResult>
        }
    >()
    const nonceCache = new Map<string, Map<string, bigint>>()
    const accountCache = new Map<string, { balance: bigint; l2psNonces: Record<string, unknown> }>()
    const acceptedBatches: { hash: string; content?: unknown }[] = []
    let projection: ReturnType<typeof import("@/libs/l2ps/settlement/admission").createPendingProjection> | undefined
    const reads: AdmissionReads = {
        state: () => (state ??= readState("fork state", editBindingState)),
        validators: () =>
            (validators ??= reads
                .state()
                .then(s => readState("validator set", () => validatorKeysAt(s.tip)))),
        parameters: () =>
            (parameters ??= readState("network parameters", () =>
                ensureNetworkParametersCurrent(),
            )),
        pendingBatches: async () => [...await (pendingBatches ??= readState("settlement pending batches", async () => {
            const { default: Mempool } = await import("@/libs/blockchain/mempool")
            return Mempool.listPendingSettlementBatches()
        })), ...acceptedBatches],
        pendingProjection: async (settlement, hash, readNonces) => {
            if (!projection) {
                const { createPendingProjection } = await import("@/libs/l2ps/settlement/admission")
                projection = createPendingProjection(() => reads.pendingBatches())
            }
            return projection.refusal(settlement, hash, readNonces)
        },
        cheapRefusal: (tx, currentValidators) => {
            const hash = typeof tx.hash === "string" && tx.hash.length > 0 ? tx.hash : null
            const cached = hash ? cheapRefusals.get(hash) : undefined
            if (cached && cached.validators === currentValidators) return cached.result
            const result = (async () => {
                const { settlementCheapRefusal } = await import("@/libs/l2ps/settlement/admission")
                return settlementCheapRefusal(tx, currentValidators)
            })()
            if (hash) cheapRefusals.set(hash, { validators: currentValidators, result })
            return result
        },
        producerFeeRefusal: tx => {
            const result = feeRefusals.get(tx.hash) ?? (async () => {
                const { producerFeeRefusal, tipFeeBalances } = await import("@/libs/l2ps/settlement/batchSeats")
                return producerFeeRefusal(tx, async edits => {
                    const accounts = [...new Set(edits.map(e => e.account))]
                    for (const account of accounts) {
                        const held = accountCache.get(account)
                        if (held && !feeBalanceCache.has(account)) feeBalanceCache.set(account, held.balance)
                    }
                    const missing = edits.filter(e => !feeBalanceCache.has(e.account))
                    if (missing.length) {
                        const fetched = await readState("settlement producer balances", () => tipFeeBalances(missing))
                        for (const account of accounts) {
                            if (!feeBalanceCache.has(account)) feeBalanceCache.set(account, fetched.get(account) ?? 0n)
                        }
                    }
                    // Fresh map: feeBalanceRefusal mutates the map it receives.
                    return new Map(accounts.map(account => [account, feeBalanceCache.get(account) ?? 0n]))
                })
            })()
            feeRefusals.set(tx.hash, result)
            return result
        },
        tipL2PSNonces: async (signers, uid) => {
            const cached = nonceCache.get(uid) ?? new Map<string, bigint>()
            const missing = [...new Set(signers)].filter(signer => !cached.has(signer))
            if (missing.length) {
                const { tipL2PSNonces } = await import("@/libs/l2ps/settlement/batchSeats")
                for (const [signer, nonce] of await readState("settlement signer L2PS nonces", () => tipL2PSNonces(missing, uid)))
                    cached.set(signer, nonce)
                nonceCache.set(uid, cached)
            }
            return new Map(signers.map(signer => [signer, cached.get(signer) ?? 0n]))
        },
        tipAccounts: async accounts => {
            const missing = [...new Set(accounts)].filter(account => !accountCache.has(account))
            if (missing.length) {
                const { tipAccounts } = await import("@/libs/l2ps/settlement/batchSeats")
                for (const [account, held] of await readState("settlement account balances", () => tipAccounts(missing)))
                    accountCache.set(account, held)
            }
            return new Map(accounts.map(account => [account, accountCache.get(account) ?? { balance: 0n, l2psNonces: {} }]))
        },
        acceptedBatch: tx => {
            if ((tx.content as { type?: unknown } | undefined)?.type !== "l2psBatch") return
            acceptedBatches.push(tx)
            projection?.addAccepted(tx)
        },
        lockedCandidate: options.lockedCandidate === true,
        listChecks: options.listChecks,
        mergeUnchecked: options.merge ? new Set() : undefined,
        mergePeer: options.mergePeer,
    }
    return reads
}

/**
 * Makes the reads `txs` will need, so that a failed one throws a
 * StateReadError here instead of refusing transactions in
 * `verifyAdmissionEdits`. The consensus merge calls it: refusing there would
 * leave this node alone without transactions every peer keeps. Under
 * `feeBinding` that includes the network parameters the fees are judged on:
 * after a failed refresh they may predate a fee change every peer applied.
 * For a peer's merge it also picks, from all of `txs`, the settlement batches
 * whose proofs the merge leaves unchecked (see mergeUncheckedBatches).
 */
export async function loadAdmissionReads(
    txs: Transaction[],
    reads: AdmissionReads,
): Promise<void> {
    const { messageBinding, feeBound, settling, tip } = await reads.state()
    const batches = settling && txs.some(isSettlementBatch)
    if (batches && reads.mergeUnchecked) {
        // Lazy: the settlement checks reach gcr.ts, which imports this module.
        const { mergeUncheckedBatches } = await import("@/libs/l2ps/settlement/admission")
        for (const hash of mergeUncheckedBatches(txs)) reads.mergeUnchecked.add(hash)
    }
    const checkedBatches = batches
        ? txs.filter(tx => isSettlementBatch(tx) && (reads.lockedCandidate || !reads.mergeUnchecked?.has(tx.hash)))
        : []
    if ((feeBound || checkedBatches.length > 0) && txs.length > 0) await reads.parameters()
    if ((messageBinding && txs.some(isNodeMessage)) || checkedBatches.length > 0) await reads.validators()
    if (checkedBatches.length > 0 && !reads.lockedCandidate && l2psBatchSeatsActive(tip + 1)) {
        const { settlementBatchFeeRefusal, settlementCheapRefusal } = await import("@/libs/l2ps/settlement/admission")
        const validators = await reads.validators()
        const eligible = [] as { tx: Transaction; parsed: import("@/libs/l2ps/settlement/validation").ParsedSettlement }[]
        for (const tx of checkedBatches) {
            // A batch a check throws on is refused alone, by its own verification later.
            try {
                if (await settlementBatchFeeRefusal(tx, tip)) continue
                const checked = await (reads.cheapRefusal
                    ? reads.cheapRefusal(tx, validators)
                    : settlementCheapRefusal(tx, validators))
                if (!checked.refusal && checked.parsed) eligible.push({ tx, parsed: checked.parsed })
            } catch (error) {
                if (error instanceof StateReadError) throw error
            }
        }
        if (eligible.length && !reads.listChecks) await reads.pendingBatches()
        if (!reads.listChecks) for (const { parsed } of eligible) {
            await reads.tipL2PSNonces([...new Set(parsed.transfers.map(t => t.signer))], parsed.l2psUid)
        }
        if (eligible.length && !reads.listChecks) {
            // Read here, where a failed read aborts the merge, not in a batch's check, which would refuse it alone.
            const { settlementReadAccounts } = await import("@/libs/l2ps/settlement/batchSeats")
            const accounts = new Set<string>()
            for (const { tx, parsed } of eligible) {
                try {
                    for (const account of await settlementReadAccounts(tx as never, parsed)) accounts.add(account)
                } catch (error) {
                    if (error instanceof StateReadError) throw error
                    // A malformed batch is refused by its own verification later.
                }
            }
            await reads.tipAccounts([...accounts].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)))
        }
        for (const { tx } of eligible) {
            try {
                await reads.producerFeeRefusal(tx)
            } catch (error) {
                if (error instanceof StateReadError) throw error
                // A malformed batch is refused by its own verification later.
            }
        }
    }
}

/**
 * Why `tx` is refused because the feature it uses is off on this network
 * (`l2psGate`, `tlsnDisabled`), or an edit `nftValidatorGating` confines to
 * another transaction type, or under `l2psSettlementBinding` it is an L2PS
 * transfer's inner transaction, accepted only through settlement, or under
 * `txShapeBinding` its signed body is not in the shape its rules read, or
 * null. Judged before any edit is looked at, so a refused transaction pays
 * no fee and spends no nonce.
 */
export function featureGateRefusal(
    tx: { content?: unknown },
    state: Pick<EditBindingState, "l2psOff" | "tlsnOff"> & {
        nftGating?: boolean
        settlementBound?: boolean
        shapeBound?: boolean
    },
): string | null {
    return (
        l2psGateRefusal(tx, state.l2psOff) ??
        tlsnDisabledRefusal(tx, state.tlsnOff) ??
        nftGatingRefusal(tx, state.nftGating === true) ??
        (state.settlementBound === true ? settlementBoundNativeRefusal(tx) : null) ??
        (state.shapeBound === true ? txShapeRefusal(tx) : null)
    )
}

/**
 * Why a transaction's stake edits act on another account than the sender's,
 * or claim to be a rollback, or null. Under `stakeApplyChecks` a stake moves
 * the balance of the account it names, so that account must be the one that
 * signed, and a rolled back stake pays its bond back with no lock or floor
 * check, which only the node's own rollback may do. Both hold whether or not
 * `editBinding` binds the rest of the edits. Under `nftValidatorGating` the
 * evict edit of a challenge names the evicted validator, vouched for by the
 * Solana evidence rather than the sender; `nftGatingRefusal` keeps it to
 * challenges.
 */
export function stakeSenderRefusal(tx: Transaction, nftGating = false): string | null {
    const sender = senderOf(tx)
    const account = sender !== "" && !sender.startsWith("0x") ? `0x${sender}` : sender
    for (const edit of (tx.content?.gcr_edits ?? []) as unknown as Array<
        Record<string, unknown>
    >) {
        if (String(edit.type) !== "validatorStake") continue
        const evict = nftGating && edit.operation === "evict"
        if (!evict && (account === "" || edit.account !== account)) {
            return "validatorStake edit acts on another account than the sender"
        }
        if (edit.isRollback) {
            return "validatorStake edit is shipped as a rollback"
        }
    }
    return null
}

/**
 * Whether the `nonceIntegrity` rules hold for the block applied on the
 * current tip, read from the same source as `editBinding`.
 */
export async function nonceIntegrityActive(): Promise<boolean> {
    return isForkActive("nonceIntegrity", await Chain.getLastBlockNumber())
}

/**
 * Why this node cannot create an award transaction that the network would
 * accept, or null. A peer drops an award not signed by the genesis award
 * signer, so a node signing with another key must say so instead of
 * reporting an award that never lands.
 */
export async function awardSignerProblem(): Promise<string | null> {
    const signer = getSharedState.genesisSudoPubkey
    if (!signer) return "genesis names no award signer, so no award is accepted"
    if (getSharedState.publicKeyHex?.toLowerCase() !== signer) {
        return "this node does not sign with the genesis award signer key"
    }
    return null
}

function senderOf(tx: Transaction): string {
    const content = tx.content as unknown as Record<string, unknown>
    const ed = content.from_ed25519_address
    if (typeof ed === "string" && ed.length > 0) return ed
    return typeof content.from === "string" ? content.from : ""
}

export function isAwardPointsTx(tx: Transaction): boolean {
    const data = tx.content?.data as unknown
    return (
        (tx.content?.type as string) === "identity" &&
        Array.isArray(data) &&
        data[0] === "awardPoints"
    )
}

const AWARD_EDIT_KEYS = new Set([
    "type",
    "context",
    "isRollback",
    "operation",
    "account",
    "amount",
    "date",
    "txhash",
])

/**
 * The incentive award is the one transaction whose edits credit accounts that
 * are not the signer's, and its edits cannot be regenerated by the SDK: the
 * addresses were resolved from the node's own records when the award was
 * created and travel in the signed data. So the rule is explicit: it is
 * signed by the award signer committed in genesis, and its edits are exactly
 * one points credit per resolved account in its own data. The data may name
 * a bucket as its third element, and then every edit names the same one.
 *
 * The signer is read from block 0, never from node configuration, because apply
 * depends on it and every node must decide alike. A genesis that names none
 * accepts no award. The node that creates an award must sign with that key.
 */
function verifyAwardPoints(tx: Transaction): EditVerdict {
    const sudo = getSharedState.genesisSudoPubkey
    if (!sudo) return refuse("awardPoints: genesis names no award signer")

    const content = tx.content as unknown as Record<string, unknown>
    const signers = [content.from, content.from_ed25519_address]
    if (!signers.every(s => typeof s === "string" && s.toLowerCase() === sudo)) {
        return refuse("awardPoints: not signed by the genesis award signer")
    }

    const data = tx.content.data as unknown as unknown[]
    const accounts = data[1]
    if (!Array.isArray(accounts)) {
        return refuse("awardPoints: data carries no account list")
    }
    if (data.length > 3) return refuse("awardPoints: data carries unexpected elements")
    const bucket: unknown = data.length === 3 ? data[2] : undefined
    const bucketProblem = awardBucketRefusal(bucket)
    if (bucketProblem) return refuse(`awardPoints: ${bucketProblem}`)
    const expected = accounts.filter(
        a => typeof a?.address === "string" && a.address.length > 0,
    ) as Array<{ address: string; points: unknown }>

    const shipped = (tx.content.gcr_edits ?? []) as unknown as Array<
        Record<string, unknown>
    >
    if (shipped.length !== expected.length) {
        return refuse(
            `awardPoints: ${shipped.length} edits for ${expected.length} resolved accounts`,
        )
    }

    let date: string | undefined
    for (let i = 0; i < expected.length; i++) {
        const edit = shipped[i]
        const points = Number(expected[i].points)
        if (!Number.isFinite(points) || points <= 0) {
            return refuse(`awardPoints: invalid points for ${expected[i].address}`)
        }
        if (Object.keys(edit).some(k => !AWARD_EDIT_KEYS.has(k) && k !== "bucket")) {
            return refuse(`awardPoints: edit ${i} carries unexpected fields`)
        }
        if (
            edit.type !== "identity" ||
            edit.context !== "points" ||
            edit.operation !== "add" ||
            edit.isRollback !== false ||
            edit.account !== expected[i].address ||
            edit.amount !== points
        ) {
            return refuse(`awardPoints: edit ${i} is not the credit its data implies`)
        }
        if ("bucket" in edit !== (bucket !== undefined) || edit.bucket !== bucket) {
            return refuse(`awardPoints: edit ${i} does not name the bucket its data names`)
        }
        // One award has one date; rollback finds its entries by it.
        const d = edit.date
        if (
            typeof d !== "string" ||
            Number.isNaN(Date.parse(d)) ||
            new Date(d).toISOString() !== d ||
            (date !== undefined && d !== date)
        ) {
            return refuse(`awardPoints: edit ${i} has an invalid or inconsistent date`)
        }
        date = d
    }
    return OK
}

/**
 * Compares the shipped edits with the ones the signed body implies, with the
 * explicit exceptions applied. `postFork` is the osDenomination state of the
 * chain tip; callers that check many transactions resolve it once.
 */
export async function verifyEditsAgainstBody(
    tx: Transaction,
    options: { postFork?: boolean } = {},
): Promise<EditVerdict> {
    if (isAwardPointsTx(tx)) return verifyAwardPoints(tx)

    const type = tx.content?.type as string
    const shippedRaw = (tx.content?.gcr_edits ?? []) as GCREdit[]
    if (EDIT_FREE_TYPES.has(type)) {
        return shippedRaw.length === 0
            ? OK
            : refuse(`${type} transactions carry no gcr_edits`)
    }
    if (EDIT_FREE_OR_BOUND_TYPES.has(type) && shippedRaw.length === 0) return OK

    let regenerated: GCREdit[]
    try {
        regenerated = await generateGcrEdits(tx)
    } catch (e) {
        return refuse(
            `gcr_edits cannot be regenerated: ${e instanceof Error ? e.message : String(e)}`,
        )
    }

    const postFork = options.postFork ?? (await osDenominationActive())
    // Copied, so nothing downstream observes a change made by this read-only check.
    const shipped = JSON.parse(JSON.stringify(shippedRaw)) as GCREdit[]
    const expected = toWireShape(blankTxhash(regenerated), postFork)

    if (canonical(blankTxhash(shipped)) !== canonical(expected)) {
        log.error(
            `[editBinding] tx ${tx.hash} (${type}) ships ${shipped.length} edits that differ from the ${expected.length} regenerated`,
        )
        return refuse("gcr_edits do not match regenerated set")
    }
    return OK
}

/**
 * Edits that act on one account must act on the sender's. The regenerated set
 * already says so for every SDK-built edit; this is the same rule stated
 * where the edit is applied, so an edit kind a future generator emits for
 * another account is refused until it is made an explicit exception.
 *
 * Exceptions: a Telegram identity link is signed by the bot and acts on the
 * user's account, which the user's own signature inside the proof vouches for.
 */
export function verifySenderBinding(
    tx: Transaction,
    nftGating: boolean = nftGatingAtTip(),
): EditVerdict {
    const sender = senderOf(tx)
    // Generation prefixes every account it names, but copies the sender into a
    // storage edit's context as it was signed.
    const account = sender !== "" && !sender.startsWith("0x") ? `0x${sender}` : sender
    const edits = (tx.content?.gcr_edits ?? []) as unknown as Array<
        Record<string, unknown>
    >

    for (const edit of edits) {
        const type = String(edit.type)
        switch (type) {
            case "validatorStake":
                // A challenge evicts another validator's seat; the evidence
                // it carries is what vouches for it, not the sender.
                if (nftGating && edit.operation === "evict") break
                if (account === "" || edit.account !== account) {
                    return refuse(`${type} edit acts on another account than the sender`)
                }
                break
            case "nonce":
            case "networkUpgrade":
            case "networkUpgradeVote":
            case "tlsnotary":
                if (account === "" || edit.account !== account) {
                    return refuse(`${type} edit acts on another account than the sender`)
                }
                break
            case "identity": {
                const data = edit.data as { context?: unknown } | null | undefined
                const telegramLink =
                    edit.context === "web2" &&
                    edit.operation === "add" &&
                    data?.context === "telegram"
                if (!telegramLink && (account === "" || edit.account !== account)) {
                    return refuse("identity edit acts on another account than the sender")
                }
                break
            }
            case "storageProgram": {
                const context = edit.context as { sender?: unknown } | undefined
                if (sender === "" || context?.sender !== sender) {
                    return refuse("storageProgram edit names another sender than the signer")
                }
                break
            }
        }
    }
    return OK
}

/**
 * The check a block applies before it applies a transaction (behind the
 * `editBinding` fork): the edits are the regenerated ones and each acts on
 * the sender's own account. The award transaction has its own rule.
 */
export async function verifyEditsAtApply(
    tx: Transaction,
    options: { postFork?: boolean; nftGating?: boolean } = {},
): Promise<EditVerdict> {
    const bound = await verifyEditsAgainstBody(tx, options)
    if (!bound.ok || isAwardPointsTx(tx)) return bound
    return verifySenderBinding(tx, options.nftGating ?? nftGatingAtTip())
}

/** The fields an SDK nonce edit carries; anything else was not generated. */
const NONCE_EDIT_KEYS = new Set(["type", "operation", "account", "amount", "txhash", "isRollback"])

/**
 * Whether a transaction has to spend a nonce. Every SDK-built transaction
 * does; the node-authored ones that carry no edits (relay batches, genesis,
 * the node's own messages) and the incentive award do not.
 */
export function expectsNonceEdit(tx: Transaction): boolean {
    const type = tx.content?.type as string
    if (EDIT_FREE_TYPES.has(type) || isAwardPointsTx(tx)) return false
    if (EDIT_FREE_OR_BOUND_TYPES.has(type) && (tx.content?.gcr_edits ?? []).length === 0) {
        return false
    }
    return true
}

/**
 * The nonce edit a transaction ships (`nonceIntegrity` fork): exactly one, +1
 * on the sender's own account, not a rollback, or none for a transaction that
 * spends no nonce. Apply adds whatever amount an edit names to whatever
 * account it names, and a shipped rollback flag turns the add into a
 * decrement, so the shape is bound for every type, whether or not
 * `editBinding` binds the rest of the set.
 */
export function verifyNonceEditBinding(tx: Transaction): EditVerdict {
    const edits = (tx.content?.gcr_edits ?? []) as unknown as Array<Record<string, unknown>>
    const nonceEdits = edits.filter(e => e?.type === "nonce")
    if (!expectsNonceEdit(tx)) {
        return nonceEdits.length === 0
            ? OK
            : refuse(`${String(tx.content?.type)} transactions carry no nonce edit`)
    }
    if (nonceEdits.length !== 1) {
        return refuse(`expected exactly one nonce edit, got ${nonceEdits.length}`)
    }
    const edit = nonceEdits[0]
    const sender = senderOf(tx)
    const account = sender !== "" && !sender.startsWith("0x") ? `0x${sender}` : sender
    if (Object.keys(edit).some(k => !NONCE_EDIT_KEYS.has(k))) {
        return refuse("nonce edit carries unexpected fields")
    }
    if (
        account === "" ||
        edit.account !== account ||
        edit.operation !== "add" ||
        edit.amount !== 1 ||
        edit.isRollback !== false
    ) {
        return refuse("nonce edit is not +1 on the sender's account")
    }
    const nonce = tx.content?.nonce as unknown
    if (typeof nonce !== "number" || !Number.isSafeInteger(nonce) || nonce < 1) {
        return refuse("transaction nonce is not a positive integer")
    }
    return OK
}

/**
 * The check at gossip ingest and consensus merge.
 *
 * Active: the rule apply uses, for every type including native and Work, so a
 * tx admitted here is one apply accepts, and the other way round. Fee edits are
 * derived at apply, so neither side of the comparison carries them, and a
 * Work's edits are the ones the node derives from its payload, which refuses
 * an invalid one.
 *
 * Inactive: exactly what admission checked before the fork. Native, identity
 * (except the award) and Work keep the whole-set match (identity edits are
 * generated from the payload alone, so the proof checked at admission is the
 * one applied), every other type the value-edit projection.
 *
 * Under `nonceIntegrity`, on either side of `editBinding`, the nonce edit is
 * bound as well: the value-edit projection does not look at it. The
 * `networkGovernance`, `tokenStakingGate`, `txTypeAllowList`, `genesisTxBinding`, `l2psGate`,
 * `tlsnDisabled` and `instantMessagingBinding` rules and the value rules (`nativeSendBinding`,
 * `feeBinding`, canonical addresses) also hold on either side of
 * `editBinding`.
 *
 * Fails closed: a transaction that cannot be checked is refused. A batch
 * passes one `reads` to every call (see `admissionReads`).
 */
export async function verifyAdmissionEdits(
    tx: Transaction,
    reads: AdmissionReads = admissionReads(),
): Promise<EditVerdict> {
    try {
        const state = await reads.state()
        const { active, postFork, nonceBound, governance, typeAllowList, messageBinding } =
            state
        const typeRefusal = typeAllowList ? blockTxTypeRefusal(tx, state.nftGating) : null
        if (typeRefusal) return refuse(typeRefusal)
        const genesisRefusal = state.genesisBound ? genesisTxRefusal(tx) : null
        if (genesisRefusal) return refuse(genesisRefusal)
        const featureRefusal = featureGateRefusal(tx, state)
        if (featureRefusal) return refuse(featureRefusal)
        // Apply refuses a Work while the fork is dormant, and the refused
        // transaction is still stored in the block, its fee unpaid: the pool
        // takes none in, by whichever path it comes. Likewise a TLSNotary
        // request or store apply refuses for its arguments alone; its proof is
        // judged where broadcasts are and at apply, under the block's
        // presentation budget. Both are pool rules, not block rules: a locked
        // candidate's rebuild keeps such a transaction, since a node that did
        // not have the rule may have put it in the block, and apply judges it.
        if (!reads.lockedCandidate) {
            if (state.workActive !== true && carriesWorkEdits(tx)) {
                return refuse(WORK_DORMANT_REFUSAL)
            }
            const tlsnRefusal = tlsnVerifiedAtTip() ? tlsnArgsRefusal(tx) : null
            if (tlsnRefusal) return refuse(tlsnRefusal)
        }
        if (messageBinding && isNodeMessage(tx)) {
            const messageRefusal = nodeMessageRefusal(tx, await reads.validators())
            if (messageRefusal) return refuse(messageRefusal)
        }
        const governanceRefusal = governanceGateRefusal(tx, governance)
        if (governanceRefusal) return refuse(governanceRefusal)
        const stakingRefusal = tokenStakingRefusal(tx, state.stakingOpen)
        if (stakingRefusal) return refuse(stakingRefusal)
        const web2Refusal = web2ResultRefusal(tx)
        if (web2Refusal) return refuse(web2Refusal)
        // A fee judged on parameters a failed read left behind a governance
        // change would refuse what every peer accepts. A batch loaded them
        // first; a single intake refuses until they can be read.
        if (state.feeBound) await reads.parameters()
        const valueRefusal = await valueRulesRefusal(tx, state)
        if (valueRefusal) return refuse(valueRefusal)
        if (state.settling && isSettlementBatch(tx)) {
            const batchRefusal = await settlementBatchRefusal(tx, reads)
            if (batchRefusal) return refuse(batchRefusal)
        }
        const verdict = active
            ? await verifyEditsAtApply(tx, { postFork, nftGating: state.nftGating })
            : await verifyAdmissionEditsBeforeBinding(tx)
        if (!verdict.ok || !nonceBound) return verdict
        return verifyNonceEditBinding(tx)
    } catch (e) {
        return refuse(
            `gcr_edits verification error: ${e instanceof Error ? e.message : String(e)}`,
        )
    }
}

function isSettlementBatch(tx: { content?: unknown }): boolean {
    return (tx.content as { type?: unknown } | undefined)?.type === "l2psBatch"
}

/**
 * Why a settlement batch may not be pooled, or null: the same verdict for the
 * producer's own insert and for a peer's batch in the merge, so every member
 * holds the batches the producer does. Its proof is checked here too, except
 * in a locked candidate's rebuild (see settlementAdmissionRefusal). Throws when
 * a read fails.
 */
export async function settlementBatchRefusal(
    tx: Transaction,
    reads: AdmissionReads = admissionReads(),
): Promise<string | null> {
    // Lazy: the settlement checks reach gcr.ts, which imports this module.
    const { settlementAdmissionRefusal } = await import("@/libs/l2ps/settlement/admission")
    if (!reads.lockedCandidate && reads.mergeUnchecked?.has(tx.hash)) {
        return settlementAdmissionRefusal(tx, new Set(), {
            tip: 0,
            lockedCandidate: reads.lockedCandidate,
            mergeUnchecked: reads.mergeUnchecked,
        })
    }
    await reads.parameters()
    const { lockedCandidate, listChecks, mergeUnchecked, mergePeer } = reads
    const tip = (await reads.state()).tip
    const pendingBatches = !lockedCandidate && !listChecks && l2psBatchSeatsActive(tip + 1)
        ? () => reads.pendingBatches() : undefined
    return settlementAdmissionRefusal(tx, await reads.validators(), {
        tip, lockedCandidate, listChecks, mergeUnchecked, mergePeer, pendingBatches,
        pendingProjection: reads.pendingProjection,
        cheapRefusal: reads.cheapRefusal,
        producerFeeRefusal: candidate => reads.producerFeeRefusal(candidate),
        tipNonces: (signers, uid) => reads.tipL2PSNonces(signers, uid),
        tipAccounts: accounts => reads.tipAccounts(accounts),
    })
}

/** What admission checked before `editBinding`, kept for nodes on either side of its height. */
async function verifyAdmissionEditsBeforeBinding(tx: Transaction): Promise<EditVerdict> {
    // The award rule holds on either side of the fork.
    if (isAwardPointsTx(tx)) return verifyAwardPoints(tx)
    const type = tx.content?.type
    const wholeIdentity = type === "identity"
    if (type === "native" || wholeIdentity || carriesWorkEdits(tx)) {
        const { match } = await verifyGcrEditsMatch(tx, { expectFeeEdits: false })
        return match ? OK : refuse("gcr_edits do not match regenerated set")
    }
    const { ok, unexplained } = await verifyNoUnexplainedValueEdits(tx)
    return ok
        ? OK
        : refuse(
              `value edits with no counterpart in the regenerated set (${unexplained.join(", ")})`,
          )
}

/**
 * The check a transaction submitted over RPC passes before this node reports
 * it accepted or queues it, so the node never accepts what its peers and the
 * apply step refuse.
 *
 * Inactive: only the nonce edit (under `nonceIntegrity`) and the
 * `networkGovernance`, `tokenStakingGate`, `l2psGate` and `tlsnDisabled`
 * rules, because RPC intake keeps the comparison it always made. `tx` must
 * carry the edits as the sender signed them.
 */
export async function verifyRpcEdits(tx: Transaction): Promise<EditVerdict> {
    try {
        const state = await editBindingState()
        const { active, nonceBound, governance } = state
        const featureRefusal = featureGateRefusal(tx, state)
        if (featureRefusal) return refuse(featureRefusal)
        const governanceRefusal = governanceGateRefusal(tx, governance)
        if (governanceRefusal) return refuse(governanceRefusal)
        const stakingRefusal = tokenStakingRefusal(tx, state.stakingOpen)
        if (stakingRefusal) return refuse(stakingRefusal)
        const web2Refusal = web2ResultRefusal(tx)
        if (web2Refusal) return refuse(web2Refusal)
        if (active) return await verifyAdmissionEdits(tx)
        if (state.feeBound) await ensureNetworkParametersCurrent()
        const valueRefusal = await valueRulesRefusal(tx, state)
        if (valueRefusal) return refuse(valueRefusal)
        return nonceBound ? verifyNonceEditBinding(tx) : OK
    } catch (e) {
        return refuse(
            `gcr_edits verification error: ${e instanceof Error ? e.message : String(e)}`,
        )
    }
}
