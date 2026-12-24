import { getSharedState } from "@/utilities/sharedState"
import log from "@/utilities/logger"
import type {
    BaseForkConfig,
    ForkConfig,
    ForkName,
    GasFeeSeparationConfig,
    NonceEnforcementConfig,
    AtomicWorkConfig,
    EditBindingConfig,
    NonceIntegrityConfig,
    OsDenominationConfig,
    QuorumParityConfig,
    CommitteeBindingConfig,
    CommitLockConfig,
    FinalityProofsConfig,
    IdentityCarryoverConfig,
    StakeApplyChecksConfig,
    NetworkGovernanceConfig,
    TxTypeAllowListConfig,
    InstantMessagingBindingConfig,
    GenesisTxBindingConfig,
    NativeSendBindingConfig,
    FeeBindingConfig,
    FeePayerBindingConfig,
    TxShapeBindingConfig,
    CommitteeEvidenceConfig,
    StorageMetadataCapConfig,
    StorageAclCapConfig,
    UniformTxFeeConfig,
    MempoolBalanceCheckConfig,
    BlockCapsConfig,
    CanonicalSignersConfig,
    TokenStakingGateConfig,
    TokenStakingConfig,
    NftValidatorGatingConfig,
    SeatHolderChallengeConfig,
    L2psSubnetCapConfig,
    CanonicalTxAmountsConfig,
    PhaseReplySigningConfig,
    L2psBatchSeatsConfig,
    TelegramBotKeysConfig,
    TelegramSenderBindingConfig,
    XmRemoveCanonicalConfig,
    L2psSettlementConfig,
    L2psGateConfig,
    TlsnDisabledConfig,
    TlsnVerifiedConfig,
    StorageFeeSettlementConfig,
    ReferenceBlockRoom10Config,
    KeylessWeb2IdentityConfig,
    PeerlistFloorConfig,
    ExecutedTxsOnlyConfig,
    ZkEnrollmentBindingConfig,
    ReleasedTxSetConfig,
    L2psSettlementBindingConfig,
    SecretaryPassOverConfig,
    Ed25519SmallOrderRefusalConfig,
    SignatureDomainConfig,
    TlsnProofBudgetConfig,
    TlsnProofEnforcementConfig,
    UnpinnedCommitteeConfig,
    Web2ProofBindingConfig,
    XmProofBindingConfig,
    ZkProofBudgetConfig,
    IdentityQuorumConfig,
    ZkCanonicalSignalsConfig,
} from "./forkConfig"
import { ALWAYS_ON_FORKS, NON_MAINNET_CHAIN_IDS } from "./forkConfig"
import { tlsnVerifiedParamsOf, tlsnVerifiedProblems } from "./tlsnVerifiedPayload"
import { telegramBotKeysParamsOf, telegramBotKeysProblems } from "./telegramBotKeysPayload"

// REVIEW: P2 + DEM-665 — genesis loader for fork heights + per-fork payloads.

/**
 * Thrown by `loadForkConfigFromGenesis` (and the env-var production guard)
 * when a configuration value is structurally or semantically invalid. The
 * caller in `findGenesisBlock` discriminates on this class to refuse boot
 * on validation failures while still warning-and-continuing on benign
 * IO/parse errors.
 *
 * GH#3214986124 (Greptile P1): plain `Error` was being swallowed by the
 * outer try/catch, silently leaving forks inactive on a typo.
 */
export class ForkConfigValidationError extends Error {
    constructor(message: string) {
        super(message)
        this.name = "ForkConfigValidationError"
    }
}

/**
 * Burn-address constant for the gasFeeSeparation fork (DEM-665).
 *
 * Re-exported under the historical name `GAS_FEE_SEPARATION_BURN_ADDRESS`
 * so existing call sites keep compiling unchanged. The actual literal
 * lives in `./burnAddress.ts` — single source of truth shared with
 * `migrations/gasFeeSeparation.ts` (PR #817 Greptile P1: removes the
 * prior test-time-only equality between two duplicate literals).
 */
export { BURN_ADDRESS as GAS_FEE_SEPARATION_BURN_ADDRESS } from "./burnAddress"
import { BURN_ADDRESS as GAS_FEE_SEPARATION_BURN_ADDRESS } from "./burnAddress"

/**
 * Hex address validation regex: lowercase `0x` + exactly 64 hex chars.
 *
 * Mirrors the address format used by `forgeToHex` and the rest of the
 * Demos codebase. Strict-lowercase by design: PR #778 G-1/G-4 (myc#6)
 * caught a class of bugs where mixed-case hex addresses compared unequal
 * to their lowercase forms in different code paths. Accepting only
 * lowercase here surfaces malformed genesis input at boot rather than as
 * a silent fee-distribution split at activation.
 */
const ADDRESS_HEX_PATTERN = /^0x[0-9a-f]{64}$/

