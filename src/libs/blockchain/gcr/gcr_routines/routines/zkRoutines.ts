import { applyTime } from "../../applyTime"
import { GCRMain } from "@/model/entities/GCRv2/GCR_Main"
import type { GCREntityCaches, GCRResult, ZkEnrollment } from "../../handleGCR"
import { EntityManager, Repository } from "typeorm"
import ensureGCRForUser from "../ensureGCRForUser"
import { ProofVerifier } from "@/features/zk/proof/ProofVerifier"
import { IdentityCommitment } from "@/model/entities/GCRv2/IdentityCommitment"
import { MerkleTreeState } from "@/model/entities/GCRv2/MerkleTreeState"
import { GLOBAL_TREE_CAPACITY, GLOBAL_TREE_ID } from "@/features/zk/merkle/globalTree"
import {
    IdentityCommitmentPayload,
    IdentityAttestationPayload,
} from "@/features/zk/types"
import Datasource from "@/model/datasource"
import { Config } from "src/config"
import log from "@/utilities/logger"
import {
    NUL_NOT_STORABLE,
    fitsIndexKey,
    isBigintStorable,
    isTextStorable,
} from "@/libs/blockchain/validation/postgresStorable"
import {
    attestationContextError,
    BN254_FIELD_ORDER,
    nonCanonicalSignalError,
} from "@/features/zk/proof/publicSignals"
import { zkProofBudgetActiveAtApply } from "@/forks/zkProofBudgetGate"
import { zkCanonicalSignalsActiveAtApply } from "@/forks/zkCanonicalSignalsGate"
import { ZK_PROOF_CHECKS_PER_BLOCK } from "@/utilities/constants"
import {
    zkEnrollmentBindingActive,
    zkEnrollmentProviderRefusal,
} from "@/forks/zkEnrollmentBindingGate"
import {
    KEYED_WEB2_CONTEXTS,
    keylessWeb2IdentityActiveAtGenesis,
} from "@/forks/keylessWeb2IdentityGate"
import { canonicalWeb2UserId } from "@/libs/identity/web2UserId"
import type { FirstConnectionType } from "@/libs/blockchain/genesis/carryover"
import { readState } from "../../stateReadError"
import { carriedOverAtGenesis } from "./utils"

export const PROVIDER_MAX_BYTES = 64

/** Why an attestation whose nullifier its block has already claimed fails. */
export const ZK_NULLIFIER_CLAIMED = "Nullifier already used in this block"

/** Why an attestation past its block's proof checks fails (`zkProofBudget`). */
export const ZK_PROOF_BUDGET_SPENT =
    `this block has already checked ${ZK_PROOF_CHECKS_PER_BLOCK} attestation proofs; send the attestation again`

/**
 * Under zkEnrollmentBinding: the account and linked identity a commitment
 * naming `provider` is enrolled for, or why it is refused. The account must
 * hold a linked web2 identity for the provider and may hold one commitment
 * per provider. The commitment takes the first of the account's linked
 * identities for the provider that backs none yet, so one web2 account backs
 * one commitment whichever Demos account links it. Ids are compared in
 * canonical form (42 and "42" are one account); a link with no canonical id
 * is not counted.
 *
 * A link counts if this chain verified it, not if it only came over in the
 * genesis snapshot, which holds links as the source network stored them.
 * When the fork schedule has `keylessWeb2Identity` active from block 0, a
 * github, discord or twitter link that records the `attestationId` of its
 * TLSNotary presentation was verified here: only the TLSNotary routine stores
 * their links, and under `tlsnVerified` it writes that id. No snapshot link
 * has one. On a chain that schedules the fork later, links stored before it
 * came through the web2 add as sent; there, and for telegram, whose link
 * records nothing the sender does not choose, the genesis registry decides
 * by id alone: an id in it never counts, even linked again on this chain.
 *
 * `web2` is the account's own link map, never the payload; `claims` are the
 * commitments the block claimed before this one, and `commitments` the rows
 * earlier blocks stored.
 */
