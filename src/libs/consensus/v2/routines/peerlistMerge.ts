import PeerManager from "src/libs/peer/PeerManager"
import { getSharedState } from "src/utilities/sharedState"
import GCR from "src/libs/blockchain/gcr/gcr"
import Chain from "src/libs/blockchain/chain"
import log from "src/utilities/logger"
import type { Validators } from "src/model/entities/Validators"
import { isForkActive } from "@/forks/forkGates"
import { peerlistFloorThreshold, quorumThreshold } from "../quorum"
import { compareIdentities } from "./poolRules"
import {
    committeeEvidenceActive,
    parentHashOf,
    type PeerlistRelease,
    type PeerlistReport,
    reportBar,
    reportShape,
    reportSigned,
    signReport,
    stakedAtParent,
    tallyReports,
} from "./peerlistEvidence"
import { validatorsRequired } from "@/config/requireValidators"

export const MERGE_PEERLIST_MAX_ENTRIES_PER_PEER = 1000
/** Entries of one report that are read before the rest is ignored. */
export const MERGE_PEERLIST_MAX_EXAMINED_PER_PEER = 2000

const MAX_IDENTITY_LENGTH = 20000
const MAX_BLOCK_HASH_LENGTH = 256
const HEX_IDENTITY_REGEX = /^(0x)?[0-9a-f]+$/

/**
 * One shard member's claim about where a network peer sits on the chain.
 * Relayed claims are inclusion-only evidence: an observation can vouch a
 * peer INTO the merged peerlist (when it places the peer exactly at the
 * round's parent block), but can never remove a peer that first-hand
 * data supports — so a hostile member cannot suppress a validator by
 * claiming it is ahead or behind.
 */
export interface SyncObservation {
    identity: string
    block: number
    block_hash: string
}

export { compareIdentities }

let contributionsBlockRef: number | null = null
let contributions = new Map<string, SyncObservation[]>()
let snapshotBlockRef: number | null = null
let snapshot: SyncObservation[] | null = null
// Under committeeEvidence: the signed reports held for contributionsBlockRef,
// by member, and our own report of the round we opened.
let reports = new Map<string, PeerlistReport>()
let ownReport: { blockRef: number; report: Promise<PeerlistReport | null> } | null = null

// The staked-set read for the latest height asked, shared by every report of
// that height, including reports that arrive while the read is in flight.
let stakedCache: { height: number; set: Promise<Set<string> | null> } | null = null

// eslint-disable-next-line @typescript-eslint/naming-convention
export function __resetPeerlistMerge(): void {
    stakedCache = null
    contributionsBlockRef = null
    contributions = new Map()
    reports = new Map()
    ownReport = null
    snapshotBlockRef = null
    snapshot = null
}

/**
 * Takes our observation table for a round once, so every member receives
 * the same copy whether it reads our request or our response.
 */
export function freezeLocalSyncObservations(blockRef: number): void {
    snapshotBlockRef = blockRef
    snapshot = collectLocalSyncObservations()
}

/**
 * Our own observations for the exchange: the frozen snapshot for
 * `blockRef` when one exists, otherwise a live read. Only staked identities
 * are reported, so unstaked peers cannot fill a receiver's per-report cap.
 */
export async function getLocalSyncObservations(
    blockRef?: number,
): Promise<SyncObservation[]> {
    const table =
        blockRef !== undefined && blockRef === snapshotBlockRef && snapshot
            ? snapshot
            : collectLocalSyncObservations()
    let staked: Set<string> | null
    try {
        staked = await stakedAt(getSharedState.lastBlockNumber)
    } catch (error) {
        log.error(`[peerlistMerge] Validator read failed; reporting no peers: ${error}`)
        return []
    }
    if (!staked) return table
    return table.filter(o => staked.has(o.identity.toLowerCase()))
}

/**
 * What we send as our peerlist contribution in a mempool merge: under
 * committeeEvidence our signed report, else our observation table.
 */
export async function localPeerlistContribution(blockRef: number): Promise<unknown> {
    if (!committeeEvidenceActive(blockRef)) return await getLocalSyncObservations(blockRef)
    // We sign for the round we are in only: a peer naming another height
    // would otherwise replace the report we hold for it, or have us read and
    // sign for any old height.
    if (!Number.isInteger(blockRef)) return null
    if (blockRef !== snapshotBlockRef && blockRef !== getSharedState.lastBlockNumber + 1) return null
    return await ourPeerlistReport(blockRef)
}