/**
 * Returns true iff the rehearsal-only feature flag
 * `DEMOS_DISABLE_FORK_MACHINERY` is set to a truthy value.
 *
 * REHEARSAL-ONLY. Do NOT set this in production. Its sole purpose is to
 * allow scenarios 2 (validator desync) and 4 (genesis-hash invariance) to
 * spin up a node that behaves as if the fork machinery had not been
 * merged — same image, but with the loader and the migration hook
 * short-circuited. This avoids maintaining a separate pre-fork branch /
 * image tag.
 *
 * Truthy values: "true", "1", "yes" (case-insensitive). Anything else
 * (including unset) is treated as false.
 *
 * **Production guard** (myc#82, GH#3213217875): a misconfigured production
 * validator with this flag set silently skips both the genesis fork
 * loader and the block-N migration hook, causing a consensus split when
 * peers cross the activation height. To surface that misconfiguration as
 * a hard failure rather than a warning easily missed in noisy startup
 * logs, when `NODE_ENV === 'production'` AND this function is about to
 * return `true` we:
 *
 *  1. Emit a `log.error` line that explicitly names the consensus-split
 *     risk and the variable that must be unset.
 *  2. Throw a fatal `Error` so the node refuses to boot — UNLESS the
 *     operator also sets `DEMOS_REHEARSAL=true`, which is the documented
 *     opt-in escape hatch for the rehearsal harness when it
 *     intentionally runs against a production-shaped image (NODE_ENV is
 *     `development` for the harness today, but the escape hatch lets a
 *     future operator pin `NODE_ENV=production` for a production-image
 *     rehearsal without bricking the node).
 *
 * The pre-flight checklist in `RUNBOOK_FORK_ACTIVATION.md` is updated to
 * grep `DEMOS_DISABLE_FORK_MACHINERY` in env files / docker-compose so
 * this guard is the second line of defence, not the first.
 */
export function isForkMachineryDisabled(): boolean {
    const raw = process.env.DEMOS_DISABLE_FORK_MACHINERY
    if (!raw) return false
    const normalized = raw.trim().toLowerCase()
    const disabled =
        normalized === "true" || normalized === "1" || normalized === "yes"
    if (!disabled) return false

    // Hard guard against production accidents.
    if (process.env.NODE_ENV === "production") {
        const rehearsalOptIn = (process.env.DEMOS_REHEARSAL ?? "")
            .trim()
            .toLowerCase()
        const isRehearsalOptIn =
            rehearsalOptIn === "true" ||
            rehearsalOptIn === "1" ||
            rehearsalOptIn === "yes"

        log.error(
            "[FORKS] DEMOS_DISABLE_FORK_MACHINERY is set in a NODE_ENV=" +
                "production context. This DISABLES the genesis fork loader " +
                "and the block-N migration hook, which will cause a " +
                "consensus split the moment peers cross the fork activation " +
                "height. Unset DEMOS_DISABLE_FORK_MACHINERY immediately " +
                "(or set DEMOS_REHEARSAL=true if this is a deliberate " +
                "production-image rehearsal). See RUNBOOK_FORK_ACTIVATION.md.",
        )

        if (!isRehearsalOptIn) {
            throw new ForkConfigValidationError(
                "[FORKS] Refusing to boot: DEMOS_DISABLE_FORK_MACHINERY is " +
                    "set in NODE_ENV=production without DEMOS_REHEARSAL=true " +
                    "opt-in. This combination would cause a consensus split " +
                    "across the fork activation height. Unset " +
                    "DEMOS_DISABLE_FORK_MACHINERY before restarting.",
            )
        }
    }
    return true
}

/**
 * Hydrates `getSharedState.forkConfig` from a genesis-style payload and
 * primes `getSharedState.feeDistribution` with the consensus-fixed
 * addresses (burn + treasury) from the `gasFeeSeparation` fork payload.
 *
 * The genesis JSON may optionally include a top-level `forks` object whose
 * keys are {@link ForkName} values and whose values are per-fork
 * {@link ForkConfig} payloads. An unknown fork that is scheduled stops the
 * boot, since this build cannot enforce it; an unknown fork whose
 * activationHeight is null is ignored with a warning, so a genesis that
 * only declares a newer fork can still be loaded by an older node.
 *
 * Absence of the `forks` field is the supported default and leaves the
 * config in its `cloneDefaultForkConfig()` state (all forks inactive).
 *
 * **Rehearsal flag**: when `DEMOS_DISABLE_FORK_MACHINERY` is set the loader
 * short-circuits and returns without parsing any fork entries — even if
 * the genesis declares them. This lets a single image act as a pre-fork
 * binary for desync / hash-invariance rehearsals. Production must NEVER
 * set this flag.
 *
 * **Fee distribution priming** (DEM-665): after fork entries are loaded,
 * `getSharedState.feeDistribution` is populated with:
 *   - `burnAddress`: code constant `GAS_FEE_SEPARATION_BURN_ADDRESS`
 *   - `treasuryAddress`: the `treasuryAddress` field of the
 *     `gasFeeSeparation` fork config (or the placeholder default if no
 *     genesis payload was supplied)
 *   - distribution percentages: NOT populated here — that step is the
 *     job of `loadNetworkParameters()`, which folds governance state
 *     and updates `feeDistribution` accordingly. Until that runs, the
 *     percentage groups are left undefined and callers in
 *     `feeDistribution.ts` must guard.
 *
 * @param genesisData Parsed genesis JSON object.
 */
export function loadForkConfigFromGenesis(genesisData: any): void {
    loadForkConfigFromGenesisInner(genesisData)
    getSharedState.forkConfigLoaded = true
}

/**
 * The rehearsal flag is only for the testnet and devnet chain ids. On any
 * other chain, mainnet included, it splits the node from its peers at the
 * first fork height, so it is refused whatever NODE_ENV and DEMOS_REHEARSAL
 * say. A genesis without an id cannot be mainnet's: signatureDomain needs one.
 */
