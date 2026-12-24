/**
 * Launch go/no-go check.
 *
 * Probes every launch validator and decides GO only when at least q
 * members of the first block's bound committee (q = 2/3 + 1 of shardSize,
 * the block quorum) are online on the agreed genesis block and release
 * commit, no operator or cloud provider holds more launch validators than
 * the committee can lose (shardSize - q) or more than a third of the votes,
 * the genesis schedules the mainnet forks at block 0 and declares every fork
 * this build knows, its chain id is no other network's and not a reserved
 * one (REFUSED_MAINNET_CHAIN_IDS), its shardSize is
 * the launch one, and no launch validator is a pinned committee identity.
 * Validators are seated by NFT from block 0 (nftValidatorGating): every
 * genesis validator names an allowlisted mint, its wallet and a proof that
 * checks out on Solana, and the build pins its allowlist digest.
 * With a genesis file, every validator must also report that file's genesis
 * data hash and fork schedule digest, and the mainnet forks as active, and
 * the agreed block hash must be the block 0 that file builds. A validator
 * counts only after its endpoint signs a fresh nonce with the validator's
 * key (the node's own hello handshake); what /info claims is never enough.
 * See docs/runbooks/launch-go-no-go.md.
 *
 *   bun scripts/launch-go-no-go.ts --genesis data/genesis.json \
 *       --operators operators.json --snapshot data/snapshot --bots mainnet/bots.json \
 *       --genesis-hash BLOCK_HASH --commit SHA --expected-treasury ADDRESS \
 *       --expected-notary-keys ID:HEX[,ID:HEX...] \
 *       [--peerlist demos_peerlist.json] [--rpc URL[,URL...]] [--json]
 *
 * operators.json maps each validator identity to { owner, operator,
 * provider, region }; owner is required on the mainnet chain id. Before any
 * validator is up, --plan checks the genesis file, that table and the
 * reviewed bot inventory. It contacts no node; its one network read is
 * Solana, for the NFT proofs of the block 0 seats, which nothing reads again
 * once the genesis is sealed:
 *
 *   bun scripts/launch-go-no-go.ts --plan --genesis mainnet/genesis.json \
 *       --snapshot mainnet/snapshot --operators operators.json \
 *       --bots mainnet/bots.json --expected-treasury ADDRESS \
 *       --expected-notary-keys ID:HEX[,ID:HEX...]
 *
 * Exit codes: 0 GO (or every --plan check passed), 1 NO-GO, 2 bad input.
 */

import * as fs from "fs"
import * as os from "os"
import * as path from "path"
import { quorumThreshold } from "src/libs/consensus/v2/quorum"
import { drawBoundCommittee } from "src/libs/consensus/v2/routines/getShard"
import { compareIdentities } from "src/libs/consensus/v2/routines/peerlistMerge"
import Hashing from "src/libs/crypto/hashing"
import {
    DEFAULT_FORK_CONFIG,
    NON_MAINNET_CHAIN_IDS,
    type ForkName,
} from "src/forks/forkConfig"
import { treasuryAddressProblem } from "src/forks/treasuryAddress"
import { notaryKeyProblems, tlsnVerifiedProblems } from "src/forks/tlsnVerifiedPayload"
import { telegramBotKeysProblems } from "src/forks/telegramBotKeysPayload"
import { PINNED_SHARD_IDENTITIES } from "src/utilities/constants"
import { botAllowlistReasons } from "./launch-bot-allowlist"
import type { ForkStateEntry } from "src/libs/blockchain/genesis/verifySnapshot"
import { seededNftReasons, verifySeededNfts, type SeededValidatorNft } from "src/features/staking/seedNft"
import { NFT_ALLOWLIST_PATH, NFT_ALLOWLIST_SHA256, parseAllowlist } from "src/features/staking/nftAllowlist"
import {
    type BlockZeroValidators,
    type ValidatorRow,
    activeAtBlockZero,
    launchIdentities,
    readBlockZeroValidators,
} from "./launch-validator-set"

export interface OperatorEntry {
    operator: string
    provider: string
    /**
     * The beneficial owner: whoever holds the node and can direct its key,
     * whichever operator runs it. Required on the mainnet chain id, since
     * one buyer can spread its nodes over several operators and providers.
     */
    owner?: string
    /** Cloud region or data centre; required by the launch table check (--plan). */
    region?: string
}

export interface ValidatorProbe {
    /** Launch identity this probe was made for (from the genesis), or the one /info reported. */
    identity: string
    url: string
    reachable: boolean
    /** Identity the endpoint reports in /info. */
    reportedIdentity?: string | null
    genesisHash?: string | null
    /** hashGenesisData of the node's stored block 0 (getGenesisDataHash): what EXPECTED_GENESIS_HASH pins. */
    genesisDataHash?: string | null
    /** forkScheduleDigest the node reports in getNetworkInfo. */
    scheduleDigest?: string | null
    /** Forks getNetworkInfo reports as activated. */
    activeForks?: string[] | null
    head?: number | null
    commit?: string | null
    /** getNetworkInfo nodeVersion.dirty: the build had uncommitted changes. */
    dirty?: boolean | null
    version?: string | null
    /**
     * Outcome of the signed-nonce challenge: "verified" only when the
     * endpoint signed our fresh nonce with this identity's key.
     */
    identityProof?: IdentityProof | null
    error?: string | null
}

export type IdentityProof = "verified" | "unsigned" | "invalid" | "failed"

export interface GoNoGoInput {
    shardSize: number
    launchValidators: string[]
    probes: ValidatorProbe[]
    operators: Record<string, unknown> | null
    /** The agreed block 0 hash (what /genesisBlock serves); GO needs it. */
    expectedGenesisHash?: string | null
    /** The launch genesis data hash; a validator that reports another one does not count. */
    expectedGenesisDataHash?: string | null
    /** The launch fork schedule digest; a validator that reports another one does not count. */
    expectedScheduleDigest?: string | null
    /** Forks every counted validator must report as activated. */
    requiredForks?: readonly string[] | null
    /** The agreed release commit, a full or short SHA; GO needs it. */
    expectedCommit?: string | null
    /**
     * Bound committee of block 1 (see firstCommittee). Without it only a
     * launch set no larger than shardSize can be checked, since then the
     * committee is every launch validator.
     */
    committee?: string[] | null
}

export type ValidatorStatus =
    | "counted"
    | "unreachable"
    | "wrong-identity"
    | "unproven-identity"
    | "no-genesis"
    | "other-genesis"
    | "other-genesis-data"
    | "other-schedule"
    | "forks-inactive"
    | "other-commit"
    | "not-probed"

export interface GoNoGoDecision {
    go: boolean
    quorum: number
    launchCount: number
    genesisHash: string | null
    counted: string[]
    /** Counted validators that sit in the first committee: the ones GO needs. */
    countedInCommittee: string[]
    committee: string[] | null
    reasons: string[]
    warnings: string[]
    validators: Array<{
        identity: string
        status: ValidatorStatus
        url: string | null
        head: number | null
        commit: string | null
        operator: string | null
        provider: string | null
        inCommittee: boolean | null
    }>
    operatorCounts: Record<string, number>
    providerCounts: Record<string, number>
    /** Launch validators per beneficial owner, for the entries that name one. */
    ownerCounts: Record<string, number>
    regionCounts: Record<string, number>
    /** Most validators a single provider may hold, and the bound owner and operator warnings use: the committee seats q can spare. */
    groupCap: number
}

/**
 * Forks a mainnet genesis must switch on at block 0. osDenomination and
 * nonceEnforcement are on by default, but a default can change between
 * releases while the genesis cannot, so they are written out.
 * docs/mainnet/genesis.template.json, testing/genesis-acceptance/run.sh and
 * fixtures.py carry the same list; a test keeps them equal.
 */
export const MAINNET_FORKS: readonly ForkName[] = [
    "osDenomination",
    "nonceEnforcement",
    "signatureDomain",
    "editBinding",
    "nonceIntegrity",
    "quorumParity",
    "committeeBinding",
    "commitLock",
    "finalityProofs",
    "identityCarryover",
    "stakeApplyChecks",
    "txTypeAllowList",
    "instantMessagingBinding",
    "genesisTxBinding",
    "nativeSendBinding",
    "feeBinding",
    "blockCaps",
    "unpinnedCommittee",
    "telegramSenderBinding",
    "xmRemoveCanonical",
    "tokenStakingGate",
    "tokenStaking",
    "nftValidatorGating",
    "gasFeeSeparation",
    "web2ProofBinding",
    "tlsnProofEnforcement",
    "xmProofBinding",
    "storageFeeSettlement",
    "referenceBlockRoom10",
    "executedTxsOnly",
    "l2psSettlement",
    "tlsnVerified",
    "keylessWeb2Identity",
    "peerlistFloor",
    "zkProofBudget",
    "zkEnrollmentBinding",
    "releasedTxSet",
    "identityQuorum",
    "l2psSettlementBinding",
    "secretaryPassOver",
    "ed25519SmallOrderRefusal",
    "tlsnProofBudget",
    "zkCanonicalSignals",
    "feePayerBinding",
    "txShapeBinding",
    "committeeEvidence",
    "storageMetadataCap",
    "uniformTxFee",
    "mempoolBalanceCheck",
    "seatHolderChallenge",
    "l2psSubnetCap",
    "canonicalTxAmounts",
    "phaseReplySigning",
    "l2psBatchSeats",
    "telegramBotKeys",
    "storageAclCap",
    "tlsnRefusalAccounting",
]

/**
 * Forks a mainnet genesis must leave unscheduled: the launch decision is
 * that they are switched on later, at a height agreed on the running chain.
 * l2psGate and tlsnDisabled are the L2PS and TLSNotary kill switches: both
 * features run from block 0 and a switch is scheduled only if its feature
 * has to be stopped.
 */
export const LAUNCH_DORMANT_FORKS: readonly ForkName[] = [
    "atomicWork",
    "canonicalSigners",
    "networkGovernance",
    "l2psGate",
    "tlsnDisabled",
]

/**
 * Every fork this build knows. A mainnet genesis declares each one, with a
 * height or null: a missing entry takes the code default, which a later
 * build may change, and which nobody agreed to at launch.
 */
export const KNOWN_FORKS = Object.keys(DEFAULT_FORK_CONFIG) as ForkName[]

/** The committee size the launch was rehearsed and drilled with (mainnet-launch#3). */
export const LAUNCH_SHARD_SIZE = 10

export { NON_MAINNET_CHAIN_IDS }

/** The chain id the owners decided for mainnet; the template carries it. */
export const MAINNET_CHAIN_ID = 8587492

/**
 * Chain ids a mainnet genesis may not use, besides the testnet's and the
 * devnets'. Signatures bind to the chain id, so a transaction signed on a
 * network with one of these ids would be valid on mainnet. The node does not
 * treat them as test networks, so they are not in NON_MAINNET_CHAIN_IDS.
 */
export const RESERVED_CHAIN_IDS: Readonly<Record<number, string>> = {
    0: "the id an unset or zeroed field reads as",
    31337: "the default of the fork rehearsal networks and of local EVM development chains",
}

/** Every chain id go/no-go and the plan check refuse for a mainnet genesis. */
export const REFUSED_MAINNET_CHAIN_IDS: readonly number[] = [0, ...NON_MAINNET_CHAIN_IDS, 31337]