export async function zkEnrollmentFor(
    account: string,
    web2: Record<string, unknown> | undefined,
    provider: string,
    commitments: Pick<Repository<IdentityCommitment>, "findOne">,
    claims: Iterable<true | ZkEnrollment> = [],
): Promise<{ enrollment: ZkEnrollment } | { refusal: string }> {
    const providerRefusal = zkEnrollmentProviderRefusal(provider)
    if (providerRefusal) return { refusal: providerRefusal }

    // A provider that passed is a plain platform name, never a key that
    // Object.prototype answers.
    const links = web2?.[provider]
    const markerCounts =
        KEYED_WEB2_CONTEXTS.has(provider) && keylessWeb2IdentityActiveAtGenesis()
    const ids: string[] = []
    let carriedOver = false
    for (const link of Array.isArray(links) ? links : []) {
        const entry = link as { userId?: unknown; attestationId?: unknown } | null
        const id = canonicalWeb2UserId(entry?.userId)
        if (id === null) continue
        const verifiedHere =
            markerCounts && typeof entry?.attestationId === "string" && entry?.attestationId !== ""
        if (
            !verifiedHere &&
            (await carriedOverAtGenesis(provider as FirstConnectionType, { userId: id }))
        ) {
            carriedOver = true
            continue
        }
        ids.push(id)
    }
    if (ids.length === 0) {
        if (!carriedOver) {
            return { refusal: `The sending account has no linked ${provider} identity` }
        }
        return {
            refusal: markerCounts
                ? `This ${provider} identity came over at genesis; link it again on this network to back an identity commitment`
                : `This ${provider} identity came over at genesis and cannot back an identity commitment`,
        }
    }

    const enrolled = [...claims].filter((claim): claim is ZkEnrollment => claim !== true)
    if (
        enrolled.some(claim => claim.account === account && claim.provider === provider) ||
        (await readState("identity commitment account and provider", () =>
            commitments.findOne({ where: { account, provider } }),
        ))
    ) {
        return { refusal: `The sending account already has a ${provider} identity commitment` }
    }
    for (const providerUserId of ids) {
        const taken =
            enrolled.some(
                claim => claim.provider === provider && claim.providerUserId === providerUserId,
            ) || (await readState("identity commitment provider and user id", () =>
                commitments.findOne({ where: { provider, providerUserId } }),
            ))
        if (!taken) return { enrollment: { account, provider, providerUserId } }
    }
    return {
        refusal: `Every linked ${provider} identity of the sending account already backs an identity commitment`,
    }
}

/**
 * Process ZK commitment addition
 * Stores user's identity commitment (to be added to Merkle tree during block commit)
 */