export function refuseDisabledForkMachineryOutsideTestChains(genesisData: any): void {
    const chainId = genesisData?.properties?.id
    if (chainId === undefined || NON_MAINNET_CHAIN_IDS.includes(chainId)) return
    throw new ForkConfigValidationError(
        `[FORKS] Refusing to boot: DEMOS_DISABLE_FORK_MACHINERY is set on chain id ${String(chainId)}; ` +
            `it is allowed only on the testnet and devnets (${NON_MAINNET_CHAIN_IDS.join(", ")}). ` +
            "Unset it before restarting.",
    )
}

function loadForkConfigFromGenesisInner(genesisData: any): void {
    if (isForkMachineryDisabled()) {
        refuseDisabledForkMachineryOutsideTestChains(genesisData)
        log.warning(
            "[FORKS] DEMOS_DISABLE_FORK_MACHINERY set — ignoring genesis " +
                "`forks` field (rehearsal-only behaviour, do NOT use in prod)",
        )
        return
    }
    if (!genesisData || typeof genesisData !== "object") {
        primeFeeDistributionFromForkConfig()
        return
    }
    // Network identity travels with the fork config: both are genesis facts
    // the signature preimage depends on once `signatureDomain` activates.
    // Always taken from this genesis, never left over from a previous load:
    // a stale id would pass the signatureDomain check below and bind
    // signatures to another chain.
    const declaredChainId = genesisData.properties?.id
    getSharedState.chainId = null
    if (typeof declaredChainId === "number" && Number.isInteger(declaredChainId)) {
        getSharedState.chainId = declaredChainId
    } else if (declaredChainId !== undefined) {
        throw new ForkConfigValidationError(
            `[FORKS] genesis properties.id must be an integer, got ${String(declaredChainId)}`,
        )
    }

    const forks = genesisData.forks
    if (!forks || typeof forks !== "object") {
        primeFeeDistributionFromForkConfig()
        return
    }

    for (const [name, rawConfig] of Object.entries(forks)) {
        // myc#81 / GH#3213220458: use Object.hasOwn instead of `name in
        // …` to avoid prototype-walking into Object.prototype keys
        // (e.g. a malicious genesis with a `__proto__`/`toString`
        // entry would otherwise pass the membership check and write
        // into the shared registry).
        if (!Object.hasOwn(getSharedState.forkConfig, name)) {
            // A build that does not know a scheduled fork cannot enforce it and
            // would split from its peers at the activation height.
            const height = (rawConfig as { activationHeight?: unknown } | null)
                ?.activationHeight
            // A fork whose rule this build always enforces matches a genesis
            // that has it from block 0; any later height would apply history
            // differently from the nodes that wrote it.
            if (Object.hasOwn(ALWAYS_ON_FORKS, name) && height === 0) {
                log.info(`[FORKS] Fork "${name}" is always on in this build`)
                continue
            }
            if (height !== null && height !== undefined) {
                throw new ForkConfigValidationError(
                    `[FORKS] Genesis schedules fork "${name}" at ${JSON.stringify(height)}, ` +
                        "which this build does not know; run a build that implements it",
                )
            }
            log.warning(
                `[FORKS] Genesis declares unknown fork "${name}" — ignoring`,
            )
            continue
        }
        // Strict validation: malformed entries throw rather than being
        // silently coerced to `null` (inactive). Silent fallback would
        // turn a misconfigured activation height into a consensus-time
        // surprise; the loader is the right place to refuse to boot.
        const config = validateForkEntry(name as ForkName, rawConfig)
        // Assignment narrowed per-fork inside the union: each branch
        // writes to the correct map key with its specialised type.
        writeForkConfig(name as ForkName, config)
        log.info(
            `[FORKS] Loaded fork "${name}" with activationHeight=${config.activationHeight}`,
        )
    }

    // A scheduled signatureDomain binds every signature to the chain id from
    // `properties.id`. Without one, the node boots fine and then cannot sign
    // or admit a single transaction once the fork activates: refuse now.
    if (
        getSharedState.forkConfig.signatureDomain.activationHeight !== null &&
        typeof getSharedState.chainId !== "number"
    ) {
        throw new ForkConfigValidationError(
            "[FORKS] signatureDomain is scheduled but genesis properties.id is missing; " +
                "the signature preimage needs the chain id",
        )
    }

    assertCommitLockHasCommittee()
    assertAtomicWorkAfterNonceEnforcement()
    assertHasReleasedList("l2psSettlement")
    assertHasReleasedList("mempoolBalanceCheck")
    assertBatchSeatsHaveFees()
    assertCommitteeEvidenceHasItsRules()
    assertTlsnRefusalAccountingHasItsRules()

    primeFeeDistributionFromForkConfig()
}

/**
 * A Work's applied edits are bound to its signed payload by edit
 * regeneration, which runs at apply only while nonceEnforcement is active.
 * Scheduled earlier, a block producer could apply Work edits other than the
 * ones its payload implies, so such a genesis is refused at boot.
 */
function assertAtomicWorkAfterNonceEnforcement(): void {
    const work = getSharedState.forkConfig.atomicWork?.activationHeight ?? null
    if (work === null) return
    const nonce =
        getSharedState.forkConfig.nonceEnforcement?.activationHeight ?? null
    if (nonce === null || nonce > work) {
        throw new ForkConfigValidationError(
            `[FORKS] atomicWork is scheduled at ${work} but nonceEnforcement is ` +
                (nonce === null ? "not scheduled" : `scheduled only at ${nonce}`) +
                "; Work edits need edit regeneration at every height they apply",
        )
    }
}