const norm = (id: string) => id.trim().toLowerCase()
/** Operator and provider names are free text typed by people. */
const groupName = (name: string) => name.trim().toLowerCase()
/** Genesis hashes compare without case or a 0x prefix. */
export const normHash = (hash: string) => hash.trim().toLowerCase().replace(/^0x/, "")

/**
 * The SHA in a commit as given or as a node reports it, without case, a 0x
 * or a branch prefix. A node reports `<GIT_BRANCH>sha` (a release image
 * carries the tag there: "<v1.0.0-rc.4>e30ee46..."); "stabilisation@e30ee46"
 * is accepted too. What is left after the prefix must be the SHA alone, or
 * the result is null.
 */
export function commitSha(commit: string | null | undefined): string | null {
    if (typeof commit !== "string") return null
    const rest = commit
        .trim()
        .toLowerCase()
        .replace(/^<[^>]*>/, "")
        .replace(/^[^@]*@/, "")
    const match = /^(?:0x)?([0-9a-f]{7,40})$/.exec(rest)
    return match ? match[1] : null
}

/** A short SHA matches the full one it abbreviates, in either direction. */
export function sameCommit(reported: string | null | undefined, expected: string | null | undefined): boolean {
    const a = commitSha(reported)
    const b = commitSha(expected)
    return a !== null && b !== null && (a.startsWith(b) || b.startsWith(a))
}

function isOperatorEntry(entry: unknown): entry is OperatorEntry {
    if (entry === null || typeof entry !== "object") return false
    const { operator, provider } = entry as Record<string, unknown>
    return (
        typeof operator === "string" &&
        operator.trim().length > 0 &&
        typeof provider === "string" &&
        provider.trim().length > 0
    )
}

export interface ValidatorTable {
    /** Normalised entries of the launch validators that have a complete one. */
    entries: Map<string, OperatorEntry>
    reasons: string[]
    /** Launch validators whose entry has no region: a NO-GO only for the --plan check. */
    missingRegion: string[]
    /** Launch validators whose entry names no owner: a warning on the mainnet chain id (missingOwnerWarnings). */
    missingOwner: string[]
    /** Owner and operator counts above the committee cap or a third of the votes: warnings, never NO-GO. */
    concentration: string[]
    /** The region share reasons, also listed in reasons. */
    regionReasons: string[]
    warnings: string[]
    operatorCounts: Record<string, number>
    providerCounts: Record<string, number>
    ownerCounts: Record<string, number>
    regionCounts: Record<string, number>
    /** Most validators a single provider may hold, and the bound owner and operator warnings use: the committee seats q can spare. */
    groupCap: number
    /** Seats of the first committee: min(launch validators, shardSize). */
    committeeSeats: number
}

/**
 * The launch validator table rules: every launch validator has an operator
 * and a provider, no provider runs more than the committee can lose with q
 * still signing or holds more than a third of the votes, and no region holds
 * a third of the launch validators. Owners and operators may run as many
 * validators as they hold seats for; above the same bounds they are
 * reported in concentration and warnings, not refused.
 */
export function validatorTable(
    launchIds: string[],
    operatorsMap: Record<string, unknown> | null,
    shardSize: number,
): ValidatorTable {
    const launch = [...new Set(launchIds.map(norm))]
    const quorum = quorumThreshold(shardSize)
    const reasons: string[] = []
    const warnings: string[] = []
    const entries = new Map<string, OperatorEntry>()
    const incomplete = new Set<string>()
    for (const [id, entry] of Object.entries(operatorsMap ?? {})) {
        if (isOperatorEntry(entry)) {
            const region = typeof entry.region === "string" && entry.region.trim() ? entry.region.trim() : undefined
            const owner = typeof entry.owner === "string" && entry.owner.trim() ? groupName(entry.owner) : undefined
            entries.set(norm(id), {
                operator: groupName(entry.operator),
                provider: groupName(entry.provider),
                region,
                ...(owner === undefined ? {} : { owner }),
            })
        } else {
            incomplete.add(norm(id))
        }
    }

    // The committee seats that can go dark with q still signing. The cap is
    // on the launch set: which of a group's validators the draw seats is
    // unknown until the genesis hash is, so all of them may be
    const committeeSeats = Math.min(launch.length, shardSize)
    const groupCap = Math.max(0, committeeSeats - quorum)
    const unmapped = launch.filter(id => !entries.has(id) && !incomplete.has(id))
    const badEntries = launch.filter(id => incomplete.has(id))
    if (operatorsMap === null) {
        reasons.push("no operator/provider map given; the provider cap cannot be checked")
    } else {
        if (unmapped.length > 0) {
            reasons.push(`${unmapped.length} launch validators have no operator/provider entry: ${unmapped.join(", ")}`)
        }
        if (badEntries.length > 0) {
            reasons.push(
                `${badEntries.length} launch validators have an incomplete entry (operator and provider must be ` +
                    `non-empty strings): ${badEntries.join(", ")}`,
            )
        }
    }
    const missingRegion = launch.filter(id => entries.has(id) && entries.get(id).region === undefined)
    if (operatorsMap !== null && missingRegion.length > 0) {
        warnings.push(`${missingRegion.length} launch validators have no region in the operator map: ${missingRegion.join(", ")}`)
    }
    const missingOwner = launch.filter(id => entries.has(id) && entries.get(id).owner === undefined)
    const operatorCounts = countBy(launch, id => entries.get(id)?.operator ?? null)
    const providerCounts = countBy(launch, id => entries.get(id)?.provider ?? null)
    // An entry without an owner is left out rather than counted under its
    // operator: its operator count is still reported, and on mainnet the
    // missing owner is a warning of its own
    const ownerCounts = countBy(launch, id => entries.get(id)?.owner ?? null)
    const regionCounts = countBy(launch, id => {
        const region = entries.get(id)?.region
        return region === undefined ? null : groupName(region)
    })
    // A provider is infrastructure many parties share, one outage from a stall,
    // so it stays capped. Owners and operators are parties, and the network
    // lets a party run as many validators as it holds seats for: a committee
    // it fills can stall or censor while it holds the seats, and that is the
    // accepted risk, so their counts are reported instead of refused
    const concentration: string[] = []
    for (const [kind, counts] of [
        ["operator", operatorCounts],
        ["provider", providerCounts],
        ["owner", ownerCounts],
    ] as const) {
        const out = kind === "provider" ? reasons : concentration
        for (const [name, n] of Object.entries(counts)) {
            if (n > groupCap) {
                out.push(
                    kind === "provider"
                        ? `${kind} ${name} runs ${n} of ${launch.length} launch validators; the cap is ${groupCap} ` +
                              `(shardSize ${shardSize} - quorum ${quorum})`
                        : `${kind} ${name} runs ${n} of ${launch.length} launch validators, more than the ${groupCap} ` +
                              `seats a committee can lose (shardSize ${shardSize} - quorum ${quorum})`,
                )
            }
            // One validator, one vote (quorumThreshold counts signatures). The
            // cap above already implies this; it is checked on its own so a
            // change to either rule cannot loosen the other
            const seats = Math.min(n, committeeSeats)
            if (committeeSeats > 0 && seats * 3 > committeeSeats) {
                out.push(
                    `${kind} ${name} can hold ${seats} of the ${committeeSeats} first-committee votes, ` +
                        "more than a third of the voting power",
                )
            }
        }
    }
    // A region is not one party, so it is not held to the committee cap; a
    // third of the set in one region is still one outage from a stall
    const regionReasons: string[] = []
    for (const [name, n] of Object.entries(regionCounts)) {
        if (launch.length > 0 && n * 3 >= launch.length) {
            regionReasons.push(`region ${name} hosts ${n} of ${launch.length} launch validators, a third or more of the set`)
        }
    }
    reasons.push(...regionReasons)
    warnings.push(...concentration)
    return {
        entries,
        reasons,
        missingRegion,
        missingOwner,
        concentration,
        regionReasons,
        warnings,
        operatorCounts,
        providerCounts,
        ownerCounts,
        regionCounts,
        groupCap,
        committeeSeats,
    }
}

/** Whether a genesis is held to the mainnet rules: any chain id but the testnet's and the devnets'. */
function onMainnetChainId(genesis: { properties?: unknown } | null): boolean {
    if (!genesis) return false
    const chainId = ((genesis.properties ?? {}) as Record<string, unknown>).id
    return !(typeof chainId === "number" && NON_MAINNET_CHAIN_IDS.includes(chainId))
}

/**
 * Warnings for launch validators whose table entry names no beneficial
 * owner, on the mainnet chain id. The operator column alone cannot show one
 * buyer behind several operators, so their concentration goes unreported.
 */
export function missingOwnerWarnings(genesis: { properties?: unknown } | null, table: ValidatorTable): string[] {
    if (!onMainnetChainId(genesis) || table.missingOwner.length === 0) return []
    return [
        `${table.missingOwner.length} launch validators have no owner in the operator map, so their owner ` +
            `concentration cannot be reported: ${table.missingOwner.join(", ")}`,
    ]
}

/**
 * One owner, operator, provider or region holding a third or more of block
 * 0's stake. Stake weighs no consensus vote, but it weighs the governance
 * tally once networkGovernance is on, where more than a third is a veto and
 * two thirds pass a proposal alone. A provider or region share is a NO-GO
 * reason; an owner or operator share is concentration, reported as a
 * warning, since a party may hold as many seats as it buys.
 */
export function stakeShare(
    rows: ValidatorRow[],
    entries: Map<string, OperatorEntry>,
): { reasons: string[]; concentration: string[] } {
    const reasons: string[] = []
    const concentration: string[] = []
    const stakeOf = new Map<string, bigint>()
    for (const row of activeAtBlockZero(rows)) {
        const id = norm(String(row.address))
        const raw = (row as Record<string, unknown>).staked_amount
        if (raw === undefined || raw === null) {
            stakeOf.set(id, 0n)
        } else if (typeof raw === "string" && /^\d+$/.test(raw.trim())) {
            stakeOf.set(id, BigInt(raw.trim()))
        } else {
            reasons.push(`launch validator ${id} has staked_amount ${JSON.stringify(raw)}, not a decimal integer`)
        }
    }
    if (reasons.length > 0) return { reasons, concentration }
    const total = [...stakeOf.values()].reduce((a, b) => a + b, 0n)
    if (total === 0n) return { reasons, concentration }
    const dimensions: Array<[string, (e: OperatorEntry) => string | undefined]> = [
        ["owner", e => e.owner],
        ["operator", e => e.operator],
        ["provider", e => e.provider],
        ["region", e => (e.region === undefined ? undefined : groupName(e.region))],
    ]
    for (const [kind, key] of dimensions) {
        const sums = new Map<string, bigint>()
        for (const [id, stake] of stakeOf) {
            const entry = entries.get(id)
            const name = entry ? key(entry) : undefined
            if (name === undefined) continue
            sums.set(name, (sums.get(name) ?? 0n) + stake)
        }
        for (const [name, sum] of sums) {
            if (sum * 3n >= total) {
                const percent = Number((sum * 10000n) / total) / 100
                const out = kind === "owner" || kind === "operator" ? concentration : reasons
                out.push(`${kind} ${name} holds ${sum} of the ${total} block 0 stake (${percent}%), a third or more`)
            }
        }
    }
    return { reasons, concentration }
}