/**
 * Our signed report for the round at `blockRef`, made once: the staked
 * identities at the parent height our frozen table places at the parent
 * block. Null when the parent or the staked set cannot be read here.
 */
export function ourPeerlistReport(blockRef: number): Promise<PeerlistReport | null> {
    if (ownReport?.blockRef === blockRef) return ownReport.report
    const report = (async () => {
        try {
            const [parentHash, staked] = await Promise.all([parentHashOf(blockRef), stakedAtParent(blockRef)])
            if (parentHash === null) return null
            const table =
                blockRef === snapshotBlockRef && snapshot ? snapshot : collectLocalSyncObservations()
            const peers = [
                ...new Set(
                    table
                        .filter(o => o.block === blockRef - 1 && o.block_hash === parentHash)
                        .map(o => o.identity.toLowerCase())
                        .filter(id => !staked || staked.has(id)),
                ),
            ].sort(compareIdentities)
            return await signReport(blockRef, parentHash, peers)
        } catch (error) {
            log.error(`[peerlistMerge] Could not sign our peerlist report for block ${blockRef}: ${error}`)
            return null
        }
    })()
    ownReport = { blockRef, report }
    // A failed report is not kept: the next ask tries again.
    void report.then(made => {
        if (made === null && ownReport?.report === report) ownReport = null
    })
    return report
}

/**
 * Secretary only, under committeeEvidence: the merged list and the reports
 * it is the tally of, ours and every held report of a `committee` member for
 * this round's parent block.
 */
export async function evidenceRelease(
    blockRef: number,
    committee: readonly string[],
): Promise<PeerlistRelease> {
    const members = new Set(committee.map(m => m.toLowerCase()))
    let own: PeerlistReport | null, parentHash: string | null, staked: Set<string> | null
    try {
        ;[own, parentHash, staked] = await Promise.all([
            ourPeerlistReport(blockRef),
            parentHashOf(blockRef),
            stakedAtParent(blockRef),
        ])
    } catch (error) {
        // No reports: the secretary ends the attempt rather than release a
        // list it could not filter.
        log.error(`[peerlistMerge] Could not read the chain for the peerlist of block ${blockRef}: ${error}`)
        return { peers: [], reports: [] }
    }
    const used = new Map<string, PeerlistReport>()
    if (own && members.has(own.member)) used.set(own.member, own)
    if (contributionsBlockRef === blockRef) {
        for (const [member, report] of reports) {
            if (members.has(member) && report.parentHash === parentHash && !used.has(member)) {
                used.set(member, report)
            }
        }
    }
    const chosen = [...used.values()].sort((a, b) => compareIdentities(a.member, b.member))
    return { peers: tallyReports(chosen, reportBar(blockRef, members.size), staked), reports: chosen }
}

/**
 * The staked identities at `height`, the set computeMergedPeerlist filters
 * the merged list by. Null on a development network, where nothing is
 * filtered. Throws when the read fails.
 */
async function stakedAt(height: number): Promise<Set<string> | null> {
    if (stakedCache?.height === height) return stakedCache.set
    const read = GCR.getGCRValidatorsAtBlockOrThrow(height).then(validators =>
        validators.length === 0 ? null : new Set(validators.map(v => v.address)),
    )
    const entry = { height, set: read }
    stakedCache = entry
    try {
        const set = await read
        // An empty set is not kept: the next report reads again.
        if (set === null && stakedCache === entry) stakedCache = null
        return set
    } catch (error) {
        if (stakedCache === entry) stakedCache = null
        throw error
    }
}

/**
 * Ourselves plus every known peer whose gossiped sync state sits at our
 * current tip, each carrying the (block, block_hash) we observed. Pubkeys
 * only — connection strings are observer-dependent and must not enter
 * consensus data.
 */
function collectLocalSyncObservations(): SyncObservation[] {
    const seen = new Set<string>([getSharedState.publicKeyHex])
    const observations: SyncObservation[] = [
        {
            identity: getSharedState.publicKeyHex,
            block: getSharedState.lastBlockNumber,
            block_hash: getSharedState.lastBlockHash,
        },
    ]

    for (const peer of PeerManager.getInstance().getPeers()) {
        if (
            peer.sync.block === getSharedState.lastBlockNumber &&
            peer.sync.block_hash === getSharedState.lastBlockHash &&
            !seen.has(peer.identity)
        ) {
            seen.add(peer.identity)
            observations.push({
                identity: peer.identity,
                block: peer.sync.block,
                block_hash: peer.sync.block_hash,
            })
        }
    }

    return observations.sort((a, b) => compareIdentities(a.identity, b.identity))
}