/**
 * commitLock takes its quorum and its two-quorum overlap from the bound
 * committee. Scheduled at a height without committeeBinding it would count
 * signatures of a liveness-filtered shard, whose quorums need not overlap,
 * so such a genesis is refused at boot rather than left to run with a lock
 * that does not protect anything.
 */
function assertCommitLockHasCommittee(): void {
    const lock = getSharedState.forkConfig.commitLock?.activationHeight ?? null
    if (lock === null) return
    const binding =
        getSharedState.forkConfig.committeeBinding?.activationHeight ?? null
    if (binding === null || binding > lock) {
        throw new ForkConfigValidationError(
            `[FORKS] commitLock is scheduled at ${lock} but committeeBinding is ` +
                (binding === null ? "not scheduled" : `scheduled only at ${binding}`) +
                "; commitLock needs the bound committee at every height it applies to",
        )
    }
}

/** Dependent fork requires releasedTxSet, blockCaps and nonceIntegrity at its height or earlier. */
function assertHasReleasedList(fork: "l2psSettlement" | "mempoolBalanceCheck"): void {
    const h = getSharedState.forkConfig[fork]?.activationHeight ?? null
    for (const name of ["releasedTxSet", "blockCaps", "nonceIntegrity"] as const) {
        const height = getSharedState.forkConfig[name]?.activationHeight ?? null
        if (h !== null && (height === null || height > h)) {
            const late = height === null ? "not scheduled" : `scheduled only at ${height}`
            throw new ForkConfigValidationError(`[FORKS] ${fork} is scheduled at ${h} but ${name} is ${late}`)
        }
    }
}

function assertBatchSeatsHaveFees(): void {
    const seats = getSharedState.forkConfig.l2psBatchSeats?.activationHeight ?? null
    if (seats === null) return
    for (const name of ["uniformTxFee", "gasFeeSeparation", "feeBinding"] as const) {
        const height = getSharedState.forkConfig[name]?.activationHeight ?? null
        if (height === null || height > seats || (height === seats && seats > 0)) {
            const late = height === null ? "not scheduled" : height === seats
                ? `scheduled at ${height} (must activate earlier)` : `scheduled only at ${height}`
            throw new ForkConfigValidationError(`[FORKS] l2psBatchSeats is scheduled at ${seats} but ${name} is ${late}`)
        }
    }
}

/**
 * tlsnRefusalAccounting charges a refused TLSN transition its fee and nonce
 * under nonceIntegrity, and changes what tlsnProofBudget grants: scheduled
 * before either, a block would apply half of the rule.
 */
function assertTlsnRefusalAccountingHasItsRules(): void {
    const accounting = getSharedState.forkConfig.tlsnRefusalAccounting?.activationHeight ?? null
    if (accounting === null) return
    for (const name of ["nonceIntegrity", "tlsnProofBudget"] as const) {
        const height = getSharedState.forkConfig[name]?.activationHeight ?? null
        if (height === null || height > accounting) {
            const late = height === null ? "not scheduled" : `scheduled only at ${height}`
            throw new ForkConfigValidationError(`[FORKS] tlsnRefusalAccounting is scheduled at ${accounting} but ${name} is ${late}`)
        }
    }
}

/**
 * committeeEvidence checks releases against the bound committee and the
 * peerlistFloor bar, and its secretary is the secretaryPassOver target. With
 * any of them scheduled later, a round would mix the new release shape with
 * the old secretary choice or bar, so such a genesis is refused at boot.
 */
function assertCommitteeEvidenceHasItsRules(): void {
    const evidence = getSharedState.forkConfig.committeeEvidence?.activationHeight ?? null
    if (evidence === null) return
    for (const name of ["committeeBinding", "peerlistFloor", "secretaryPassOver"] as const) {
        const height = getSharedState.forkConfig[name]?.activationHeight ?? null
        if (height === null || height > evidence) {
            const late = height === null ? "not scheduled" : `scheduled only at ${height}`
            throw new ForkConfigValidationError(`[FORKS] committeeEvidence is scheduled at ${evidence} but ${name} is ${late}`)
        }
    }
}

/**
 * Dispatch table: write a validated per-fork config into the shared
 * registry. Centralised so the union narrowing is documented in one
 * place and TS catches a missing branch when a new fork is added.
 */