/**
 * Seed of block 1's committee: the common validator seed of block 0,
 * where the last-three-blocks window holds block 0 alone.
 */
export function firstCommitteeSeed(genesisHash: string): string {
    return Hashing.sha256(`${genesisHash}:0|genesis:${genesisHash}`)
}

/**
 * Bound committee of block 1, from the genesis file and the genesis block
 * hash. Block 0 commits no peerlist, so the pool is the staked set at
 * block 0 (status "2", valid at 0), ordered as the node orders it, and the
 * draw is the node's own.
 */
export function firstCommittee(
    validators: ValidatorRow[],
    genesisHash: string,
    shardSize: number,
    pins: readonly string[] = PINNED_SHARD_IDENTITIES,
): string[] {
    const pool = [...new Set(activeAtBlockZero(validators).map(v => String(v.address)))].sort(compareIdentities)
    return drawBoundCommittee(firstCommitteeSeed(normHash(genesisHash)), pool, shardSize, pins).map(norm)
}

/**
 * The pins the node applies to block 1's committee under the genesis fork
 * schedule (pinnedShardIdentities(1)): none once `unpinnedCommittee` is
 * active at block 1. A missing entry is dormant, as the node hydrates it.
 */
export function firstCommitteePins(genesis: { forks?: unknown } | null): readonly string[] {
    const forks = (genesis?.forks ?? {}) as Record<string, { activationHeight?: unknown } | null | undefined>
    const height = forks.unpinnedCommittee?.activationHeight
    return typeof height === "number" && height <= 1 ? [] : PINNED_SHARD_IDENTITIES
}

function countBy(ids: string[], key: (id: string) => string | null): Record<string, number> {
    // Names come from operator input: a plain object would read "constructor"
    // or "__proto__" as inherited members and miscount them
    const counts: Record<string, number> = Object.create(null)
    for (const id of ids) {
        const k = key(id)
        if (k === null) continue
        counts[k] = (counts[k] ?? 0) + 1
    }
    return counts
}

/**
 * The go/no-go rule as a pure function of the probes, so it can be tested
 * without a network.
 */
export function decideGoNoGo(input: GoNoGoInput): GoNoGoDecision {
    const quorum = quorumThreshold(input.shardSize)
    const launch = [...new Set(input.launchValidators.map(norm))]
    const reasons: string[] = []
    const warnings: string[] = []

    const table = validatorTable(launch, input.operators, input.shardSize)
    const operators = table.entries
    const probeOf = new Map<string, ValidatorProbe>()
    for (const probe of input.probes) {
        probeOf.set(norm(probe.identity), probe)
    }

    // Proven identities only, grouped by the genesis they report
    const online = launch.filter(id => {
        const p = probeOf.get(id)
        return (
            p?.reachable === true &&
            p.identityProof === "verified" &&
            typeof p.genesisHash === "string" &&
            p.genesisHash.length > 0
        )
    })
    const byGenesis = countBy(online, id => normHash(probeOf.get(id).genesisHash))
    let genesisHash: string | null = input.expectedGenesisHash ? normHash(input.expectedGenesisHash) : null
    if (genesisHash === null) {
        // A majority is not agreement: validators that all booted the wrong
        // file agree with each other
        reasons.push(
            "no --genesis-hash given: pass the agreed block 0 hash (the genesis block hash scripts/genesis-hash.ts " +
                "prints); the hash most validators report is shown below for diagnosis only",
        )
        // Without an expected hash, the one most validators report; a tie
        // has no answer, so nothing is counted
        const ranked = Object.entries(byGenesis).sort((a, b) => b[1] - a[1])
        if (ranked.length > 0 && (ranked.length === 1 || ranked[0][1] > ranked[1][1])) {
            genesisHash = ranked[0][0]
        } else if (ranked.length > 1) {
            reasons.push(
                `validators split evenly between genesis hashes ${ranked.map(([h, n]) => `${h} (${n})`).join(", ")}`,
            )
        }
    }
    if (Object.keys(byGenesis).length > 1) {
        warnings.push(
            `validators report ${Object.keys(byGenesis).length} different genesis hashes: ` +
                Object.entries(byGenesis)
                    .map(([h, n]) => `${h} (${n})`)
                    .join(", "),
        )
    }

    const statusOf = (id: string): ValidatorStatus => {
        const p = probeOf.get(id)
        if (!p) return "not-probed"
        if (!p.reachable) return "unreachable"
        if (p.identityProof !== "verified") {
            // An unsigned claim never counts, whatever /info says
            if (typeof p.reportedIdentity === "string" && norm(p.reportedIdentity) !== id) {
                return "wrong-identity"
            }
            return "unproven-identity"
        }
        if (typeof p.genesisHash !== "string" || p.genesisHash.length === 0) return "no-genesis"
        if (genesisHash === null || normHash(p.genesisHash) !== genesisHash) return "other-genesis"
        // A node on an older build reports neither value; it cannot show it runs the launch genesis
        if (
            input.expectedGenesisDataHash &&
            normHash(p.genesisDataHash ?? "") !== normHash(input.expectedGenesisDataHash)
        ) {
            return "other-genesis-data"
        }
        if (input.expectedScheduleDigest && p.scheduleDigest !== input.expectedScheduleDigest) {
            return "other-schedule"
        }
        if (input.requiredForks?.some(name => !(p.activeForks ?? []).includes(name))) {
            return "forks-inactive"
        }
        // A dirty build is not the release commit, whatever SHA it names
        if (input.expectedCommit && (!sameCommit(p.commit, input.expectedCommit) || p.dirty === true)) {
            return "other-commit"
        }
        return "counted"
    }

    // With no more launch validators than shardSize the committee is all of them
    let committee: string[] | null = input.committee ? input.committee.map(norm) : null
    if (committee === null && launch.length <= input.shardSize) committee = launch
    const inCommittee = new Set(committee ?? [])

    const validators = launch.map(id => {
        const p = probeOf.get(id)
        const op = operators.get(id)
        return {
            identity: id,
            status: statusOf(id),
            url: p?.url ?? null,
            head: p?.head ?? null,
            commit: p?.commit ?? null,
            operator: op?.operator ?? null,
            provider: op?.provider ?? null,
            inCommittee: committee === null ? null : inCommittee.has(id),
        }
    })
    const counted = validators.filter(v => v.status === "counted").map(v => v.identity)

    // A launch validator that proved its key but runs other rules would abstain or
    // split at launch: the operators fix it before the chain starts
    for (const v of validators) {
        const p = probeOf.get(v.identity)
        if (v.status === "other-genesis" && genesisHash !== null) {
            reasons.push(
                `${v.identity} runs genesis block ${p?.genesisHash ?? "(not reported)"}, ` +
                    `the launch genesis block is ${genesisHash}`,
            )
        } else if (v.status === "other-genesis-data") {
            reasons.push(
                `${v.identity} runs genesis data ${p?.genesisDataHash ?? "(not reported)"}, ` +
                    `the launch genesis is ${normHash(input.expectedGenesisDataHash ?? "")}`,
            )
        } else if (v.status === "other-schedule") {
            reasons.push(
                `${v.identity} runs fork schedule ${p?.scheduleDigest ?? "(not reported)"}, ` +
                    `the launch schedule is ${input.expectedScheduleDigest}`,
            )
        } else if (v.status === "forks-inactive") {
            const missing = (input.requiredForks ?? []).filter(f => !(p?.activeForks ?? []).includes(f))
            reasons.push(`${v.identity} does not report these forks as active: ${missing.join(", ")}`)
        } else if (v.status === "other-commit") {
            reasons.push(
                p?.dirty === true && sameCommit(p.commit, input.expectedCommit)
                    ? `${v.identity} runs a dirty build of ${p.commit} (uncommitted changes), ` +
                          `not the launch commit ${input.expectedCommit}; a bare-metal node points ` +
                          `DEMOS_GENESIS_FILE and DEMOS_SNAPSHOT_DIR at the published files instead of copying them into data/`
                    : `${v.identity} runs commit ${p?.commit ?? "(not reported)"}, ` +
                          `the launch commit is ${input.expectedCommit}`,
            )
        }
    }
    if (
        genesisHash !== null &&
        input.expectedGenesisDataHash &&
        genesisHash === normHash(input.expectedGenesisDataHash)
    ) {
        reasons.push(
            `--genesis-hash ${genesisHash} is the genesis data hash; validators serve the block 0 hash, ` +
                "which scripts/genesis-hash.ts prints as the genesis block hash",
        )
    }
    const countedInCommittee = counted.filter(id => inCommittee.has(id))

    if (launch.length === 0) {
        reasons.push("no launch validators")
    }
    if (committee === null) {
        reasons.push(
            `the first committee is unknown (it needs the genesis file and an agreed genesis hash), ` +
                `and with ${launch.length} launch validators above shardSize ${input.shardSize} ` +
                "online launch validators do not show the chain can start",
        )
    } else {
        const outside = committee.filter(id => !launch.includes(id))
        if (outside.length > 0) {
            warnings.push(`${outside.length} first-committee members are not launch validators: ${outside.join(", ")}`)
        }
        if (countedInCommittee.length < quorum) {
            reasons.push(
                `${countedInCommittee.length} of the ${committee.length} members of the first committee are online ` +
                    `with a proven identity on genesis ${genesisHash ?? "(none agreed)"}` +
                    `${input.expectedCommit ? ` at commit ${input.expectedCommit}` : ""}; ` +
                    `need ${quorum} (2/3 + 1 of shardSize ${input.shardSize})`,
            )
        }
    }

    if (!input.expectedCommit) {
        reasons.push("no --commit given: pass the agreed release commit (a full or short SHA)")
        const commits = new Set(
            validators.filter(v => v.status === "counted").map(v => commitSha(v.commit) ?? String(v.commit)),
        )
        if (commits.size > 1) {
            reasons.push(`counted validators run ${commits.size} different commits: ${[...commits].join(", ")}`)
        }
    }

    reasons.push(...table.reasons)
    warnings.push(...table.warnings)
    const { operatorCounts, providerCounts, ownerCounts, regionCounts, groupCap } = table

    // A pinned identity takes a committee seat on any network whose pool
    // holds it, ahead of the draw
    const pinned = new Set(PINNED_SHARD_IDENTITIES.map(norm))
    for (const id of launch.filter(v => pinned.has(v))) {
        reasons.push(`launch validator is a pinned committee identity: ${id}`)
    }

    return {
        go: reasons.length === 0,
        quorum,
        launchCount: launch.length,
        genesisHash,
        counted,
        countedInCommittee,
        committee,
        reasons,
        warnings,
        validators,
        operatorCounts,
        providerCounts,
        ownerCounts,
        regionCounts,
        groupCap,
    }
}

/**
 * NO-GO reasons for a genesis whose fork block is not mainnet's: a mainnet
 * fork not at block 0, a launch-dormant fork scheduled, a fork this build
 * knows left undeclared, a scheduled gasFeeSeparation without its own
 * treasury, or a scheduled tlsnVerified without real notary keys.
 */