/**
 * Records a shard member's reported peerlist for a consensus round.
 * Contributions are keyed by contributor, so re-reports replace rather
 * than accumulate. Only staked identities are kept, up to the cap, however
 * many entries the report holds.
 */
export async function contributePeerlist(
    blockRef: unknown,
    contributor: string,
    peerlist: unknown,
): Promise<void> {
    if (typeof blockRef !== "number" || !Number.isInteger(blockRef)) {
        return
    }
    const evidence = committeeEvidenceActive(blockRef)
    if (!contributor || (evidence ? Array.isArray(peerlist) : !Array.isArray(peerlist))) {
        return
    }

    // A higher blockRef replaces the round's contributions and drops every
    // later one for it, so a peer naming a far height would empty the merge
    // until the chain got there. No round opens past our tip + 1. The round
    // we opened counts too: its blockRef comes from the stored chain, and
    // the shared tip trails a fresh insert until its commit completes.
    const tip = getSharedState.lastBlockNumber
    const ceiling = Math.max(tip + 1, snapshotBlockRef ?? -Infinity)
    if (!Number.isInteger(tip) || blockRef > ceiling) {
        log.warning(
            `[peerlistMerge] Ignoring ${contributor}'s peerlist for block ${blockRef}: past the round we can open (${ceiling})`,
        )
        return
    }

    // An older round is dropped before any validator read.
    if (contributionsBlockRef !== null && blockRef < contributionsBlockRef) {
        return
    }

    // Read before touching the round's state, so nothing below awaits.
    let staked: Set<string> | null
    try {
        staked = await stakedAt(blockRef - 1)
    } catch (error) {
        log.error(
            `[peerlistMerge] Validator read failed; dropping ${contributor}'s peerlist for block ${blockRef}: ${error}`,
        )
        return
    }
    if (evidence) {
        const report = await admittedReport(blockRef, contributor, peerlist, staked)
        if (!report) return
        if (contributionsBlockRef !== blockRef) {
            if (contributionsBlockRef !== null && blockRef < contributionsBlockRef) return
            contributions = new Map()
            reports = new Map()
            contributionsBlockRef = blockRef
        }
        reports.set(report.member, report)
        return
    }

    if (contributionsBlockRef !== blockRef) {
        if (contributionsBlockRef !== null && blockRef < contributionsBlockRef) {
            return
        }
        contributions = new Map()
        reports = new Map()
        contributionsBlockRef = blockRef
    }

    // With a validator set, the cap is the larger of 1,000 and the staked
    // count and counts staked entries only, so an unstaked entry takes no
    // slot; twice the cap is examined. Without one, the report is cut to the
    // cap before validating.
    const cap = Math.max(MERGE_PEERLIST_MAX_ENTRIES_PER_PEER, staked?.size ?? 0)
    const candidates = (peerlist as unknown[]).slice(
        0,
        staked ? Math.max(MERGE_PEERLIST_MAX_EXAMINED_PER_PEER, 2 * cap) : cap,
    )
    const entries: SyncObservation[] = []
    for (const entry of candidates) {
        if (entries.length >= cap) {
            log.warning(
                `[peerlistMerge] Contributor ${contributor} reported more than ` +
                    `${cap} peers; capping for this round`,
            )
            break
        }
        if (!entry || typeof entry !== "object") continue
        const { identity, block, block_hash } = entry as Record<
            string,
            unknown
        >
        if (
            typeof identity !== "string" ||
            identity.length === 0 ||
            identity.length > MAX_IDENTITY_LENGTH
        ) {
            continue
        }
        const normalized = identity.toLowerCase()
        if (staked ? !staked.has(normalized) : !HEX_IDENTITY_REGEX.test(normalized)) {
            continue
        }
        if (typeof block !== "number" || !Number.isInteger(block) || block < 0) {
            continue
        }
        if (
            typeof block_hash !== "string" ||
            block_hash.length === 0 ||
            block_hash.length > MAX_BLOCK_HASH_LENGTH
        ) {
            continue
        }
        entries.push({ identity: normalized, block, block_hash })
    }

    contributions.set(contributor, entries)
}

/**
 * `peerlist` as the signed report of `contributor` for `blockRef`: well
 * formed, its own, naming staked identities only, and signed. A report
 * already held with the same signature is not verified again.
 */