function writeForkConfig(name: ForkName, config: ForkConfig): void {
    switch (name) {
        case "osDenomination":
            getSharedState.forkConfig.osDenomination =
                config as OsDenominationConfig
            return
        case "gasFeeSeparation":
            getSharedState.forkConfig.gasFeeSeparation =
                config as GasFeeSeparationConfig
            return
        case "nonceEnforcement":
            getSharedState.forkConfig.nonceEnforcement =
                config as NonceEnforcementConfig
            return
        case "signatureDomain":
            getSharedState.forkConfig.signatureDomain =
                config as SignatureDomainConfig
            return
        case "web2ProofBinding":
            getSharedState.forkConfig.web2ProofBinding =
                config as Web2ProofBindingConfig
            return
        case "xmProofBinding":
            getSharedState.forkConfig.xmProofBinding =
                config as XmProofBindingConfig
            return
        case "tlsnProofEnforcement":
            getSharedState.forkConfig.tlsnProofEnforcement =
                config as TlsnProofEnforcementConfig
            return
        case "atomicWork":
            getSharedState.forkConfig.atomicWork = config as AtomicWorkConfig
            return
        case "editBinding":
            getSharedState.forkConfig.editBinding = config as EditBindingConfig
            return
        case "nonceIntegrity":
            getSharedState.forkConfig.nonceIntegrity =
                config as NonceIntegrityConfig
            return
        case "quorumParity":
            getSharedState.forkConfig.quorumParity = config as QuorumParityConfig
            return
        case "committeeBinding":
            getSharedState.forkConfig.committeeBinding =
                config as CommitteeBindingConfig
            return
        case "commitLock":
            getSharedState.forkConfig.commitLock = config as CommitLockConfig
            return
        case "finalityProofs":
            getSharedState.forkConfig.finalityProofs =
                config as FinalityProofsConfig
            return
        case "identityCarryover":
            getSharedState.forkConfig.identityCarryover =
                config as IdentityCarryoverConfig
            return
        case "stakeApplyChecks":
            getSharedState.forkConfig.stakeApplyChecks =
                config as StakeApplyChecksConfig
            return
        case "networkGovernance":
            getSharedState.forkConfig.networkGovernance =
                config as NetworkGovernanceConfig
            return
        case "txTypeAllowList":
            getSharedState.forkConfig.txTypeAllowList =
                config as TxTypeAllowListConfig
            return
        case "instantMessagingBinding":
            getSharedState.forkConfig.instantMessagingBinding =
                config as InstantMessagingBindingConfig
            return
        case "genesisTxBinding":
            getSharedState.forkConfig.genesisTxBinding =
                config as GenesisTxBindingConfig
            return
        case "nativeSendBinding":
            getSharedState.forkConfig.nativeSendBinding =
                config as NativeSendBindingConfig
            return
        case "feeBinding":
            getSharedState.forkConfig.feeBinding = config as FeeBindingConfig
            return
        case "blockCaps":
            getSharedState.forkConfig.blockCaps = config as BlockCapsConfig
            return
        case "canonicalSigners":
            getSharedState.forkConfig.canonicalSigners =
                config as CanonicalSignersConfig
            return
        case "tokenStakingGate":
            getSharedState.forkConfig.tokenStakingGate =
                config as TokenStakingGateConfig
            return
        case "tokenStaking":
            getSharedState.forkConfig.tokenStaking = config as TokenStakingConfig
            return
        case "nftValidatorGating":
            getSharedState.forkConfig.nftValidatorGating =
                config as NftValidatorGatingConfig
            return
        case "unpinnedCommittee":
            getSharedState.forkConfig.unpinnedCommittee =
                config as UnpinnedCommitteeConfig
            return
        case "telegramSenderBinding":
            getSharedState.forkConfig.telegramSenderBinding =
                config as TelegramSenderBindingConfig
            return
        case "xmRemoveCanonical":
            getSharedState.forkConfig.xmRemoveCanonical =
                config as XmRemoveCanonicalConfig
            return
        case "l2psSettlement":
            getSharedState.forkConfig.l2psSettlement =
                config as L2psSettlementConfig
            return
        case "l2psGate":
            getSharedState.forkConfig.l2psGate = config as L2psGateConfig
            return
        case "tlsnDisabled":
            getSharedState.forkConfig.tlsnDisabled = config as TlsnDisabledConfig
            return
        case "storageFeeSettlement":
            getSharedState.forkConfig.storageFeeSettlement =
                config as StorageFeeSettlementConfig
            return
        case "referenceBlockRoom10":
            getSharedState.forkConfig.referenceBlockRoom10 =
                config as ReferenceBlockRoom10Config
            return
        case "executedTxsOnly":
            getSharedState.forkConfig.executedTxsOnly =
                config as ExecutedTxsOnlyConfig
            return
        case "tlsnVerified":
            getSharedState.forkConfig.tlsnVerified = config as TlsnVerifiedConfig
            return
        case "keylessWeb2Identity":
            getSharedState.forkConfig.keylessWeb2Identity =
                config as KeylessWeb2IdentityConfig
            return
        case "peerlistFloor":
            getSharedState.forkConfig.peerlistFloor = config as PeerlistFloorConfig
            return
        case "zkProofBudget":
            getSharedState.forkConfig.zkProofBudget = config as ZkProofBudgetConfig
            return
        case "zkEnrollmentBinding":
            getSharedState.forkConfig.zkEnrollmentBinding =
                config as ZkEnrollmentBindingConfig
            return
        case "releasedTxSet":
            getSharedState.forkConfig.releasedTxSet = config as ReleasedTxSetConfig
            return
        case "identityQuorum":
            getSharedState.forkConfig.identityQuorum =
                config as IdentityQuorumConfig
            return
        case "l2psSettlementBinding":
            getSharedState.forkConfig.l2psSettlementBinding = config as L2psSettlementBindingConfig
            return
        case "secretaryPassOver":
            getSharedState.forkConfig.secretaryPassOver =
                config as SecretaryPassOverConfig
            return
        case "ed25519SmallOrderRefusal":
            getSharedState.forkConfig.ed25519SmallOrderRefusal =
                config as Ed25519SmallOrderRefusalConfig
            return
        case "tlsnProofBudget":
            getSharedState.forkConfig.tlsnProofBudget = config as TlsnProofBudgetConfig
            return
        case "zkCanonicalSignals":
            getSharedState.forkConfig.zkCanonicalSignals =
                config as ZkCanonicalSignalsConfig
            return
        case "feePayerBinding":
            getSharedState.forkConfig.feePayerBinding = config as FeePayerBindingConfig
            break
        case "txShapeBinding":
            getSharedState.forkConfig.txShapeBinding = config as TxShapeBindingConfig
            return
        case "committeeEvidence":
            getSharedState.forkConfig.committeeEvidence = config as CommitteeEvidenceConfig
            return
        case "storageMetadataCap":
            getSharedState.forkConfig.storageMetadataCap = config as StorageMetadataCapConfig
            return
        case "storageAclCap":
            getSharedState.forkConfig.storageAclCap = config as StorageAclCapConfig
            return
        case "uniformTxFee":
            getSharedState.forkConfig.uniformTxFee = config as UniformTxFeeConfig
            return
        case "mempoolBalanceCheck":
            getSharedState.forkConfig.mempoolBalanceCheck = config as MempoolBalanceCheckConfig
            return
        case "seatHolderChallenge":
            getSharedState.forkConfig.seatHolderChallenge = config as SeatHolderChallengeConfig
            return
        case "l2psSubnetCap":
            getSharedState.forkConfig.l2psSubnetCap = config as L2psSubnetCapConfig
            return
        case "canonicalTxAmounts":
            getSharedState.forkConfig.canonicalTxAmounts = config as CanonicalTxAmountsConfig
            return
        case "phaseReplySigning":
            getSharedState.forkConfig.phaseReplySigning = config as PhaseReplySigningConfig
            return
        case "l2psBatchSeats":
            getSharedState.forkConfig.l2psBatchSeats = config as L2psBatchSeatsConfig
            return
        case "telegramBotKeys":
            getSharedState.forkConfig.telegramBotKeys = config as TelegramBotKeysConfig
            return
        case "tlsnRefusalAccounting":
            getSharedState.forkConfig.tlsnRefusalAccounting = config as BaseForkConfig
            return
        default: {
            // Exhaustiveness guard — a new ForkName added to the union
            // without a case here will fail the type check.
            const _exhaustive: never = name
            void _exhaustive
            return
        }
    }
}