export async function applyZkCommitmentAdd(
    editOperation: any,
    simulate: boolean,
    /** The set being applied; a hash it already claims is refused. */
    entities?: GCREntityCaches,
    /** The sending account, whose linked identities enrolment is bound to. */
    accountGCR?: GCRMain | null,
): Promise<GCRResult> {
    const payload = Array.isArray(editOperation.data)
        ? (editOperation.data[0] as IdentityCommitmentPayload | undefined)
        : (editOperation.data as IdentityCommitmentPayload | undefined)

    // REVIEW: HIGH FIX - Strengthen commitment hash format validation
    // Validate commitment format (should be 64-char hex or large number string)
    if (
        !payload.commitment_hash ||
        typeof payload.commitment_hash !== "string" ||
        payload.commitment_hash.length === 0
    ) {
        return {
            success: false,
            message: "Invalid commitment hash format",
        }
    }

    // The tree takes a field element, written as 64 hex digits or in
    // canonical decimal, the form the SDK writes. Any other spelling of an
    // element would be a second key for the same leaf, and digits without
    // bound would be a primary key Postgres cannot index, failing the block's
    // commit on every node.
    const hexPattern = /^(0x)?[0-9a-fA-F]{64}$/
    const isValidHex = hexPattern.test(payload.commitment_hash)
    const isValidNumber = /^(0|[1-9]\d{0,77})$/.test(payload.commitment_hash)
    let element: bigint | null = null
    if (isValidHex) element = BigInt("0x" + payload.commitment_hash.replace(/^0x/, ""))
    else if (isValidNumber) element = BigInt(payload.commitment_hash)

    if (element === null || element >= BN254_FIELD_ORDER) {
        return {
            success: false,
            message:
                "Commitment hash must be a BN254 field element: 64 hex digits or canonical decimal",
        }
    }

    // REVIEW: CRITICAL FIX - Normalize commitment hash to prevent duplicates
    // Remove 0x prefix and convert hex to lowercase for consistent storage
    // This prevents "0x1234..." and "1234..." from being stored as separate records
    const normalizedCommitment = isValidHex
        ? payload.commitment_hash.toLowerCase().replace(/^0x/, "")
        : payload.commitment_hash

    // REVIEW: MEDIUM FIX - Add provider field validation
    if (
        !payload.provider ||
        typeof payload.provider !== "string" ||
        payload.provider.trim().length === 0
    ) {
        return {
            success: false,
            message: "Invalid or missing provider field",
        }
    }

    // REVIEW: MEDIUM FIX - Add timestamp validation
    if (!payload.timestamp || typeof payload.timestamp !== "number") {
        return {
            success: false,
            message: "Invalid or missing timestamp",
        }
    }

    // The row is inserted in the block's database transaction, where a value
    // Postgres refuses would fail the block on every node, not this one.
    if (!isTextStorable(payload.provider)) {
        return { success: false, message: `Provider ${NUL_NOT_STORABLE}` }
    }
    // Indexed. The SDK sends the provider's name ("github", "discord").
    if (!fitsIndexKey(payload.provider, PROVIDER_MAX_BYTES)) {
        return { success: false, message: `Provider is longer than ${PROVIDER_MAX_BYTES} bytes` }
    }
    if (!isBigintStorable(payload.timestamp)) {
        return { success: false, message: "Timestamp must be a whole number in the bigint range" }
    }

    // Get datasource for IdentityCommitment repository
    const db = await readState("datasource", () => Datasource.getInstance())
    const dataSource = db.getDataSource()
    const commitmentRepo = dataSource.getRepository(IdentityCommitment)

    // The block commit inserts every commitment it carries into the tree, and
    // one past its capacity throws there, failing the block on every node.
    // Counted as that insert counts: the leaves the tree held when this block
    // began, plus the commitments earlier transactions of the block claimed.
    // Every zk edit of a block applies in one group, in block order, so each
    // node counts the same claims.
    const tree = await readState("identity commitment tree", () =>
        // Only the count: the row also holds every leaf
        dataSource.getRepository(MerkleTreeState).findOne({
            where: { treeId: GLOBAL_TREE_ID },
            select: { treeId: true, leafCount: true },
        }),
    )
    const pending = entities?.zkCommitments?.size ?? 0
    if ((tree?.leafCount ?? 0) + pending >= GLOBAL_TREE_CAPACITY) {
        return {
            success: false,
            message: `Identity commitment tree is full (${GLOBAL_TREE_CAPACITY} leaves)`,
        }
    }

    // Under zkEnrollmentBinding the commitment is enrolled for the sending
    // account and one of that account's own linked identities for the
    // provider, each at most once, counting the block's earlier claims. The
    // account is the edit's, which editBinding ties to the signer (the
    // provider check refuses wherever an edit can apply without it); the
    // linked identity is read from its row as this block has left it.
    let enrollment: ZkEnrollment | null = null
    if (zkEnrollmentBindingActive()) {
        if (!accountGCR) {
            return { success: false, message: "Identity commitment has no sending account" }
        }
        const bound = await zkEnrollmentFor(
            accountGCR.pubkey,
            accountGCR.identities?.web2,
            payload.provider,
            commitmentRepo,
            entities?.zkCommitments?.values(),
        )
        if ("refusal" in bound) return { success: false, message: bound.refusal }
        enrollment = bound.enrollment
    }

    if (simulate) {
        return {
            success: true,
            message: "ZK commitment stored (pending Merkle tree insertion)",
        }
    }

    // Refused here, not in the block's transaction, so a duplicate fails
    // this transaction alone, whether an earlier block or an earlier
    // transaction of this one stored it. The primary key still guards the
    // write.
    const claimed = entities ? (entities.zkCommitments ??= new Map()) : null
    if (claimed?.has(normalizedCommitment)) {
        return {
            success: false,
            message: "Commitment already exists in this block",
        }
    }
    const existing = await readState("identity commitment hash", () =>
        commitmentRepo.findOne({ where: { commitmentHash: normalizedCommitment } }),
    )
    if (existing) {
        return {
            success: false,
            message: "Commitment already exists",
        }
    }
    claimed?.set(normalizedCommitment, enrollment ?? true)

    const row = {
        commitmentHash: normalizedCommitment,
        leafIndex: -1, // Placeholder, will be updated during Merkle tree insertion
        provider: payload.provider,
        blockNumber: 0, // Will be updated during block commit
        timestamp: payload.timestamp.toString(),
        transactionHash: editOperation.txhash || "",
        ...(enrollment
            ? { account: enrollment.account, providerUserId: enrollment.providerUserId }
            : {}),
    }

    return {
        success: true,
        message: "ZK commitment stored (pending Merkle tree insertion)",
        // Stored with the block that carries the transaction
        deferredWrite: async (em: EntityManager) => {
            await em.getRepository(IdentityCommitment).insert(row)
            log.info(
                `✅ ZK commitment stored: ${normalizedCommitment.slice(0, 10)}... (provider: ${payload.provider})`,
            )
        },
    }
}