export function mainnetForkReasons(genesis: { forks?: unknown } | null): string[] {
    if (!genesis) {
        return ["no genesis file: its fork schedule and block 0's validator set cannot be checked"]
    }
    const forks = (genesis.forks ?? {}) as Record<string, Record<string, unknown> | undefined>
    const reasons = MAINNET_FORKS.filter(name => forks[name]?.activationHeight !== 0).map(
        name =>
            `fork ${name} is not scheduled at activationHeight 0 in the genesis ` +
            `(found ${JSON.stringify(forks[name]?.activationHeight ?? null)})`,
    )
    for (const name of LAUNCH_DORMANT_FORKS) {
        const height = forks[name]?.activationHeight
        if (height !== null && height !== undefined) {
            reasons.push(
                `fork ${name} is scheduled at ${JSON.stringify(height)} in the genesis; ` +
                    "it stays off at launch (activationHeight null) and is scheduled later on the running chain",
            )
        }
    }
    const undeclared = KNOWN_FORKS.filter(
        name => !Object.hasOwn(forks, name) || forks[name] === null || typeof forks[name] !== "object" ||
            !Object.hasOwn(forks[name], "activationHeight"),
    )
    if (undeclared.length > 0) {
        reasons.push(
            `the genesis does not declare ${undeclared.join(", ")}: give each fork this build knows a height ` +
                "or null, or it takes the code default (see docs/mainnet/genesis.md)",
        )
    }
    reasons.push(...tlsnNotaryReasons(forks.tlsnVerified))
    reasons.push(...telegramBotReasons(forks.telegramBotKeys))
    const gas = forks.gasFeeSeparation
    if (gas?.activationHeight !== null && gas?.activationHeight !== undefined) {
        if (typeof gas.treasuryAddress !== "string") {
            reasons.push("fork gasFeeSeparation is scheduled without a treasuryAddress; the code default would receive the fees")
        } else {
            const problem = treasuryAddressProblem(gas.treasuryAddress)
            if (problem) reasons.push(`fork gasFeeSeparation is scheduled with a treasuryAddress the node refuses: ${problem}`)
        }
    }
    return reasons
}

/**
 * Notary keys of the devnet genesis and of the TLSNotary spike and its test
 * vectors (testing/tlsn-vectors). None comes from the notary key ceremony: their
 * private halves are test material nobody guards, so whoever holds one could
 * attest anything on mainnet.
 */
export const KNOWN_TEST_NOTARY_KEYS: readonly string[] = [
    // testing/devnet/genesis.devnet.json
    "024a6fdca826ecf9f2e89584bdc4cae0d865019aefb625040fe55174507693c15e",
    "030a8177a685c7f3c5aac81689a2e8011284b53843d91dda3113bfac99b9195870",
    // spike-notary-k and the stock notary's ephemeral key in the test vectors
    "031b38ff37bef18876d8196c53461c59f7ac587b239fb88380b4c2af2d3f0feb8e",
    "03371c811e56a2b3472038341ab5a7f4c447504c05003ac0536db236c0c731b9e0",
    // the same two keys from the W1a spike run, which earlier vectors carried
    "03d60e95452b0bef1253df2dc6bbc3c955b0e1511d0ce37a0543d888a6430b580c",
    "0297a6f938678de7b1ed4d1b8b9ce5bdded7e6e5dfe6ef42a08a4d0a6d1a188596",
]

/** The committed sha256 file of the verifier wasm this build ships. */
export const TLSN_VERIFIER_SHA256_FILE = path.join(
    import.meta.dir,
    "../native/tlsn-verify/dist/demos_tlsn_verify.wasm.sha256",
)

/** The sha256 the committed file names, or null when it cannot be read. */
export function committedVerifierSha256(file = TLSN_VERIFIER_SHA256_FILE): string | null {
    try {
        const first = fs.readFileSync(file, "utf8").trim().split(/\s+/)[0]
        return /^[0-9a-f]{64}$/.test(first) ? first : null
    } catch {
        return null
    }
}

/**
 * NO-GO reasons for the telegramBotKeys entry of a mainnet genesis: no bot
 * key, a template FILL, or keys the node refuses. Scheduled without a key,
 * no Telegram account could be linked.
 */
export function telegramBotReasons(entry: Record<string, unknown> | undefined): string[] {
    if (!entry || entry.activationHeight === null || entry.activationHeight === undefined) return []
    const bots = Array.isArray(entry.bots) ? entry.bots : []
    if (bots.length === 0 || bots.some(k => typeof k !== "string" || k.startsWith("FILL"))) {
        return ["fork telegramBotKeys is scheduled with placeholder or unset bot keys; fill bots with the Telegram identity bot's ed25519 public key"]
    }
    const problems = telegramBotKeysProblems(entry)
    return problems.length > 0
        ? [`fork telegramBotKeys is scheduled with a payload the node refuses: ${problems.join("; ")}`]
        : []
}

/**
 * NO-GO reasons for the tlsnVerified entry of a mainnet genesis: unset
 * (template FILL) or malformed notary keys and verifier pin, as the node
 * would refuse them, keys whose private half is test material, and a
 * verifier pin other than the wasm this build ships: every node would then
 * refuse to judge any TLSNotary presentation. The keys come from the notary
 * key ceremony, never from this repository.
 */
export function tlsnNotaryReasons(
    entry: Record<string, unknown> | undefined,
    shippedVerifierSha256: string | null = committedVerifierSha256(),
): string[] {
    if (!entry || entry.activationHeight === null || entry.activationHeight === undefined) return []
    const reasons: string[] = []
    const keys = Array.isArray(entry.notaryKeys) ? entry.notaryKeys : []
    const unset = keys.filter(k => {
        const hex = (k as { hex?: unknown } | null)?.hex
        return typeof hex !== "string" || hex.startsWith("FILL")
    })
    if (keys.length === 0 || unset.length > 0) {
        reasons.push(
            "fork tlsnVerified is scheduled with placeholder or unset notary keys; " +
                "fill notaryKeys with the public keys from the notary key ceremony",
        )
    }
    const problems = tlsnVerifiedProblems(entry, true)
    if (problems.length > 0) {
        reasons.push(`fork tlsnVerified is scheduled with a payload the node refuses: ${problems.join("; ")}`)
    }
    const pin = entry.verifierWasmSha256
    if (typeof pin === "string" && !pin.startsWith("FILL")) {
        if (shippedVerifierSha256 === null) {
            reasons.push(
                "the TLSNotary verifier pin cannot be checked: native/tlsn-verify/dist/demos_tlsn_verify.wasm.sha256 is missing or malformed",
            )
        } else if (pin !== shippedVerifierSha256) {
            reasons.push(
                `fork tlsnVerified pins verifier ${pin}, but this build ships ${shippedVerifierSha256} ` +
                    "(native/tlsn-verify/dist/demos_tlsn_verify.wasm.sha256); no node could judge a TLSNotary presentation",
            )
        }
    }
    const test = keys
        .map(k => (k as { hex?: unknown } | null)?.hex)
        .filter((hex): hex is string => typeof hex === "string" && KNOWN_TEST_NOTARY_KEYS.includes(hex.toLowerCase()))
    if (test.length > 0) {
        reasons.push(
            `fork tlsnVerified lists the test notary key ${test.join(", ")}; ` +
                "it is test material of this repository, so mainnet needs keys from the notary key ceremony",
        )
    }
    return reasons
}

/**
 * NO-GO reasons for a genesis that is not a mainnet launch genesis: its
 * fork block (mainnetForkReasons), a chain id another Demos network uses,
 * a committee size other than the one the launch was drilled with, or,
 * with validators seated by NFT, a seat without a valid NFT field set or a
 * build without its allowlist pin.
 */
export function mainnetGenesisReasons(
    genesis: { forks?: unknown; properties?: unknown; validators?: unknown } | null,
): string[] {
    const reasons = mainnetForkReasons(genesis)
    if (!genesis) return reasons
    const exempt = genesisSeatsNfts(genesis) ? nftExemptEntries(genesis.validators) : []
    if (exempt.length > 0) {
        reasons.push(
            `${exempt.length} genesis validators are nft_exempt (${exempt.join(", ")}); ` +
                "every mainnet seat needs its NFT",
        )
    }
    if (genesisSeatsNfts(genesis)) {
        reasons.push(...nftAllowlistPinReasons(), ...genesisNftFieldReasons(genesis.validators))
    }
    const properties = (genesis.properties ?? {}) as Record<string, unknown>
    const chainId = properties.id
    if (typeof chainId !== "number" || !Number.isInteger(chainId)) {
        reasons.push(`genesis properties.id must be the agreed mainnet chain id, an integer (found ${JSON.stringify(chainId ?? null)})`)
    } else if (NON_MAINNET_CHAIN_IDS.includes(chainId)) {
        reasons.push(
            `genesis properties.id ${chainId} is the chain id of the testnet or a devnet; ` +
                "transactions signed there would be valid on this chain",
        )
    } else if (RESERVED_CHAIN_IDS[chainId] !== undefined) {
        reasons.push(
            `genesis properties.id ${chainId} is reserved, ${RESERVED_CHAIN_IDS[chainId]}; ` +
                "transactions signed there would be valid on this chain",
        )
    }
    if (properties.shardSize !== LAUNCH_SHARD_SIZE) {
        reasons.push(
            `genesis properties.shardSize is ${JSON.stringify(properties.shardSize ?? null)}, ` +
                `the launch committee size is ${LAUNCH_SHARD_SIZE}`,
        )
    }
    // Fields like name and currency pass every other check as any string, and
    // block 0 would publish the template text for good
    const markers = templateMarkers(genesis)
    if (markers.length > 0) {
        reasons.push(`genesis still holds template FILL values at ${markers.join(", ")}`)
    }
    return reasons
}

/** Whether the genesis seats its validators under `nftValidatorGating` (scheduled at block 0). */
function genesisSeatsNfts(genesis: { forks?: unknown } | null): boolean {
    const forks = (genesis?.forks ?? {}) as Record<string, { activationHeight?: unknown } | undefined>
    return forks.nftValidatorGating?.activationHeight === 0
}

/**
 * NO-GO reasons for the allowlist this build ships: every node judges every
 * seat against it at apply, and a node checks the file against the pinned
 * digest only when a pin is set, so a release without one would let each
 * node seat by whatever file it holds.
 */
export function nftAllowlistPinReasons(
    file: string = NFT_ALLOWLIST_PATH,
    pin: string = NFT_ALLOWLIST_SHA256,
): string[] {
    if (!/^[0-9a-f]{64}$/.test(pin)) {
        return [
            `this build pins no NFT allowlist digest (NFT_ALLOWLIST_SHA256 is ${JSON.stringify(pin)}); ` +
                "nodes would seat validators by unpinned allowlist files",
        ]
    }
    try {
        const raw = fs.readFileSync(file, "utf8")
        const own = (JSON.parse(raw) as { sha256?: unknown }).sha256
        parseAllowlist(raw, pin)
        if (own !== pin) {
            return [`the NFT allowlist ${file} names sha256 ${JSON.stringify(own ?? null)}, not the pinned ${pin}`]
        }
    } catch (e) {
        return [`the NFT allowlist ${file} does not load as pinned: ${(e as Error).message}`]
    }
    return []
}