async function admittedReport(
    blockRef: number,
    contributor: string,
    peerlist: unknown,
    staked: Set<string> | null,
): Promise<PeerlistReport | null> {
    const cap = Math.max(MERGE_PEERLIST_MAX_ENTRIES_PER_PEER, staked?.size ?? 0)
    const report = reportShape(peerlist, cap)
    const member = contributor.toLowerCase()
    if (!report || report.member.toLowerCase() !== member || report.blockRef !== blockRef) return null
    if (staked && report.peers.some(p => !staked.has(p))) return null
    const held = contributionsBlockRef === blockRef ? reports.get(member) : undefined
    if (held && held.signature === report.signature && held.parentHash === report.parentHash) return held
    try {
        if (!(await reportSigned(report))) return null
    } catch (error) {
        log.error(`[peerlistMerge] Could not check ${contributor}'s peerlist report for block ${blockRef}: ${error}`)
        return null
    }
    return { ...report, member }
}

/**
 * Identities observed at the round's parent block by enough of the shard:
 * a quorum, or under peerlistFloor the floor of n - q + 1. Each shard
 * member is one voter: our own table is our vote, and a contribution
 * counts only when its contributor is a member. Absent members still count
 * towards the bar; collectParentVotes says which bar applies.
 */
export async function computeMergedPeerlist(
    blockRef: number,
    shardMembers: string[],
): Promise<string[]> {
    const { votes, threshold } = await collectParentVotes(blockRef, shardMembers)

    const merged = new Set<string>()
    for (const [identity, seenBy] of votes) {
        if (seenBy.size >= threshold) {
            merged.add(identity)
        }
    }

    // Filter against the validator set at the round's own parent height,
    // not the live tip: blockRef is lastBlockNumber + 1 when the round
    // opens, but the tip can advance mid-round via sync. Reading the
    // moving tip would let two nodes in the same round filter against
    // different heights and commit divergent block.content.peerlist
    // values, which then feeds committee selection.
    const activeValidators = (await GCR.getGCRValidatorsAtBlock(
        blockRef - 1,
    )) as Validators[]

    if (activeValidators.length === 0) {
        // Contributions are only shape-validated, so an unfiltered commit
        // lets any online identity reach block.content.peerlist and, via
        // getEligiblePool, subsequent shard selection without a stake.
        // Tolerated only for bootstrap/dev networks, where there is no
        // validator set to filter against yet.
        if (validatorsRequired()) {
            throw new Error(
                "[peerlistMerge] no active validators AND DEMOS_REQUIRE_VALIDATORS=true; refusing to commit an unfiltered peerlist",
            )
        }
        log.warning(
            "[peerlistMerge] SECURITY: no active validators in DB; committing unfiltered peerlist. " +
                "This is only acceptable on development networks.",
        )
        return [...merged].sort(compareIdentities)
    }

    const validatorAddresses = new Set<string>(
        activeValidators
            .map(v => v.address)
            .filter((a): a is string => a !== null),
    )

    return [...merged].filter(id => validatorAddresses.has(id)).sort()
}

/**
 * Who observed which identity at the round's parent block, one vote per
 * member of `shardMembers`: our own table is our vote, and a contribution
 * counts only when its contributor is a member. `threshold` is the votes an
 * identity needs to be listed: the quorum, or under peerlistFloor
 * n - q + 1 of the same n, since at the quorum n - q + 1 colluders could
 * drop any honest validator by leaving it out of their reports.
 *
 * Before committeeBinding the members are the caller's shard and the
 * quorum is 2/3 + 1 of them, absent members included. Under it the
 * members must be the round's bound committee, and the quorum is the
 * block's signature bar, 2/3 + 1 of shardSize. Both are chain data, so
 * every node in the round holds an entry to the same bar; the live members
 * each node can reach differ between nodes and must not set it.
 */
async function collectParentVotes(
    blockRef: number,
    shardMembers: string[],
): Promise<{ votes: Map<string, Set<string>>; threshold: number }> {
    const parentNumber = blockRef - 1
    const parentBlock = await Chain.getBlockByNumber(parentNumber)
    const parentHash = parentBlock?.hash ?? null

    const isAtParent = (observation: SyncObservation) =>
        parentHash !== null &&
        observation.block === parentNumber &&
        observation.block_hash === parentHash

    const voters = new Set(shardMembers.map(m => m.toLowerCase()))
    const n = isForkActive("committeeBinding", blockRef)
        ? getSharedState.shardSize
        : voters.size
    const threshold = isForkActive("peerlistFloor", blockRef)
        ? peerlistFloorThreshold(voters.size, quorumThreshold(n))
        : quorumThreshold(n)
    const votes = new Map<string, Set<string>>()
    const vote = (voter: string, observation: SyncObservation) => {
        if (!isAtParent(observation)) return
        const identity = observation.identity.toLowerCase()
        let seenBy = votes.get(identity)
        if (!seenBy) {
            seenBy = new Set()
            votes.set(identity, seenBy)
        }
        seenBy.add(voter)
    }

    const ourKey = getSharedState.publicKeyHex.toLowerCase()
    if (voters.has(ourKey)) {
        for (const observation of await getLocalSyncObservations(blockRef)) {
            vote(ourKey, observation)
        }
    }

    if (contributionsBlockRef === blockRef) {
        for (const [contributor, entries] of contributions) {
            const voter = contributor.toLowerCase()
            if (!voters.has(voter)) continue
            for (const observation of entries) {
                vote(voter, observation)
            }
        }
    }

    return { votes, threshold }
}