/**
 * Hydrate the `feeDistribution` addresses from the current `forkConfig`.
 *
 * Idempotent: callable any number of times. Only writes the
 * consensus-fixed addresses (burn + treasury) — distribution percentages
 * are populated later by `loadNetworkParameters()` and must NOT be
 * overwritten here. To preserve any percentages that were already folded
 * in (e.g. by a prior governance load), we preserve the existing
 * `networkFee` / `additionalFee` / `specialOps` groups when present.
 *
 * The treasury address is read from `forkConfig.gasFeeSeparation` (which
 * is either the placeholder default or the value provided by genesis).
 * A node booting from defaults thus sees a placeholder treasury, which is
 * fine while `activationHeight === null` — the fork-gated consumer in
 * `feeDistribution.ts` short-circuits without touching it.
 */
function primeFeeDistributionFromForkConfig(): void {
    const gfs = getSharedState.forkConfig.gasFeeSeparation
    const treasuryAddress = gfs.treasuryAddress
    const existing = getSharedState.feeDistribution
    getSharedState.feeDistribution = {
        burnAddress: GAS_FEE_SEPARATION_BURN_ADDRESS,
        treasuryAddress,
        // Preserve any pre-existing percentages (set by a prior
        // loadNetworkParameters call in tests that re-run the loader).
        // Initial production boot: these are overwritten by
        // loadNetworkParameters() before fee-distribution.ts ever fires
        // since the fork is gated.
        networkFee: existing?.networkFee ?? { burnPct: 0, treasuryPct: 0 },
        additionalFee:
            existing?.additionalFee ?? { burnPct: 0, treasuryPct: 0 },
        specialOps:
            existing?.specialOps ?? {
                burnPct: 0,
                rpcPct: 0,
                treasuryPct: 0,
            },
    }
}

/**
 * Validate the common fields shared by every fork. Returns the parsed
 * base view; per-fork validators extend this with their own payload.
 */
function parseBaseForkEntry(name: string, raw: unknown): BaseForkConfig {
    if (typeof raw !== "object" || raw === null) {
        throw new ForkConfigValidationError(
            `[FORKS] Genesis fork "${name}" must be an object, got: ${typeof raw}`,
        )
    }
    const entry = raw as Record<string, unknown>
    const ah = entry.activationHeight
    if (
        ah !== null &&
        (typeof ah !== "number" ||
            !Number.isFinite(ah) ||
            !Number.isInteger(ah) ||
            ah < 0)
    ) {
        throw new ForkConfigValidationError(
            `[FORKS] Genesis fork "${name}".activationHeight must be a non-negative integer or null, got: ${JSON.stringify(ah)}`,
        )
    }
    let description: string | undefined
    if (typeof entry.description === "string") {
        description = entry.description
    } else if (typeof entry.description !== "undefined") {
        log.warning(
            `[FORKS] Genesis fork "${name}".description must be a string when present, got: ${typeof entry.description}; ignoring`,
        )
    }
    return { activationHeight: ah as number | null, description }
}