/**
 * NO-GO reasons for genesis validators whose NFT fields a node refuses
 * before it reads Solana: every seat names an allowlisted mint, its owner
 * wallet and a proof transaction, and no mint backs two seats.
 */
export function genesisNftFieldReasons(validators: unknown, label = "genesis.validators"): string[] {
    // A non-list is reported as a FILL value or by the block 0 checks
    if (!Array.isArray(validators)) return []
    try {
        return seededNftReasons(validators as SeededValidatorNft[], label)
    } catch (e) {
        return [`${label} NFTs cannot be checked: ${(e as Error).message}`]
    }
}

/**
 * NO-GO reasons for block 0 seats taken from the snapshot's validators.jsonl
 * without a valid NFT field set, reported before the genesis is sealed. A
 * node refuses the same rows offline on a mainnet chain id; this check also
 * covers a genesis whose chain id would let the node read a row without NFT
 * fields as a seat already judged. Rows from genesis.validators are checked
 * by mainnetGenesisReasons.
 */
export function blockZeroNftReasons(
    genesis: { forks?: unknown } | null,
    blockZero: BlockZeroValidators | null,
): string[] {
    if (!genesisSeatsNfts(genesis) || blockZero?.source !== "snapshot") return []
    return genesisNftFieldReasons(blockZero.rows, "validators.jsonl")
}

/** The rows block 0 seats and the label they are reported under. */
function seededRows(
    genesis: { validators?: unknown },
    blockZero: BlockZeroValidators | null,
): { rows: unknown; label: string } {
    return blockZero?.source === "snapshot"
        ? { rows: blockZero.rows, label: "validators.jsonl" }
        : { rows: genesis.validators, label: "genesis.validators" }
}

/**
 * What a Solana check of the proofs block 0 seats would refuse; nothing
 * when the genesis does not seat its validators under `nftValidatorGating`,
 * or when the offline checks already refuse them without a read.
 */
async function genesisNftProblems(
    genesis: { forks?: unknown; validators?: unknown },
    blockZero: BlockZeroValidators | null,
): Promise<string[]> {
    if (!genesisSeatsNfts(genesis)) return []
    const { rows, label } = seededRows(genesis, blockZero)
    if (!Array.isArray(rows) || genesisNftFieldReasons(rows, label).length > 0) return []
    return verifySeededNfts(rows as SeededValidatorNft[], label)
}

/** The addresses of genesis validator entries seated without an NFT. */
function nftExemptEntries(validators: unknown): string[] {
    if (!Array.isArray(validators)) return []
    return validators
        .filter(v => v && typeof v === "object" && (v as { nft_exempt?: unknown }).nft_exempt === true)
        .map(v => String((v as { address?: unknown }).address ?? "?"))
}

/**
 * NO-GO reasons for a genesis whose treasury is not the one the owners
 * agreed: the treasury shape check accepts any well-formed address, and a
 * wrong one would receive every fee from block 0. On the mainnet chain id the
 * agreed treasury must be given; on the testnet and devnets it is checked
 * only when given.
 */
export function treasuryReasons(
    genesis: { forks?: unknown; properties?: unknown } | null,
    expectedTreasury: string | null | undefined,
): string[] {
    if (!genesis) return []
    const expected = typeof expectedTreasury === "string" && expectedTreasury.trim() ? normTreasury(expectedTreasury) : null
    const chainId = ((genesis.properties ?? {}) as Record<string, unknown>).id
    const mainnet = !(typeof chainId === "number" && NON_MAINNET_CHAIN_IDS.includes(chainId))
    if (mainnet) {
        const named = ((genesis.forks ?? {}) as Record<string, Record<string, unknown> | undefined>).gasFeeSeparation
            ?.treasuryAddress
        const test = [named, expected]
            .filter((a): a is string => typeof a === "string")
            .map(normTreasury)
            .filter(a => KNOWN_TEST_TREASURIES.includes(a))
        if (test.length > 0) {
            return [
                `the treasury ${test[0]} is the treasury of a test genesis in this repository; ` +
                    "its key is not held by the owners alone, so the mainnet treasury needs a key generated for it",
            ]
        }
    }
    if (expected === null) {
        return mainnet
            ? [
                  "no --expected-treasury given: pass the agreed gasFeeSeparation treasury address " +
                      "(or DEMOS_EXPECTED_TREASURY) so the genesis treasury can be checked against it",
              ]
            : []
    }
    const gas = ((genesis.forks ?? {}) as Record<string, Record<string, unknown> | undefined>).gasFeeSeparation
    const actual = gas?.treasuryAddress
    if (typeof actual !== "string") {
        return [`the genesis gasFeeSeparation has no treasuryAddress; the agreed treasury is ${expected}`]
    }
    if (normTreasury(actual) !== expected) {
        return [`the genesis gasFeeSeparation treasuryAddress ${actual} is not the agreed treasury ${expected}`]
    }
    return []
}

/** One agreed TLSNotary notary key, as --expected-notary-keys names it. */
export interface ExpectedNotaryKey {
    id: string
    hex: string
}

/**
 * The agreed notary keys of --expected-notary-keys: comma-separated `id:hex`
 * entries, each held to the rules the node applies to a genesis notary key.
 * Throws on an entry that breaks them, or on a repeated id or key.
 */
export function parseExpectedNotaryKeys(raw: string): ExpectedNotaryKey[] {
    const entries = raw.split(",").map(e => e.trim()).filter(Boolean)
    if (entries.length === 0) throw new Error("--expected-notary-keys names no key")
    const keys = entries.map((entry, i) => {
        const at = entry.indexOf(":")
        if (at <= 0) throw new Error(`--expected-notary-keys entry ${i + 1} is not id:hex, got ${JSON.stringify(entry)}`)
        const key = { id: entry.slice(0, at).trim(), hex: entry.slice(at + 1).trim().toLowerCase() }
        const problems = notaryKeyProblems({ ...key, alg: "k256" }, `--expected-notary-keys entry ${i + 1}`)
        if (problems.length > 0) throw new Error(problems.join("; "))
        return key
    })
    for (const field of ["id", "hex"] as const) {
        const seen = keys.map(k => k[field])
        const repeated = seen.filter((v, i) => seen.indexOf(v) !== i)
        if (repeated.length > 0) throw new Error(`--expected-notary-keys repeats ${field} ${[...new Set(repeated)].join(", ")}`)
    }
    return keys
}

/**
 * NO-GO reasons for a genesis whose notary keys are not the ones the notary
 * key ceremony produced: the payload checks accept any well-formed key, and a
 * wrong one lets whoever holds its private half attest anything from block 0.
 * Also NO-GO, on every chain id and whether or not the agreed keys are given,
 * when a genesis notary key carries a validFrom / validUntil range.
 * On the mainnet chain id the agreed keys must be given; on the testnet and
 * devnets they are checked only when given.
 */
export function notaryKeysReasons(
    genesis: { forks?: unknown; properties?: unknown } | null,
    expectedNotaryKeys: string | null | undefined,
): string[] {
    if (!genesis) return []
    const chainId = ((genesis.properties ?? {}) as Record<string, unknown>).id
    const mainnet = !(typeof chainId === "number" && NON_MAINNET_CHAIN_IDS.includes(chainId))
    const entry = ((genesis.forks ?? {}) as Record<string, Record<string, unknown> | undefined>).tlsnVerified
    const ranged = (Array.isArray(entry?.notaryKeys) ? (entry.notaryKeys as unknown[]) : []).filter(
        k => typeof k === "object" && k !== null && ("validFrom" in k || "validUntil" in k),
    )
    const rangedIds = ranged.map(k => {
        const id = (k as { id?: unknown }).id
        return typeof id === "string" ? id : String(JSON.stringify(id))
    })
    const rangeReasons =
        ranged.length === 0
            ? []
            : [
                  `the genesis tlsnVerified notaryKeys ${rangedIds.join(", ")} ` +
                      "carry validFrom or validUntil: launch notary keys must not carry a range",
              ]
    if (typeof expectedNotaryKeys !== "string" || !expectedNotaryKeys.trim()) {
        return [
            ...(mainnet
                ? [
                      "no --expected-notary-keys given: pass the agreed tlsnVerified notary keys as id:hex " +
                          "(or DEMOS_EXPECTED_NOTARY_KEYS) so the genesis notary keys can be checked against them",
                  ]
                : []),
            ...rangeReasons,
        ]
    }
    let expected: string[]
    try {
        expected = parseExpectedNotaryKeys(expectedNotaryKeys).map(k => `${k.id}:${k.hex}`)
    } catch (e) {
        return [(e as Error).message, ...rangeReasons]
    }
    if (!Array.isArray(entry?.notaryKeys) || entry.notaryKeys.length === 0) {
        return [`the genesis tlsnVerified has no notaryKeys; the agreed notary keys are ${expected.join(", ")}`]
    }
    const actual = (entry.notaryKeys as unknown[]).map(k => {
        const { id, hex } = (k ?? {}) as { id?: unknown; hex?: unknown }
        return `${String(id)}:${typeof hex === "string" ? hex.toLowerCase() : String(hex)}`
    })
    const same =
        actual.length === expected.length &&
        actual.every(k => expected.includes(k)) &&
        expected.every(k => actual.includes(k))
    const reasons = same
        ? []
        : [`the genesis tlsnVerified notaryKeys ${actual.join(", ")} are not the agreed notary keys ${expected.join(", ")}`]
    return [...reasons, ...rangeReasons]
}

/**
 * Treasuries of the devnet, rehearsal and fixture genesis files in this
 * repository. Their keys come from shared test mnemonics, so one copied into
 * the mainnet genesis would hand the fees to anyone holding those.
 */
export const KNOWN_TEST_TREASURIES: readonly string[] = [
    "0xf7a1c3417e39563ca8f63f2e9a9ba08890888695768e95e22026e6f942addf23",
    "0xfeedfacefeedfacefeedfacefeedfacefeedfacefeedfacefeedfacefeedface",
]

function normTreasury(address: string): string {
    return address.trim().toLowerCase()
}

function templateMarkers(value: unknown, at = "genesis"): string[] {
    if (typeof value === "string") return value.startsWith("FILL") ? [at] : []
    if (Array.isArray(value)) return value.flatMap((v, i) => templateMarkers(v, `${at}[${i}]`))
    if (value && typeof value === "object") {
        return Object.entries(value).flatMap(([k, v]) => templateMarkers(v, `${at}.${k}`))
    }
    return []
}

/**
 * What every launch validator must report for the launch genesis file: its
 * genesis data hash, its fork schedule digest as the node computes it after
 * loading the file, and the mainnet forks as activated. Also block 0 as a
 * node builds it from the file (scripts/genesis-hash.ts), and what a node
 * would refuse in the file at its first boot.
 */
export async function launchGenesisExpectations(
    genesis: unknown,
    snapshotManifestSha256: string | null = null,
    snapshotForkState: ForkStateEntry[] | null = null,
): Promise<{
    expectedGenesisDataHash: string
    expectedScheduleDigest: string
    requiredForks: readonly string[]
    genesisFileBlockHash: string | null
    genesisFileProblems: string[]
}> {
    const { loadForkConfigFromGenesis } = await import("src/forks")
    const { genesisValues } = await import("./genesis-hash")
    // An invalid schedule is bad input, not a verdict
    loadForkConfigFromGenesis(genesis)
    const values = genesisValues(genesis, snapshotManifestSha256, snapshotForkState)
    return {
        expectedGenesisDataHash: values.genesisDataHash,
        expectedScheduleDigest: values.forkScheduleDigest,
        requiredForks: MAINNET_FORKS,
        genesisFileBlockHash: values.genesisBlockHash,
        genesisFileProblems: values.problems,
    }
}