/**
 * Process ZK attestation (anonymous identity proof)
 * Verifies ZK-SNARK proof and awards points if valid
 */
export async function applyZkAttestationAdd(
    editOperation: any,
    simulate: boolean,
    /** The set being applied; a nullifier it already claims is refused. */
    entities?: GCREntityCaches,
): Promise<GCRResult> {
    const payload = Array.isArray(editOperation.data)
        ? (editOperation.data[0] as IdentityAttestationPayload | undefined)
        : (editOperation.data as IdentityAttestationPayload | undefined)

    // REVIEW: MEDIUM FIX - Validate payload structure with type and format checks
    if (
        !payload.nullifier_hash ||
        typeof payload.nullifier_hash !== "string" ||
        payload.nullifier_hash.length === 0 ||
        !payload.merkle_root ||
        typeof payload.merkle_root !== "string" ||
        payload.merkle_root.length === 0 ||
        !payload.proof ||
        typeof payload.proof !== "object" ||
        !payload.public_signals ||
        !Array.isArray(payload.public_signals)
    ) {
        return {
            success: false,
            message: "Invalid ZK attestation payload",
        }
    }

    // REVIEW: MEDIUM FIX - Validate nullifier hash format (should match commitment format)
    const hexPattern = /^(0x)?[0-9a-fA-F]{64}$/
    const isValidNullifier =
        hexPattern.test(payload.nullifier_hash) ||
        (/^\d+$/.test(payload.nullifier_hash) && payload.nullifier_hash.length > 0)

    if (!isValidNullifier) {
        return {
            success: false,
            message: "Invalid nullifier hash format",
        }
    }

    // Under zkCanonicalSignals a signal counts only in its canonical decimal
    // form, and the context rule, the nullifier and the proof check, here and
    // in the deferred write, read the same values; earlier blocks keep the
    // reading they were applied with.
    const canonicalOnly = zkCanonicalSignalsActiveAtApply()

    // Before any database work, so a syncing node reaches the same verdict.
    const malformed = canonicalOnly ? nonCanonicalSignalError(payload.public_signals) : null
    if (malformed) return { success: false, message: malformed }
    const contextError = attestationContextError(payload.public_signals, canonicalOnly)
    if (contextError) return { success: false, message: contextError }

    // Get datasource for verification
    const db = await Datasource.getInstance()
    const dataSource = db.getDataSource()
    const verifier = new ProofVerifier(dataSource, canonicalOnly)

    // REVIEW: HIGH FIX - Validate env configuration BEFORE transaction to avoid wasting resources
    // Get configurable points from config (default: 10)
    const zkAttestationPoints = Config.getInstance().identity.zkAttestationPoints

    // Validate configuration before starting transaction
    if (isNaN(zkAttestationPoints) || zkAttestationPoints < 0) {
        log.error(
            `Invalid ZK_ATTESTATION_POINTS configuration: ${zkAttestationPoints}`,
        )
        return {
            success: false,
            message: "System configuration error: invalid attestation points",
        }
    }

    // Checked now, without marking the nullifier, so an invalid proof fails
    // this transaction alone. The nullifier is marked and the points awarded
    // in the block's transaction, where the proof is verified once more
    // under a lock on the nullifier.
    //
    // Under zkProofBudget the block runs at most ZK_PROOF_CHECKS_PER_BLOCK
    // of these pairings. The count sits on the block's caches, outside the
    // staged claims a failed transaction gets back: a proof that fails has
    // used its check all the same. A dry run, and a call without the
    // block's caches, use none.
    const budget =
        entities && !simulate && zkProofBudgetActiveAtApply()
            ? (entities.zkProofChecks ??= { used: 0 })
            : null
    const verificationResult = await verifier.checkIdentityAttestation(
        {
            proof: payload.proof,
            publicSignals: payload.public_signals,
        },
        nullifier => {
            // A nullifier an earlier transaction of this set has claimed is
            // refused before the pairing, so a repeat uses no check. A dry
            // run claims nothing and is not held to the set's claims.
            if (!simulate && entities?.zkNullifiers?.has(nullifier)) return ZK_NULLIFIER_CLAIMED
            if (!budget) return null
            if (budget.used >= ZK_PROOF_CHECKS_PER_BLOCK) return ZK_PROOF_BUDGET_SPENT
            // Counted before the pairing runs: a check that throws is
            // counted like one that returns, on every node alike.
            budget.used++
            return null
        },
    )

    if (!verificationResult.valid) {
        log.warn(
            `❌ ZK attestation verification failed${simulate ? " (simulate)" : ""}: ${verificationResult.reason}`,
        )
        return {
            success: false,
            message: `ZK proof verification failed: ${verificationResult.reason}`,
        }
    }

    if (simulate) {
        log.info(
            "✅ ZK attestation verified (simulate mode - no points awarded)",
        )
        return {
            success: true,
            message: "ZK attestation verified (simulation)",
        }
    }

    // The nullifier the verifier will mark, as the proof carries it, not
    // as the payload states it. An earlier transaction of this set that
    // claimed it wins: the check above has already refused a repeat, and
    // the claim is tested once more here so that it is tested and set in
    // one step.
    const claimed = entities ? (entities.zkNullifiers ??= new Map()) : null
    const nullifier = verificationResult.nullifier
    if (claimed && nullifier) {
        if (claimed.has(nullifier)) {
            return {
                success: false,
                message: ZK_NULLIFIER_CLAIMED,
            }
        }
        claimed.set(nullifier, true)
    }

    const submitter = editOperation.account as string
    const transactionHash = editOperation.txhash || ""

    return {
        success: true,
        message: "ZK attestation verified and points awarded",
        deferredWrite: async (em: EntityManager) => {
            // Pessimistic lock on the nullifier, then marked with the real values
            const locked = await verifier.verifyIdentityAttestation(
                {
                    proof: payload.proof,
                    publicSignals: payload.public_signals,
                },
                em,
                {
                    blockNumber: 0, // Will be updated during block commit
                    transactionHash,
                },
            )
            if (!locked.valid) {
                throw new Error(
                    `ZK proof verification failed at commit: ${locked.reason}`,
                )
            }

            // Design Note: ZK Privacy vs Points
            // - The ZK proof preserves identity privacy (we don't know WHICH identity proved ownership)
            // - The transaction submitter (editOperation.account) receives points
            // - The submitter may or may not be the identity holder (could be a relayer)
            // - This is intentional: points reward the transaction submission, not identity disclosure
            // - For fully private identities, users can choose not to submit attestation transactions
            //
            // Read through the manager: the block's balance and nonce edits for
            // this account are already written in this transaction.
            const account = await ensureGCRForUser(submitter, em)

            const zkAttestationEntry = {
                date: applyTime().toISOString(),
                points: zkAttestationPoints,
                nullifier: payload.nullifier_hash.slice(0, 10) + "...", // Store abbreviated for reference
            }

            if (!account.points.breakdown.zkAttestation) {
                account.points.breakdown.zkAttestation = []
            }

            account.points.breakdown.zkAttestation.push(zkAttestationEntry)
            account.points.totalPoints =
                (account.points.totalPoints || 0) + zkAttestationPoints
            account.points.lastUpdated = applyTime()

            await em.save(account)

            log.info(
                `✅ ZK attestation verified and points awarded (nullifier: ${payload.nullifier_hash.slice(0, 10)}...)`,
            )
        },
    }
}