/**
 * Validate a single `genesisData.forks.<name>` entry. Throws on any
 * malformed shape — silent skip would defeat the purpose of the
 * validation (myc#81 / GH#3213220458).
 *
 * Dispatches to per-fork validators by name so each fork can enforce
 * its own payload contract:
 *  - `osDenomination`: base fields only.
 *  - `gasFeeSeparation`: base + `treasuryAddress` (lowercase hex,
 *    `0x` + 64 hex chars).
 */
function validateForkEntry(name: ForkName, raw: unknown): ForkConfig {
    const base = parseBaseForkEntry(name, raw)
    const entry = raw as Record<string, unknown>

    switch (name) {
        case "osDenomination":
            return base as OsDenominationConfig
        case "gasFeeSeparation":
            return validateGasFeeSeparationEntry(base, entry)
        case "nonceEnforcement":
            // No payload beyond the base. Genesis may only set
            // activationHeight + description.
            return base as NonceEnforcementConfig
        case "signatureDomain":
            // No payload: the chain id the preimage binds to comes from
            // genesis `properties.id`, not from the fork entry.
            return base as SignatureDomainConfig
        case "web2ProofBinding":
            // No payload beyond the base.
            return base as Web2ProofBindingConfig
        case "xmProofBinding":
            // No payload beyond the base.
            return base as XmProofBindingConfig
        case "tlsnProofEnforcement":
            // No payload beyond the base.
            return base as TlsnProofEnforcementConfig
        case "atomicWork":
            return base as AtomicWorkConfig
        case "editBinding":
            return base as EditBindingConfig
        case "nonceIntegrity":
            return base as NonceIntegrityConfig
        case "quorumParity":
            return base as QuorumParityConfig
        case "committeeBinding":
            return base as CommitteeBindingConfig
        case "commitLock":
            return base as CommitLockConfig
        case "finalityProofs":
            return base as FinalityProofsConfig
        case "identityCarryover":
            return base as IdentityCarryoverConfig
        case "stakeApplyChecks":
            return base as StakeApplyChecksConfig
        case "networkGovernance":
            return base as NetworkGovernanceConfig
        case "txTypeAllowList":
            return base as TxTypeAllowListConfig
        case "instantMessagingBinding":
            return base as InstantMessagingBindingConfig
        case "genesisTxBinding":
            return base as GenesisTxBindingConfig
        case "nativeSendBinding":
            return base as NativeSendBindingConfig
        case "feeBinding":
            return base as FeeBindingConfig
        case "blockCaps":
            return base as BlockCapsConfig
        case "canonicalSigners":
            return base as CanonicalSignersConfig
        case "tokenStakingGate":
            return base as TokenStakingGateConfig
        case "tokenStaking":
            return base as TokenStakingConfig
        case "nftValidatorGating":
            return base as NftValidatorGatingConfig
        case "unpinnedCommittee":
            return base as UnpinnedCommitteeConfig
        case "telegramSenderBinding":
            return base as TelegramSenderBindingConfig
        case "xmRemoveCanonical":
            return base as XmRemoveCanonicalConfig
        case "l2psSettlement":
            return base as L2psSettlementConfig
        case "l2psGate":
            return base as L2psGateConfig
        case "tlsnDisabled":
            return validateTlsnDisabledEntry(base, entry)
        case "storageFeeSettlement":
            return base as StorageFeeSettlementConfig
        case "referenceBlockRoom10":
            return base as ReferenceBlockRoom10Config
        case "executedTxsOnly":
            return base as ExecutedTxsOnlyConfig
        case "tlsnVerified":
            return validateTlsnVerifiedEntry(base, entry)
        case "keylessWeb2Identity":
            return base as KeylessWeb2IdentityConfig
        case "peerlistFloor":
            return base as PeerlistFloorConfig
        case "zkProofBudget":
            return base as ZkProofBudgetConfig
        case "zkEnrollmentBinding":
            return base as ZkEnrollmentBindingConfig
        case "releasedTxSet":
            return base as ReleasedTxSetConfig
        case "identityQuorum":
            return base as IdentityQuorumConfig
        case "l2psSettlementBinding":
            return base as L2psSettlementBindingConfig
        case "secretaryPassOver":
            return base as SecretaryPassOverConfig
        case "ed25519SmallOrderRefusal":
            return base as Ed25519SmallOrderRefusalConfig
        case "tlsnProofBudget":
            return base as TlsnProofBudgetConfig
        case "zkCanonicalSignals":
            return base as ZkCanonicalSignalsConfig
        case "feePayerBinding":
            return base as FeePayerBindingConfig
        case "txShapeBinding":
            return base as TxShapeBindingConfig
        case "committeeEvidence":
            return base as CommitteeEvidenceConfig
        case "storageMetadataCap":
            return base as StorageMetadataCapConfig
        case "storageAclCap":
            return base as StorageAclCapConfig
        case "uniformTxFee":
            return base as UniformTxFeeConfig
        case "mempoolBalanceCheck":
            return base as MempoolBalanceCheckConfig
        case "seatHolderChallenge":
            return base as SeatHolderChallengeConfig
        case "l2psSubnetCap":
            return base as L2psSubnetCapConfig
        case "canonicalTxAmounts":
            return base as CanonicalTxAmountsConfig
        case "phaseReplySigning":
            return base as PhaseReplySigningConfig
        case "l2psBatchSeats":
            return base as L2psBatchSeatsConfig
        case "telegramBotKeys":
            return validateTelegramBotKeysEntry(base, entry)
        case "tlsnRefusalAccounting":
            return base
        default: {
            const _exhaustive: never = name
            void _exhaustive
            throw new ForkConfigValidationError(
                `[FORKS] Unhandled fork name in validator: ${String(name)}`,
            )
        }
    }
}