/**
 * Checks a merged peerlist dictated by the secretary: well-formed, sorted,
 * unique, and staked at the round's parent height when a validator set
 * exists. With `shardMembers`, it is also held to our own contributions:
 * every entry must have been observed at the parent block by some member,
 * and every staked identity that reaches the bar (collectParentVotes) in
 * our view must be present. The secretary can then neither invent a validator nor drop one
 * the shard agreed on.
 *
 * Under committeeBinding `shardMembers` is the round's bound committee, and
 * every entry must itself reach the bar in our view, the rule
 * computeMergedPeerlist applies. The list is the pool the next
 * committee is drawn from, so an identity below the bar would be an optional
 * entry: with k of them the secretary could pick among 2^k pools, hence
 * committees. Without them the list is fixed by the shard's observations.
 * Returns the list or null when it fails.
 */
export async function validateMergedPeerlist(
    blockRef: number,
    peerlist: unknown,
    shardMembers?: string[],
): Promise<string[] | null> {
    if (!Array.isArray(peerlist)) return null

    // Same validator set the secretary filtered with, so an unstaked peer
    // the shard observed is neither required nor allowed.
    const activeValidators = (await GCR.getGCRValidatorsAtBlock(
        blockRef - 1,
    )) as Validators[]
    // The list holds staked identities once each, so it is no longer than
    // the larger of the cap and the staked count.
    const maxLength = Math.max(
        MERGE_PEERLIST_MAX_ENTRIES_PER_PEER,
        activeValidators.length,
    )
    if (peerlist.length > maxLength) return null

    for (const [index, entry] of peerlist.entries()) {
        if (
            typeof entry !== "string" ||
            entry.length === 0 ||
            entry.length > MAX_IDENTITY_LENGTH ||
            !HEX_IDENTITY_REGEX.test(entry) ||
            entry !== entry.toLowerCase()
        ) {
            return null
        }
        if (index > 0 && compareIdentities(peerlist[index - 1], entry) >= 0) {
            return null
        }
    }

    const list = peerlist as string[]

    const validatorAddresses = new Set<string>(
        activeValidators
            .map(v => v.address)
            .filter((a): a is string => a !== null),
    )
    const isStaked = (id: string) =>
        activeValidators.length === 0 || validatorAddresses.has(id)

    if (shardMembers) {
        const { votes, threshold } = await collectParentVotes(blockRef, shardMembers)
        const listed = new Set(list)
        const invented = list.filter(id => !votes.has(id))
        if (invented.length > 0) {
            log.error(
                `[peerlistMerge] dictated peerlist for block ${blockRef} names ${invented.length} identit(ies) nobody observed at the parent block: ${invented.join(", ")}`,
            )
            return null
        }
        if (isForkActive("committeeBinding", blockRef)) {
            const belowBar = list.filter(
                id => (votes.get(id)?.size ?? 0) < threshold,
            )
            if (belowBar.length > 0) {
                log.error(
                    `[peerlistMerge] dictated peerlist for block ${blockRef} names ${belowBar.length} identit(ies) below ${threshold} observations in our view: ${belowBar.join(", ")}`,
                )
                return null
            }
        }
        const dropped = [...votes]
            .filter(
                ([id, seenBy]) =>
                    seenBy.size >= threshold && isStaked(id) && !listed.has(id),
            )
            .map(([id]) => id)
        if (dropped.length > 0) {
            log.error(
                `[peerlistMerge] dictated peerlist for block ${blockRef} omits ${dropped.length} staked identit(ies) with ${threshold} or more observations in our view: ${dropped.join(", ")}`,
            )
            return null
        }
    }

    return list.every(isStaked) ? list : null
}