export interface LaunchCheckInput extends Omit<GoNoGoInput, "launchValidators" | "committee"> {
    /** The parsed genesis file, or null when only endpoints were given. */
    genesis: { forks?: unknown; validators?: unknown; properties?: unknown; balances?: unknown } | null
    /** Reviewed bot addresses from --bots, including [] for a launch without bots. */
    botAllowlist?: unknown
    /** The genesis file holds a JSON string, which the node's bot loader does not parse again. */
    genesisIsJsonString?: boolean
    /** Block 0's validators as the node seeds them; required with a genesis. */
    blockZero: BlockZeroValidators | null
    /** The launch set when there is no genesis (peerlist or --rpc). */
    launchValidators?: string[]
    /** Block 0's hash as a node builds it from the genesis file; null when it cannot be known. */
    genesisFileBlockHash?: string | null
    /** What a node would refuse in the genesis file at its first boot. */
    genesisFileProblems?: string[]
    /** The agreed gasFeeSeparation treasury (--expected-treasury). */
    expectedTreasury?: string | null
    /** The agreed tlsnVerified notary keys (--expected-notary-keys), id:hex comma-separated. */
    expectedNotaryKeys?: string | null
}

/**
 * The whole check on the inputs the CLI gathers: the launch set is block
 * 0's staked validators, and the first committee is drawn from them under
 * the genesis hash the probes agree on (or the expected one).
 */
export function checkLaunch(input: LaunchCheckInput): GoNoGoDecision {
    const {
        genesis,
        botAllowlist,
        genesisIsJsonString,
        blockZero,
        launchValidators,
        genesisFileBlockHash,
        genesisFileProblems,
        expectedTreasury,
        expectedNotaryKeys,
        ...rest
    } = input
    const rows = genesis && blockZero ? blockZero.rows : null
    const base: GoNoGoInput = {
        ...rest,
        launchValidators: rows ? launchIdentities(rows) : (launchValidators ?? []),
    }
    const agreedHash = decideGoNoGo(base).genesisHash
    const committee = rows && agreedHash ? firstCommittee(rows, agreedHash, input.shardSize, firstCommitteePins(genesis)) : null
    const decision = decideGoNoGo({ ...base, committee })
    const table = validatorTable(base.launchValidators, input.operators, input.shardSize)
    const share = rows ? stakeShare(rows, table.entries) : { reasons: [], concentration: [] }
    decision.warnings.push(...missingOwnerWarnings(genesis, table), ...share.concentration)
    decision.reasons.push(
        ...share.reasons,
        ...(blockZero?.reasons ?? []),
        ...blockZeroNftReasons(genesis, blockZero),
        ...mainnetGenesisReasons(genesis),
        ...treasuryReasons(genesis, expectedTreasury),
        ...notaryKeysReasons(genesis, expectedNotaryKeys),
        ...botAllowlistReasons(genesis, botAllowlist, genesisIsJsonString),
    )
    for (const problem of genesisFileProblems ?? []) {
        decision.reasons.push(`a node would refuse this genesis at its first boot: ${problem}`)
    }
    const agreed = input.expectedGenesisHash ? normHash(input.expectedGenesisHash) : null
    const isDataHash = agreed !== null && input.expectedGenesisDataHash && agreed === normHash(input.expectedGenesisDataHash)
    // The agreed hash and the file must describe one block 0, or the probes
    // are checked against a chain this file does not start
    if (genesis && genesisFileBlockHash === null) {
        decision.reasons.push("block 0 of this genesis file cannot be known before launch, so no hash can be agreed on")
    } else if (genesisFileBlockHash && agreed !== null && !isDataHash && agreed !== normHash(genesisFileBlockHash)) {
        decision.reasons.push(
            `--genesis-hash ${agreed} is not block 0 of the genesis file given, which builds ${normHash(genesisFileBlockHash)}`,
        )
    }
    decision.warnings.push(...(blockZero?.warnings ?? []))
    decision.go = decision.reasons.length === 0
    return decision
}

export interface PlanCheck {
    name: string
    ok: boolean
    details: string[]
    /** Reported for the owners to read; never fails the plan. */
    advisory?: boolean
}

export interface LaunchPlanInput {
    genesis: { forks?: unknown; properties?: unknown; balances?: unknown } | null
    botAllowlist?: unknown
    genesisIsJsonString?: boolean
    blockZero: BlockZeroValidators | null
    shardSize: number
    operators: Record<string, unknown> | null
    /** What a node would refuse in the genesis file at its first boot. */
    genesisFileProblems?: string[]
    /** The agreed gasFeeSeparation treasury (--expected-treasury). */
    expectedTreasury?: string | null
    /** The agreed tlsnVerified notary keys (--expected-notary-keys), id:hex comma-separated. */
    expectedNotaryKeys?: string | null
}

/**
 * The launch checks that need no network, one line each, for the genesis
 * file and the launch validator table before any validator is up:
 * bun scripts/launch-go-no-go.ts --plan.
 */
export function launchPlanChecks(input: LaunchPlanInput): PlanCheck[] {
    const check = (name: string, details: string[]): PlanCheck => ({ name, ok: details.length === 0, details })
    const launch = input.blockZero ? launchIdentities(input.blockZero.rows) : []
    const table = validatorTable(launch, input.operators, input.shardSize)
    const quorum = quorumThreshold(input.shardSize)
    const genesisReasons = mainnetGenesisReasons(input.genesis)
    const forkReasons = mainnetForkReasons(input.genesis)
    const regional = new Set(table.regionReasons)
    const groupReasons = table.reasons.filter(r => !regional.has(r))
    const capReasons = groupReasons.filter(r => / runs \d+ of \d+ launch validators; the cap is /.test(r))
    const powerReasons = groupReasons.filter(r => r.includes("of the voting power"))
    const entryReasons = groupReasons.filter(r => !capReasons.includes(r) && !powerReasons.includes(r))
    if (table.missingRegion.length > 0) {
        entryReasons.push(`${table.missingRegion.length} launch validators have no region: ${table.missingRegion.join(", ")}`)
    }
    const share = input.blockZero
        ? stakeShare(input.blockZero.rows, table.entries)
        : { reasons: [], concentration: [] }
    const pinned = new Set(PINNED_SHARD_IDENTITIES.map(norm))
    return [
        check("genesis forks", forkReasons),
        check("treasury", treasuryReasons(input.genesis, input.expectedTreasury)),
        check("notary keys", notaryKeysReasons(input.genesis, input.expectedNotaryKeys)),
        check("chain id", genesisReasons.filter(r => r.startsWith("genesis properties.id"))),
        check("shard size", genesisReasons.filter(r => r.startsWith("genesis properties.shardSize"))),
        // Whatever mainnetGenesisReasons adds beyond the checks above, so a
        // new genesis rule cannot pass --plan unseen
        check(
            "genesis values",
            genesisReasons.filter(
                r =>
                    !forkReasons.includes(r) &&
                    !r.startsWith("genesis properties.id") &&
                    !r.startsWith("genesis properties.shardSize"),
            ),
        ),
        check(
            "genesis file",
            (input.genesisFileProblems ?? []).map(p => `a node would refuse this genesis at its first boot: ${p}`),
        ),
        check("bot allowlist", botAllowlistReasons(input.genesis, input.botAllowlist, input.genesisIsJsonString)),
        check(
            "block 0 validator set",
            input.blockZero
                ? [...input.blockZero.reasons, ...blockZeroNftReasons(input.genesis, input.blockZero)]
                : ["no block 0 validator set"],
        ),
        check(
            "launch validators",
            launch.length < quorum
                ? [`${launch.length} launch validators, fewer than the quorum ${quorum} of shardSize ${input.shardSize}`]
                : [],
        ),
        check("validator table", entryReasons),
        check("provider cap", capReasons),
        check("voting power per provider", powerReasons),
        {
            name: "owner and operator concentration",
            ok: true,
            advisory: true,
            details: [...missingOwnerWarnings(input.genesis, table), ...table.concentration, ...share.concentration],
        },
        check("region share", table.regionReasons),
        check("stake share", share.reasons),
        check(
            "pinned identities",
            launch.filter(v => pinned.has(v)).map(v => `launch validator is a pinned committee identity: ${v}`),
        ),
    ]
}

// ── CLI ──────────────────────────────────────────────────────────────────

interface CliArgs {
    genesis: string | null
    snapshot: string | null
    peerlist: string | null
    operators: string | null
    bots: string | null
    rpc: string[]
    shardSize: number | null
    genesisHash: string | null
    commit: string | null
    expectedTreasury: string | null
    expectedNotaryKeys: string | null
    json: boolean
    plan: boolean
    timeoutMs: number
}

function usage(): string {
    return [
        "usage: bun scripts/launch-go-no-go.ts --genesis FILE --operators FILE --bots FILE [options]",
        "       bun scripts/launch-go-no-go.ts --plan --genesis FILE --snapshot DIR --operators FILE \\",
        "           --bots FILE --expected-treasury ADDRESS --expected-notary-keys ID:HEX[,ID:HEX...]",
        "  --plan               check the genesis file, launch validator table and reviewed bot inventory,",
        "                       with no node: one PASS/FAIL line per check, exit 0 when all pass; it reads",
        "                       Solana for the NFT proofs of the block 0 seats",
        "  --genesis FILE       genesis JSON: launch validators, their URLs, shardSize and forks",
        "                       (default with neither --genesis nor --snapshot: DEMOS_GENESIS_FILE and DEMOS_SNAPSHOT_DIR)",
        "  --snapshot DIR       the snapshot directory the validators boot with; its validators.jsonl,",
        "                       when present, is block 0's validator set instead of the genesis list;",
        "                       without it the result is NO-GO",
        "  --peerlist FILE      identity -> URL map (demos_peerlist.json) overriding genesis URLs",
        "  --rpc URL[,URL...]   probe these URLs; each counts for the identity it proves by signing",
        "                       a fresh nonce; without --genesis they define the launch set",
        "  --shard-size N       shardSize when no genesis file is given; with --genesis it must",
        "                       equal the genesis properties.shardSize or the run is refused",
        "  --operators FILE     identity -> { owner, operator, provider, region }; owner (the",
        "                       beneficial owner) is required on the mainnet chain id",
        "  --bots FILE          required for GO and --plan: reviewed JSON array of bot addresses;",
        "                       must exactly match raw genesis balances >= 1000000000000; [] means no bots",
        "  --genesis-hash HASH  required for GO: the agreed block 0 hash, the genesis block hash",
        "                       scripts/genesis-hash.ts prints (not the genesis data hash)",
        "  --commit SHA         required for GO: the agreed release commit, a full or short SHA;",
        "                       a branch prefix in what a node reports is ignored",
        "  --expected-treasury ADDRESS",
        "                       required for GO and --plan on the mainnet chain id: the agreed",
        "                       gasFeeSeparation treasury; the genesis must name it (default:",
        "                       DEMOS_EXPECTED_TREASURY)",
        "  --expected-notary-keys ID:HEX[,ID:HEX...]",
        "                       required for GO and --plan on the mainnet chain id: the tlsnVerified",
        "                       notary keys from the notary key ceremony; the genesis must list",
        "                       exactly these (default: DEMOS_EXPECTED_NOTARY_KEYS)",
        "  --timeout MS         per-request timeout (default 5000)",
        "  --json               machine-readable output",
    ].join("\n")
}