/**
 * Validate the gasFeeSeparation payload.
 *
 * Required field beyond the base:
 *  - `treasuryAddress`: string matching `ADDRESS_HEX_PATTERN`
 *    (lowercase, `0x` + 64 hex digits = 66 chars). Mixed-case is
 *    rejected (PR #778 G-1/G-4 lesson, myc#6).
 *
 * Additional safety:
 *  - If `activationHeight !== null` (i.e. the fork is scheduled), the
 *    treasury address MUST NOT be the placeholder zero address.
 *    Sealing genesis with the placeholder is the most likely operator
 *    mistake — fees would be routed into the burn address and burn it
 *    twice. Fail-closed at boot rather than at activation block.
 */
function validateGasFeeSeparationEntry(
    base: BaseForkConfig,
    entry: Record<string, unknown>,
): GasFeeSeparationConfig {
    const ta = entry.treasuryAddress
    if (typeof ta !== "string") {
        throw new ForkConfigValidationError(
            `[FORKS] Genesis fork "gasFeeSeparation".treasuryAddress must be a string, got: ${typeof ta}`,
        )
    }
    if (!ADDRESS_HEX_PATTERN.test(ta)) {
        throw new ForkConfigValidationError(
            `[FORKS] Genesis fork "gasFeeSeparation".treasuryAddress must match ${ADDRESS_HEX_PATTERN.source} (lowercase 0x + 64 hex chars), got: ${JSON.stringify(ta)}`,
        )
    }
    if (
        base.activationHeight !== null &&
        ta === GAS_FEE_SEPARATION_BURN_ADDRESS
    ) {
        throw new ForkConfigValidationError(
            `[FORKS] Genesis fork "gasFeeSeparation".treasuryAddress is the placeholder zero address but activationHeight=${base.activationHeight}. Replace the placeholder with the real treasury address before sealing genesis.`,
        )
    }
    return {
        activationHeight: base.activationHeight,
        description: base.description,
        treasuryAddress: ta,
    }
}

/**
 * Validate the telegramBotKeys payload (rules in `telegramBotKeysPayload.ts`):
 * every node must hold the same bot keys, or one links a Telegram account
 * that another refuses.
 */
function validateTelegramBotKeysEntry(
    base: BaseForkConfig,
    entry: Record<string, unknown>,
): TelegramBotKeysConfig {
    const problems = telegramBotKeysProblems(entry)
    if (problems.length > 0) {
        throw new ForkConfigValidationError(
            `[FORKS] Genesis fork "telegramBotKeys" is invalid: ${problems.join("; ")}`,
        )
    }
    return {
        activationHeight: base.activationHeight,
        description: base.description,
        ...(Object.hasOwn(entry, "bots") ? telegramBotKeysParamsOf(entry) : {}),
    }
}

/**
 * Validate the tlsnVerified payload (rules in `tlsnVerifiedPayload.ts`). A
 * scheduled entry must carry the notary keys and verifier pin every validator
 * checks presentations against; a node that booted without them would accept
 * or refuse identity links differently from its peers.
 */
function validateTlsnVerifiedEntry(
    base: BaseForkConfig,
    entry: Record<string, unknown>,
): TlsnVerifiedConfig {
    const problems = tlsnVerifiedProblems(entry, base.activationHeight !== null)
    if (problems.length > 0) {
        throw new ForkConfigValidationError(
            `[FORKS] Genesis fork "tlsnVerified" is invalid: ${problems.join("; ")}`,
        )
    }
    const hasPayload = Object.hasOwn(entry, "notaryKeys")
    return {
        activationHeight: base.activationHeight,
        description: base.description,
        ...(hasPayload ? tlsnVerifiedParamsOf(entry) : {}),
    }
}

/**
 * Validate the optional `reenableAt` of tlsnDisabled: the block height from
 * which TLSNotary is accepted again. It needs a scheduled kill switch and must
 * be at least its activation height + 2: the switch at H first refuses block
 * H + 1, so a lower value would refuse no block. Absent or null, the switch
 * stays on, as before; the field is kept only when set, so the schedule digest
 * of an entry without it is unchanged.
 */
function validateTlsnDisabledEntry(
    base: BaseForkConfig,
    entry: Record<string, unknown>,
): TlsnDisabledConfig {
    const reenableAt = entry.reenableAt
    if (reenableAt === undefined || reenableAt === null) return base
    if (
        base.activationHeight === null ||
        !Number.isSafeInteger(reenableAt) ||
        (reenableAt as number) <= base.activationHeight + 1
    ) {
        throw new ForkConfigValidationError(
            "[FORKS] Genesis fork \"tlsnDisabled\".reenableAt must be an integer block height of at least a scheduled " +
                `activationHeight (${JSON.stringify(base.activationHeight)}) + 2, as a lower one would refuse no block, ` +
                `got: ${JSON.stringify(reenableAt)}`,
        )
    }
    return { ...base, reenableAt: reenableAt as number }
}