/**
 * Without --genesis and --snapshot the files come from DEMOS_GENESIS_FILE and
 * DEMOS_SNAPSHOT_DIR, the ones a bare-metal validator boots with, so the
 * check reads the same files that node does. Both come from the same place,
 * so a file named on the command line is never paired with one from the
 * environment.
 */
export function parseArgs(argv: string[], env: Record<string, string | undefined> = process.env): CliArgs {
    const args: CliArgs = {
        genesis: null,
        snapshot: null,
        peerlist: null,
        operators: null,
        bots: null,
        rpc: [],
        shardSize: null,
        genesisHash: null,
        commit: null,
        expectedTreasury: null,
        expectedNotaryKeys: null,
        json: false,
        plan: false,
        timeoutMs: 5000,
    }
    for (let i = 0; i < argv.length; i++) {
        const flag = argv[i]
        const value = () => {
            const v = argv[++i]
            if (v === undefined) throw new Error(`${flag} needs a value`)
            return v
        }
        switch (flag) {
            case "--genesis": args.genesis = value(); break
            case "--snapshot": args.snapshot = value(); break
            case "--peerlist": args.peerlist = value(); break
            case "--operators": args.operators = value(); break
            case "--bots": args.bots = value(); break
            case "--rpc": args.rpc.push(...value().split(",").map(s => s.trim()).filter(Boolean)); break
            case "--shard-size": args.shardSize = Number(value()); break
            case "--genesis-hash": args.genesisHash = value(); break
            case "--commit": args.commit = value(); break
            case "--expected-treasury": args.expectedTreasury = value(); break
            case "--expected-notary-keys": args.expectedNotaryKeys = value(); break
            case "--timeout": args.timeoutMs = Number(value()); break
            case "--json": args.json = true; break
            case "--plan": args.plan = true; break
            case "-h":
            case "--help":
                console.log(usage())
                return process.exit(0)
            default:
                throw new Error(`unknown argument ${flag}`)
        }
    }
    const fromEnv = (key: string) => (env[key]?.trim() ? env[key]!.trim() : null)
    if (args.genesis === null && args.snapshot === null) {
        args.genesis = fromEnv("DEMOS_GENESIS_FILE")
        if (args.genesis !== null) args.snapshot = fromEnv("DEMOS_SNAPSHOT_DIR")
    }
    if (args.expectedTreasury === null) args.expectedTreasury = fromEnv("DEMOS_EXPECTED_TREASURY")
    if (args.expectedNotaryKeys === null) args.expectedNotaryKeys = fromEnv("DEMOS_EXPECTED_NOTARY_KEYS")
    return args
}

async function fetchJson(url: string, timeoutMs: number, body?: unknown): Promise<any> {
    const res = await fetch(url, {
        method: body === undefined ? "GET" : "POST",
        headers: body === undefined ? undefined : { "Content-Type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
    })
    if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`)
    return await res.json()
}

export interface IdentityProver {
    /** Has the endpoint at `url` sign a fresh nonce as `identity`. */
    prove(identity: string, url: string, genesisHash: string | null): Promise<{ proof: IdentityProof; detail: string | null }>
    stop(): Promise<void>
}

/**
 * The node's hello handshake as a client: the request carries a random
 * nonce, and the answer must be signed over DEMOS_PEER_AUTH_V1:<nonce>:<url>
 * by the expected identity, for the URL we dialed. Request and check are
 * the node's own (PeerManager.buildHelloRequest, verifyHelloResponse), with
 * a throwaway key: this machine needs no validator key, and the validator
 * cannot be made to sign anything else. The throwaway key advertises an
 * unroutable URL (TEST-NET-1, RFC 5737), so a validator's hello back to it
 * fails and it never adds this checker as a peer.
 */
export async function startIdentityProver(timeoutMs: number): Promise<IdentityProver> {
    const { Demos } = await import("@kynesyslabs/demosdk/websdk")
    const { getSharedState } = await import("src/utilities/sharedState")
    const PeerManager = (await import("src/libs/peer/PeerManager")).default
    const { Peer } = await import("src/libs/peer")
    const validatorPool = (await import("src/libs/blockchain/validation/txValidatorPool")).default
    const { CategorizedLogger } = await import("src/utilities/tui")
    // The node's own log lines would land on stdout in the middle of --json
    // output; each probe's result carries the reason instead
    CategorizedLogger.getInstance().enableTuiMode()

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "go-no-go-"))
    fs.chmodSync(dir, 0o700)
    const identityFile = path.join(dir, "checker.identity")
    fs.writeFileSync(identityFile, new Demos().newMnemonic(), { mode: 0o600 })
    getSharedState.identityFile = identityFile
    // As the node boots: the hello request is signed with this keypair
    getSharedState.keypair = await getSharedState.identity.loadIdentity()
    getSharedState.exposedUrl = `http://192.0.2.1:${20000 + Math.floor(Math.random() * 40000)}`
    const pool = validatorPool.getInstance()
    await pool.start(1)

    // Peer auth is bound to a genesis hash (the node's shared state). Probes
    // run in parallel and may report different genesis hashes, so one probe
    // at a time sets it for its own handshake
    let turn: Promise<unknown> = Promise.resolve()
    const oneAtATime = <T>(fn: () => Promise<T>): Promise<T> => {
        const run = turn.then(fn, fn)
        turn = run.catch(() => undefined)
        return run
    }

    return {
        prove: (identity, url, genesisHash) =>
            oneAtATime(async () => {
                getSharedState.genesisBlockHash = genesisHash
                try {
                    return await proveOnce(identity, url, genesisHash)
                } finally {
                    getSharedState.genesisBlockHash = null
                }
            }),
        async stop() {
            await pool.stop()
            fs.rmSync(dir, { recursive: true, force: true })
        },
    }

    async function proveOnce(
        identity: string,
        url: string,
        genesisHash: string | null,
    ): Promise<{ proof: IdentityProof; detail: string | null }> {
        const { request, nonce } = await PeerManager.buildHelloRequest()
        // Only the URL is signed in the request; the genesis lets a node
        // on that genesis answer at all
        if (genesisHash) request.genesisHash = genesisHash
        const peer = new Peer(url, identity)
        const response = await Promise.race([
            peer.call({ method: "hello_peer", params: [request] }, true),
            new Promise<never>((_, reject) =>
                setTimeout(() => reject(new Error(`hello timed out after ${timeoutMs} ms`)), timeoutMs),
            ),
        ]).catch(e => ({ result: 0, response: (e as Error).message, extra: null }) as any)
        if (response.result !== 200) {
            const msg = response.extra?.msg ?? response.response
            return { proof: "failed", detail: `hello_peer ${response.result}: ${typeof msg === "string" ? msg : JSON.stringify(msg)}` }
        }
        if (typeof response.extra?.msg === "string" && response.extra.msg.startsWith("Peer is us")) {
            return { proof: "invalid", detail: "the endpoint answered as this checker" }
        }
        const proof = await PeerManager.verifyHelloResponse(response, peer, nonce)
        return { proof, detail: proof === "verified" ? null : `identity proof ${proof}` }
    }
}

export async function probeValidator(
    identity: string,
    url: string,
    timeoutMs: number,
    prover: IdentityProver | null = null,
): Promise<ValidatorProbe> {
    const base = url.replace(/\/+$/, "")
    const probe: ValidatorProbe = { identity, url: base, reachable: false, identityProof: null }
    try {
        const info = await fetchJson(`${base}/info`, timeoutMs)
        probe.reachable = true
        probe.reportedIdentity = typeof info?.identity === "string" ? info.identity : null
        probe.commit = info?.commitHash ?? null
        probe.version = info?.version ?? null
        if (!identity) probe.identity = probe.reportedIdentity ?? base
    } catch (e) {
        probe.error = (e as Error).message
        return probe
    }
    try {
        const genesis = await fetchJson(`${base}/genesisBlock`, timeoutMs)
        probe.genesisHash = typeof genesis?.hash === "string" ? genesis.hash : null
    } catch (e) {
        probe.error = `genesis: ${(e as Error).message}`
    }
    try {
        const res = await fetchJson(base, timeoutMs, {
            method: "nodeCall",
            params: [{ message: "getGenesisDataHash", data: {}, muid: null }],
        })
        probe.genesisDataHash =
            res?.result === 200 && typeof res.response === "string" ? res.response : null
    } catch (e) {
        probe.error = `${probe.error ? probe.error + "; " : ""}genesis data: ${(e as Error).message}`
    }
    try {
        const res = await fetchJson(base, timeoutMs, {
            method: "nodeCall",
            params: [{ message: "getNetworkInfo", data: {}, muid: null }],
        })
        const info = res?.result === 200 ? res.response : null
        probe.scheduleDigest =
            typeof info?.forkScheduleDigest === "string" ? info.forkScheduleDigest : null
        probe.activeForks =
            info?.forks && typeof info.forks === "object"
                ? Object.keys(info.forks).filter(name => info.forks[name]?.activated === true)
                : null
        probe.dirty = typeof info?.nodeVersion?.dirty === "boolean" ? info.nodeVersion.dirty : null
    } catch (e) {
        probe.error = `${probe.error ? probe.error + "; " : ""}network info: ${(e as Error).message}`
    }
    try {
        const head = await fetchJson(base, timeoutMs, {
            method: "nodeCall",
            params: [{ message: "getLastBlockNumber", data: {}, muid: null }],
        })
        probe.head = head?.result === 200 ? Number(head.response) : null
    } catch (e) {
        probe.error = `${probe.error ? probe.error + "; " : ""}head: ${(e as Error).message}`
    }
    if (prover && /^0x[0-9a-f]{64}$/i.test(probe.identity)) {
        try {
            const { proof, detail } = await prover.prove(probe.identity, base, probe.genesisHash ?? null)
            probe.identityProof = proof
            if (detail) probe.error = `${probe.error ? probe.error + "; " : ""}${detail}`
        } catch (e) {
            probe.identityProof = "failed"
            probe.error = `${probe.error ? probe.error + "; " : ""}identity proof: ${(e as Error).message}`
        }
    }
    return probe
}

function readJson(file: string): any {
    return JSON.parse(fs.readFileSync(file, "utf8"))
}

const UNREADABLE_BOTS = Symbol("unreadable --bots file")

/** The parsed --bots file, undefined without one; prints why and returns UNREADABLE_BOTS when it cannot be read. */
function readBotAllowlist(file: string | null): unknown {
    if (!file) return undefined
    try {
        return readJson(file)
    } catch (e) {
        console.error(`--bots: ${(e as Error).message}`)
        return UNREADABLE_BOTS
    }
}

async function runPlan(
    args: CliArgs,
    genesis: any,
    blockZero: BlockZeroValidators | null,
    shardSize: number,
    operators: Record<string, unknown> | null,
    manifestSha256: string | null,
    snapshotForkState: ForkStateEntry[] | null,
    botAllowlist: unknown,
    genesisIsJsonString: boolean,
): Promise<number> {
    if (!args.genesis || !args.snapshot || !args.operators) {
        console.error(`--plan needs --genesis, --snapshot and --operators\n${usage()}`)
        return 2
    }
    let genesisFileProblems: string[]
    try {
        genesisFileProblems = (await launchGenesisExpectations(genesis, manifestSha256, snapshotForkState)).genesisFileProblems
    } catch (e) {
        // A schedule the node refuses to load is a failed check here, not bad input
        genesisFileProblems = [(e as Error).message]
    }
    genesisFileProblems.push(...(await genesisNftProblems(genesis, blockZero)))
    const checks = launchPlanChecks({
        genesis,
        botAllowlist,
        genesisIsJsonString,
        blockZero,
        shardSize,
        operators,
        genesisFileProblems,
        expectedTreasury: args.expectedTreasury,
        expectedNotaryKeys: args.expectedNotaryKeys,
    })
    const table = validatorTable(blockZero ? launchIdentities(blockZero.rows) : [], operators, shardSize)
    if (args.json) {
        console.log(
            JSON.stringify(
                {
                    pass: checks.every(c => c.ok),
                    checks,
                    operatorCounts: table.operatorCounts,
                    providerCounts: table.providerCounts,
                    ownerCounts: table.ownerCounts,
                    regionCounts: table.regionCounts,
                    groupCap: table.groupCap,
                },
                null,
                2,
            ),
        )
    } else {
        for (const c of checks) {
            const status = !c.ok ? "FAIL" : c.advisory && c.details.length > 0 ? "NOTE" : "PASS"
            console.log(`${status} ${c.name}${status === "PASS" ? "" : `: ${c.details.join("; ")}`}`)
        }
        console.log(
            `operators: ${JSON.stringify(table.operatorCounts)} providers: ${JSON.stringify(table.providerCounts)} ` +
                `owners: ${JSON.stringify(table.ownerCounts)} regions: ${JSON.stringify(table.regionCounts)} ` +
                `provider cap ${table.groupCap} of ${table.committeeSeats} first-committee seats`,
        )
    }
    return checks.every(c => c.ok) ? 0 : 1
}

async function main(): Promise<number> {
    let args: CliArgs
    try {
        args = parseArgs(process.argv.slice(2))
    } catch (e) {
        console.error(`${(e as Error).message}\n${usage()}`)
        return 2
    }
    if (!args.genesis && args.rpc.length === 0) {
        console.error(`give --genesis or --rpc\n${usage()}`)
        return 2
    }
    if (args.snapshot && !args.genesis) {
        console.error(`--snapshot needs --genesis\n${usage()}`)
        return 2
    }

    if (args.genesisHash !== null && !/^[0-9a-f]{64}$/.test(normHash(args.genesisHash))) {
        console.error(`--genesis-hash must be 64 hex characters, got ${JSON.stringify(args.genesisHash)}`)
        return 2
    }
    if (args.commit !== null && commitSha(args.commit) === null) {
        console.error(`--commit must be a 7 to 40 character hex SHA, got ${JSON.stringify(args.commit)}`)
        return 2
    }
    if (args.expectedTreasury !== null && !/^0x[0-9a-f]{64}$/.test(args.expectedTreasury.trim().toLowerCase())) {
        console.error(`--expected-treasury must be 0x and 64 hex characters, got ${JSON.stringify(args.expectedTreasury)}`)
        return 2
    }
    if (args.expectedNotaryKeys !== null) {
        try {
            parseExpectedNotaryKeys(args.expectedNotaryKeys)
        } catch (e) {
            console.error((e as Error).message)
            return 2
        }
    }

    let shardSize = args.shardSize
    // identity -> URL to probe; "" identity means "learn it from /info"
    const targets = new Map<string, string>()
    let launch: string[] = []
    let genesis: any = null
    let genesisIsJsonString = false
    let blockZero: BlockZeroValidators | null = null
    let manifestSha256: string | null = null
    let snapshotForkState: ForkStateEntry[] | null = null
    if (args.genesis) {
        const { readGenesisFile, snapshotManifestSha256, snapshotManifestForkState } = await import("./genesis-hash")
        genesis = readGenesisFile(args.genesis)
        // readGenesisFile parses a JSON string a second time; the node's bot loader does not
        genesisIsJsonString = typeof JSON.parse(fs.readFileSync(args.genesis, "utf8")) === "string"
        // The node takes shardSize from block 0 and nowhere else; a flag
        // that moved q here would judge a quorum the chain does not use
        const { readGenesisShardSize } = await import("src/libs/consensus/genesisShardSize")
        try {
            shardSize = readGenesisShardSize(genesis)
        } catch (e) {
            console.error(`genesis: ${(e as Error).message}`)
            return 2
        }
        if (args.shardSize !== null && args.shardSize !== shardSize) {
            console.error(
                `--shard-size ${args.shardSize} differs from the genesis properties.shardSize ${shardSize}, ` +
                    "which is the one the node uses; drop the flag",
            )
            return 2
        }
        if (args.snapshot) {
            manifestSha256 = snapshotManifestSha256(args.snapshot)
            try {
                snapshotForkState = snapshotManifestForkState(args.snapshot)
            } catch (e) {
                console.error(`snapshot: ${(e as Error).message}`)
                return 2
            }
        }
        try {
            blockZero = await readBlockZeroValidators(genesis, args.snapshot)
        } catch (e) {
            console.error(`snapshot: ${(e as Error).message}`)
            return 2
        }
        for (const v of activeAtBlockZero(blockZero.rows)) {
            const id = norm(String(v.address))
            targets.set(id, typeof v.connection_url === "string" ? v.connection_url : "")
        }
        launch = launchIdentities(blockZero.rows)
    }
    if (args.peerlist) {
        for (const [id, url] of Object.entries(readJson(args.peerlist) as Record<string, string>)) {
            if (!args.genesis || targets.has(norm(id))) targets.set(norm(id), url)
        }
        if (!args.genesis) launch = [...targets.keys()]
    }
    if (!Number.isInteger(shardSize) || shardSize < 1) {
        console.error("shardSize unknown: give --genesis with properties.shardSize or --shard-size")
        return 2
    }
    const operatorsRaw = args.operators ? readJson(args.operators) : null
    if (operatorsRaw !== null && (typeof operatorsRaw !== "object" || Array.isArray(operatorsRaw))) {
        console.error("--operators must be a JSON object mapping identity to { operator, provider }")
        return 2
    }
    const operators = operatorsRaw as Record<string, unknown> | null
    const botAllowlist = readBotAllowlist(args.bots)
    if (botAllowlist === UNREADABLE_BOTS) return 2

    if (args.plan) {
        return await runPlan(
            args, genesis, blockZero, shardSize, operators, manifestSha256, snapshotForkState, botAllowlist, genesisIsJsonString,
        )
    }

    let expectations: Partial<Awaited<ReturnType<typeof launchGenesisExpectations>>> = {}
    if (genesis) {
        try {
            expectations = await launchGenesisExpectations(genesis, manifestSha256, snapshotForkState)
        } catch (e) {
            console.error(`genesis: ${(e as Error).message}`)
            return 2
        }
        expectations.genesisFileProblems = [
            ...(expectations.genesisFileProblems ?? []),
            ...(await genesisNftProblems(genesis, blockZero)),
        ]
    }

    const prover = await startIdentityProver(args.timeoutMs)
    let probes: ValidatorProbe[]
    try {
        const jobs: Promise<ValidatorProbe>[] = []
        for (const [id, url] of targets) {
            jobs.push(
                url
                    ? probeValidator(id, url, args.timeoutMs, prover)
                    : Promise.resolve({ identity: id, url: "", reachable: false, error: "no URL" }),
            )
        }
        for (const url of args.rpc) jobs.push(probeValidator("", url, args.timeoutMs, prover))
        probes = await Promise.all(jobs)
    } finally {
        await prover.stop()
    }
    // An --rpc probe answers for whichever identity it proves; per identity
    // the best probe wins: proven, then reachable
    const rank = (p: ValidatorProbe) => (p.identityProof === "verified" ? 2 : p.reachable ? 1 : 0)
    const merged = new Map<string, ValidatorProbe>()
    for (const p of probes) {
        const id = norm(p.identity)
        const prev = merged.get(id)
        if (!prev || rank(p) > rank(prev)) merged.set(id, p)
    }
    if (!args.genesis && !args.peerlist) {
        launch = [...merged.keys()]
    }

    const decision = checkLaunch({
        shardSize,
        genesis,
        botAllowlist,
        genesisIsJsonString,
        blockZero,
        launchValidators: launch,
        probes: [...merged.values()],
        operators,
        expectedGenesisHash: args.genesisHash,
        ...expectations,
        expectedCommit: args.commit,
        expectedTreasury: args.expectedTreasury,
        expectedNotaryKeys: args.expectedNotaryKeys,
    })

    if (args.json) {
        console.log(JSON.stringify({ ...decision, probes: [...merged.values()] }, null, 2))
    } else {
        const short = (s: string | null, n = 12) => (s ? (s.length > n ? s.slice(0, n) + "…" : s) : "-")
        console.log(`launch validators: ${decision.launchCount}, shardSize ${shardSize}, quorum ${decision.quorum}`)
        console.log(`genesis block hash: ${decision.genesisHash ?? "-"}${args.genesisHash ? "" : " (not agreed: no --genesis-hash)"}`)
        console.log(`first committee: ${decision.committee ? decision.committee.length : "unknown"}`)
        for (const v of decision.validators) {
            const p = merged.get(v.identity)
            console.log(
                `  ${short(v.identity, 14)}  ${v.status.padEnd(17)} ` +
                    `${v.inCommittee === null ? "" : v.inCommittee ? "committee " : "reserve   "}head=${v.head ?? "-"} ` +
                    `genesis=${short(p?.genesisHash ?? null)} commit=${short(v.commit, 10)} ` +
                    `operator=${v.operator ?? "-"} provider=${v.provider ?? "-"} ${v.url ?? ""}` +
                    (p?.error ? `  (${p.error})` : ""),
            )
        }
        console.log(
            `operators: ${JSON.stringify(decision.operatorCounts)} providers: ${JSON.stringify(decision.providerCounts)} ` +
                `owners: ${JSON.stringify(decision.ownerCounts)} regions: ${JSON.stringify(decision.regionCounts)} provider cap ${decision.groupCap}`,
        )
        for (const w of decision.warnings) console.log(`warning: ${w}`)
        if (decision.go) {
            console.log(
                `GO: ${decision.countedInCommittee.length} of the ${decision.committee.length} first-committee members ` +
                    `online with proven identities on genesis block ${decision.genesisHash} at commit ${args.commit} ` +
                    `(need ${decision.quorum})`,
            )
        } else {
            console.log("NO-GO:")
            for (const r of decision.reasons) console.log(`  - ${r}`)
        }
    }
    return decision.go ? 0 : 1
}

if (import.meta.main) {
    main().then(
        code => process.exit(code),
        e => {
            console.error(e)
            process.exit(2)
        },
    )
}
