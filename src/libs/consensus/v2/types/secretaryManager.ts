import {
    LAST_PHASE,
    TX_SET_PHASE,
    ValidationPhase,
    emptyValidationPhase,
    hasReportedPhase,
    isKnownPhase,
} from "./validationStatusTypes"
import { Shard } from "./shardTypes"
import { Peer } from "src/libs/peer"
import { getSharedState } from "src/utilities/sharedState"
import getShard, {
    getBoundCommittee,
    getCommitteeFloor,
} from "../routines/getShard"
import Chain from "src/libs/blockchain/chain"
import _ from "lodash"
import { forgeToHex } from "src/libs/crypto/forgeUtils"
import { Waiter } from "src/utilities/waiter"
import { _required as required } from "@kynesyslabs/demosdk/websdk"
import {
    RPCRequest,
    RPCResponse,
    SigningAlgorithm,
} from "@kynesyslabs/demosdk/types"
import { hexToUint8Array } from "@kynesyslabs/demosdk/encryption"
import { randomBytes } from "crypto"
import TxValidatorPool from "src/libs/blockchain/validation/txValidatorPool"
import {
    phaseReplyMessage,
    phaseReplyProof,
    phaseReplyVerdict,
    type PhaseReport,
} from "./phaseReplyAuth"
import log from "src/utilities/logger"
import { TimeoutError, AbortError, NotInShardError } from "@/errors"
import getCommonValidatorSeed from "../routines/getCommonValidatorSeed"
import { getNetworkTimestamp } from "src/libs/utils/calibrateTime"
import { checkCosignTimestamp } from "../routines/cosignTimestamp"
import { releasedTxSetActive } from "@/forks/releasedTxSetGate"
import { commitLockActive } from "../commitLock/domain"
import { isForkActive } from "@/forks/forkGates"
import { getErrorMessage } from "@/utilities/errorMessage"
import { debugAssertionsEnabled } from "@/libs/debug/nonceTrace"
import {
    computeMergedPeerlist,
    freezeLocalSyncObservations,
    validateMergedPeerlist,
    evidenceRelease,
} from "../routines/peerlistMerge"
import {
    committeeEvidenceActive,
    type PeerlistRelease,
    validateRelease,
} from "../routines/peerlistEvidence"
import { BLOCK_MAX_TXS } from "@/utilities/constants"
import { listedTxHashes, noteUntakenReport, ownUntakenTxs } from "../routines/roundTxs"
import { quorumThreshold } from "../quorum"

/** The phase whose greenlight carries the secretary's merged peerlist. */
export const PEERLIST_PHASE = 3

/** A peerlist as a greenlight or phase answer carries it: a list, or a release object. */
function isPeerlistPayload(value: unknown): boolean {
    return Array.isArray(value) || (value !== null && typeof value === "object")
}
/** A release in a log line: its size, not its content (the secretary chooses that). */
function describeRelease(value: unknown): string {
    if (!value || typeof value !== "object" || Array.isArray(value)) return `not a release (${typeof value})`
    const { peers, reports } = value as Record<string, unknown>
    const count = (v: unknown) => (Array.isArray(v) ? String(v.length) : "?")
    return `release of ${count(peers)} peers from ${count(reports)} reports`
}

// How long a member waits for the secretary's greenlight call after the
// answer to its report said the phase is released, before reporting again,
// and how many times it reports again.
const GREENLIGHT_CALL_WAIT_MS = 1_500
const GREENLIGHT_CALL_REREPORTS = 2
// An answer the secretary did not sign counts as none: report again, this
// many times in all, before the secretary counts as unreachable.
const PHASE_REPLY_ATTEMPTS = 3
const UNSIGNED_PHASE_REPLY = Symbol("unsignedPhaseReply")

/**
 * Whether we may act on this answer only once the secretary's signature over
 * it checks out. Transport failures are ours, not the secretary's: whoever
 * could forge them could as well drop the report, which they read as. The
 * failure is told by its status and text together, which a forger could copy;
 * only the 400 form is exempt, since it reads as a dropped report and nothing
 * more.
 */
export function phaseReplyNeedsProof(
    res: RPCResponse,
    secretary: Peer,
    blockRef: number,
): boolean {
    return (
        isForkActive("phaseReplySigning", blockRef) &&
        !secretary.isLocalNode &&
        [200, 400, 401].includes(res.result) &&
        !(res.result === 400 && res.response === "Max retries reached")
    )
}

export async function phaseReplySignedBy(
    secretaryKey: string,
    report: PhaseReport,
    res: RPCResponse,
): Promise<boolean> {
    const proof = phaseReplyProof(res)
    // Every validator signs with the network's algorithm; the answer does not choose it
    if (!proof || proof.signature.type !== getSharedState.signingAlgorithm) {
        return false
    }
    let signature: Uint8Array
    let publicKey: Uint8Array
    try {
        signature = hexToUint8Array(proof.signature.data)
        publicKey = hexToUint8Array(secretaryKey)
    } catch {
        return false
    }
    try {
        return await TxValidatorPool.getInstance().verify({
            algorithm: getSharedState.signingAlgorithm as SigningAlgorithm,
            message: phaseReplyMessage(
                phaseReplyVerdict(report, res),
            ),
            signature,
            publicKey,
        }, "consensus")
    } catch {
        return false
    }
}
// How long a round waits for the head of the draw to report our tip before
// passing it over: long enough for a status report in flight, short against
// the block time.
export const HEAD_ALIGN_WAIT_MS = 2000
/**
 * What a member's phase report resolves to once the secretary has moved the
 * height on to a newer round: this attempt cannot finish, the next one joins
 * that round.
 */
export const SUPERSEDED_ROUND = "supersededRound"

const MAX_TX_HASH_LENGTH = 128

/**
 * A released transaction list as a member keeps it: an array of distinct
 * hash strings, no longer than a block may be. Null for anything else. What
 * the hashes name is judged when the list is forged, not here.
 */
export function parseReleasedTxSet(list: unknown): string[] | null {
    if (!Array.isArray(list) || list.length > BLOCK_MAX_TXS) return null
    for (const entry of list) {
        if (
            typeof entry !== "string" ||
            entry.length === 0 ||
            entry.length > MAX_TX_HASH_LENGTH
        ) {
            return null
        }
    }
    return new Set(list).size === list.length ? [...list] : null
}

export class AbortConsensusError extends Error {
    constructor(message: string) {
        super(message)
        this.name = "AbortConsensusError"
    }
}

/** A node's view of the round, attached to rejections of a peer that drew a different one. */
export interface CommitteeView {
    reason: "committeeMismatch" | "seedMismatch"
    blockRef: number
    seed: string
    secretary: string
    shard: string[]
}

function isCommitteeView(value: unknown): value is CommitteeView {
    return (
        typeof value === "object" &&
        value !== null &&
        Array.isArray((value as CommitteeView).shard) &&
        typeof (value as CommitteeView).reason === "string"
    )
}

// ANCHOR SecretaryManager
export default class SecretaryManager {
    private _greenlight_timeout = 60_000 // 60 seconds
    private _set_validator_phase_timeout = 30_000 // 30 seconds
    // How long a gated phase still waits for the rest of the committee once
    // a quorum has reported it. A member that answers ping but never reports
    // would otherwise cost a full phase timeout at every gated phase.
    private _phase_grace_ms = 5_000

    // A map of block numbers to SecretaryManager instances
    private static instances: Map<number, SecretaryManager> = new Map()
    static get lastBlockRef() {
        return (
            Array.from(SecretaryManager.instances.keys()).sort(
                (a, b) => b - a,
            )[0] || 0
        )
    }

    // Internal variables
    public shard: Shard
    // The committeeBinding committee for this round, drawn once so the vote
    // tally and the pre-commit check cannot see a later redraw. Null pre-fork.
    public boundCommittee: string[] | null = null
    public get secretary() {
        const key = this.shard.secretaryKey
        // None when only the target is left (initializeShard ends the attempt)
        return (
            this.shard.members.find(m => m.identity === key) ??
            (key === this.drawnSecretary ? undefined : this.shard.members[0])
        )
    }

    public ourValidatorPhase: ValidationPhase
    public ourKey: string
    public runSecretaryRoutine = false
    public blockTimestamp: number = null
    public unresponsiveMembers = new Set<string>()
    // Members behind our tip at the start of the round. Only the secretary's
    // wait reads it; the vote still goes to them, in case their report was
    // only in flight.
    public behindMembers = new Set<string>()
    /**
     * Members that missed a gated phase this round: no later phase of the
     * round waits for them. Their own report is still answered at once.
     */
    public missedPhaseMembers = new Set<string>()
    /** The quorum grace timer and the phase it was armed for. */
    private phaseGraceTimer: ReturnType<typeof setTimeout> | null = null
    private phaseGracePhase = 0
    /** The timeout release in flight, so a second timeout does not start another. */
    private timeoutRelease: Promise<void> | null = null
    /** A timeout that fired while a release was in flight; rerun when it finishes. */
    private timeoutReleaseQueued = false
    public ended = false
    /** The peerlist committed in this round's block, dictated by the secretary. */
    public mergedPeerlist: string[] | null = null
    /** Under committeeEvidence: the release that carries mergedPeerlist. */
    public peerlistRelease: PeerlistRelease | null = null
    /**
     * Under `releasedTxSet`: the ordered transaction hashes this node judged
     * for the round's block, set before it reports phase 4. The secretary's
     * is the list the round forges.
     */
    public ownTxSet: string[] | null = null
    /** Member only: the list the secretary released with phase 4. */
    public releasedTxSet: string[] | null = null
    /**
     * Member only: the transactions of the released list this member could
     * not forge. Its last phase report names them to the secretary.
     */
    public untakenTxs: string[] = []
    /**
     * Secretary only: the highest phase this round released to the group.
     * The group release for a phase happens once, so a member reporting such
     * a phase later is released on its report.
     */
    private releasedPhase = 0
    private candidateKey: string | null = null
    private candidateJSON: string | undefined
    private candidateConflict = false

    public candidateSecretary() {
        const key = this.drawnSecretary ?? this.candidateKey ?? this.shard.secretaryKey
        return key && key === this.shard.secretaryKey && this.secretary?.identity === key
            ? this.secretary : null
    }

    public keepCandidate(value: unknown): boolean {
        const encoded = JSON.stringify(value)
        if (this.candidateJSON !== undefined && this.candidateJSON !== encoded) {
            this.candidateConflict = true
            log.warning(`[commitLock] Conflicting phase 4 candidates for block ${this.shard.blockRef} in round ${this.blockTimestamp} from ${this.shard.secretaryKey}`)
        }
        this.candidateKey ??= this.shard.secretaryKey
        this.candidateJSON ??= encoded
        return !this.candidateConflict
    }

    public candidateForPhase(phase: number): unknown {
        if (phase !== TX_SET_PHASE || this.candidateConflict || !this.candidateJSON) return undefined
        return JSON.parse(this.candidateJSON)
    }
    /** Member only: a newer round of the secretary for this height, once seen. */
    public supersededBy: number | null = null
    /**
     * Member only: secretaries this attempt replaced because they did not
     * serve the round, without asking them for a ping.
     */
    public passedOverSecretaries = new Set<string>()
    /** Under secretaryPassOver: this attempt's pass-over target and lap. */
    private drawnSecretary: string | null = null
    private drawnLap = 0
    /** The members this attempt drew, before any replacement. */
    private drawnMembers: Peer[] = []
    /** Under secretaryPassOver with a bound committee: its statements. */
    private passOver: typeof import("../routines/passOver") | null = null

    constructor() {}

    /** Under committeeEvidence: the list travels with the reports it is the tally of. */
    private evidenceBound(): boolean {
        return this.boundCommittee !== null && committeeEvidenceActive(this.shard.blockRef)
    }

    /** What a release of the merged peerlist carries: the list, or under committeeEvidence the release. */
    public peerlistPayload(): string[] | PeerlistRelease | null {
        return this.evidenceBound() ? this.peerlistRelease : this.mergedPeerlist
    }

    /** Secretary only: merges the round's contributions once. */
    public async ensureMergedPeerlist(): Promise<string[]> {
        if (!this.mergedPeerlist && this.evidenceBound()) {
            const release = await evidenceRelease(this.shard.blockRef, this.boundCommittee)
            if (!this.mergedPeerlist) {
                this.peerlistRelease = release
                this.mergedPeerlist = release.peers
                log.only(
                    `[SECRETARY ROUTINE] Merged peerlist for block ${this.shard.blockRef}: ${release.peers.length} validators from ${release.reports.length} signed reports`,
                )
            }
        }
        if (!this.mergedPeerlist) {
            this.mergedPeerlist = await computeMergedPeerlist(
                this.shard.blockRef,
                this.peerlistVoters(),
            )
            log.only(
                `[SECRETARY ROUTINE] Merged peerlist for block ${this.shard.blockRef}: ${this.mergedPeerlist.length} validators`,
            )
        }
        return this.mergedPeerlist
    }

    /**
     * Whose observations count towards the merged peerlist. Under
     * committeeBinding the bound committee, the same list on every node; the
     * live shard is each node's own view and would give each a different
     * quorum.
     */
    private peerlistVoters(): string[] {
        return this.boundCommittee ?? this.shard.members.map(m => m.identity)
    }

    /** Member only: adopts the secretary's merged peerlist after checking it. */
    public async receiveMergedPeerlist(peerlist: unknown): Promise<void> {
        const evidence = this.evidenceBound()
        const valid = evidence
            ? await validateRelease(this.shard.blockRef, peerlist, this.boundCommittee)
            : await validateMergedPeerlist(
                  this.shard.blockRef,
                  peerlist,
                  this.peerlistVoters(),
              )
        if (!valid) {
            const shown = evidence ? describeRelease(peerlist) : JSON.stringify(peerlist)
            log.error(
                `[SECRETARY ROUTINE] Rejected the merged peerlist from ${this.secretary?.identity} for block ${this.shard.blockRef}: ${shown}`,
            )
            return
        }
        this.mergedPeerlist = valid
        if (evidence) this.peerlistRelease = peerlist as PeerlistRelease
    }

    /** The round's peerlist: computed if we are the secretary, else as received. */
    public async resolveMergedPeerlist(): Promise<string[]> {
        if (this.checkIfWeAreSecretary()) {
            const list = await this.ensureMergedPeerlist()
            // Fewer than a quorum of reports is a release no member accepts.
            const quorum = quorumThreshold(getSharedState.shardSize)
            if (this.evidenceBound() && (this.peerlistRelease?.reports.length ?? 0) < quorum) {
                throw new AbortConsensusError(
                    `Only ${this.peerlistRelease?.reports.length ?? 0} signed peerlist reports for block ${this.shard.blockRef}, ${quorum} needed`,
                )
            }
            return list
        }
        if (!this.mergedPeerlist) {
            throw new AbortConsensusError(
                `Merged peerlist for block ${this.shard.blockRef} not received from the secretary`,
            )
        }
        return this.mergedPeerlist
    }

    /** Secretary only: the list a release of `phase` carries, phase 4 only. */
    public txSetForPhase(phase: number): string[] | null {
        return phase === TX_SET_PHASE ? this.ownTxSet : null
    }

    /** Member only: keeps the transaction list the secretary released. */
    public receiveTxSet(list: unknown): void {
        const valid = parseReleasedTxSet(list)
        if (!valid) {
            log.error(
                `[SECRETARY ROUTINE] Rejected the transaction list from ${this.secretary?.identity} for block ${this.shard.blockRef}: not a list of at most ${BLOCK_MAX_TXS} distinct hashes`,
            )
            return
        }
        this.releasedTxSet = valid
    }

    /**
     * The round's transaction list: our own if we are the secretary, else as
     * received. Null when the phase 4 release brought no usable list.
     */
    public resolveTxSet(): string[] | null {
        const list = this.checkIfWeAreSecretary()
            ? this.ownTxSet
            : this.releasedTxSet
        if (!list) {
            log.warning(
                `[SECRETARY ROUTINE] Transaction list for block ${this.shard.blockRef} not received from the secretary`,
            )
        }
        return list
    }

    /**
     * Secretary only: the transactions of the list we released that
     * `memberKey` reports it could not forge. Counted per member: the next
     * list we make at this height leaves out what enough members reported
     * (see withoutUntaken), never what one member names alone. Only hashes
     * listed at this height count, so a report names nothing else.
     */
    public receiveUntakenTxs(memberKey: string, list: unknown, carried = false): void {
        const named = parseReleasedTxSet(list)
        if (!named || !this.checkIfWeAreSecretary()) return
        // A report carried from an earlier attempt names what a list at this
        // height named, which this node made or took then; a last-phase
        // report, what we listed in this attempt.
        let listed: ReadonlySet<string>
        if (carried) listed = listedTxHashes(this.shard.blockRef)
        else if (this.ownTxSet) listed = new Set(this.ownTxSet)
        else return
        const untaken = named.filter(hash => listed.has(hash))
        if (untaken.length === 0) return
        log.warning(
            `[SECRETARY ROUTINE] ${memberKey} could not forge ${untaken.length} tx(s) of the list for block ${this.shard.blockRef}`,
        )
        noteUntakenReport(this.shard.blockRef, memberKey, untaken)
    }

    /** Our view of the round, for the peer we are rejecting. */
    public committeeView(reason: CommitteeView["reason"]): CommitteeView {
        return {
            reason,
            blockRef: this.shard?.blockRef ?? null,
            seed: this.shard?.CVSA ?? "",
            secretary: this.shard?.secretaryKey ?? "",
            shard: (this.shard?.members ?? []).map(m => m.identity),
        }
    }

    /**
     * Logs both views of the round side by side. Exits under debug
     * assertions, since one of the two nodes drew the wrong committee.
     */
    public reportCommitteeMismatch(
        peerId: string,
        theirs: unknown,
        context: string,
    ): void {
        const ours = this.committeeView("committeeMismatch")
        log.error(
            `[COMMITTEE MISMATCH] ${context}: ${peerId} rejected us for block ${ours.blockRef}`,
        )
        log.error(`Our view: ${JSON.stringify(ours, null, 2)}`)
        log.error(
            `Their view: ${JSON.stringify(
                isCommitteeView(theirs) ? theirs : { raw: theirs },
                null,
                2,
            )}`,
        )
        if (debugAssertionsEnabled()) {
            process.exit(1)
        }
    }

    /** Waits out the last second of the parent block's interval, and throws when more of it is left. */
    private async assertParentIntervalElapsed(
        lastBlockNumber: number,
    ): Promise<void> {
        const parent = await Chain.getBlockByNumber(lastBlockNumber)
        const parentTimestamp = parent?.content?.timestamp
        if (typeof parentTimestamp !== "number") return

        const interval = getSharedState.getConsensusTime()
        const floor = parentTimestamp + interval
        const now = getNetworkTimestamp()
        if (now < floor - 1) {
            throw new AbortConsensusError(
                `Too early to forge block ${this.shard.blockRef}: now ${now} is below the floor of ${floor} (parent ${parentTimestamp} + ${interval}s)`,
            )
        }
        if (now < floor) {
            const wait = Math.max(0, floor * 1000 - Date.now())
            log.info(`[SECRETARY] Block ${this.shard.blockRef} started ${wait}ms early, waiting for the floor of ${floor}`)
            await new Promise(resolve => setTimeout(resolve, wait))
        }
    }

    /**
     * Initializes the shard, including the members and the validation phases.
     *
     * @param cVSA The CVSA string
     * @param lastBlockNumber The last block number
     * @returns The list of shard members
     */
    async initializeShard(cVSA: string, lastBlockNumber: number) {
        this.shard = {
            CVSA: cVSA,
            members: [],
            validationPhases: {},
            secretaryKey: "",
            blockRef: lastBlockNumber + 1,
        }
        this.unresponsiveMembers = new Set<string>()
        this.behindMembers = new Set<string>()
        this.passedOverSecretaries = new Set<string>()
        this.drawnSecretary = null
        this.drawnLap = 0
        this.passOver = null
        this.blockTimestamp = null
        this.mergedPeerlist = null
        this.peerlistRelease = null
        this.ownTxSet = null
        this.releasedTxSet = null
        this.untakenTxs = []
        this.clearPhaseGrace()
        this.missedPhaseMembers = new Set<string>()
        this.releasedPhase = 0
        this.candidateKey = null
        this.candidateJSON = undefined
        this.candidateConflict = false
        this.supersededBy = null
        this.registerUnderShardBlockRef()
        freezeLocalSyncObservations(this.shard.blockRef)

        this.boundCommittee = null
        if (isForkActive("committeeBinding", this.shard.blockRef)) {
            try {
                this.boundCommittee = await getBoundCommittee(
                    lastBlockNumber,
                    cVSA,
                )
            } catch (e) {
                throw new AbortConsensusError(
                    `Could not resolve the bound committee for block ${this.shard.blockRef}: ${getErrorMessage(e)}`,
                )
            }
            if (this.boundCommittee.length === 0) {
                throw new AbortConsensusError(
                    `No bound committee for block ${this.shard.blockRef}: the chain defines no validator pool at block ${lastBlockNumber}`,
                )
            }
        }

        // The seed's own block, not the shared tip: the two can differ
        // when a block lands while the round starts.
        this.shard.members = await getShard(
            cVSA,
            lastBlockNumber,
            this.boundCommittee ?? undefined,
        )
        // this.ourKey = getSharedState.identity.ed25519.publicKey.toString("hex")
        this.ourKey = getSharedState.publicKeyHex

        if (this.shard.members.length < getCommitteeFloor()) {
            log.error(
                `Committee of ${this.shard.members.length} is below the floor of ${getCommitteeFloor()}: refusing to forge`,
            )
            throw new NotInShardError(
                "Committee below minimum size: refusing to forge",
            )
        }

        if (
            !this.shard.members.map(peer => peer.identity).includes(this.ourKey)
        ) {
            log.error("We are not in the shard")
            throw new NotInShardError("We are not in the shard")
        }

        const validMembers = this.shard.members.filter(
            member =>
                Boolean(member.connection.string) && this.holdsOurTip(member),
        )
        if (
            validMembers.length <
            Math.floor((this.shard.members.length * 2) / 3) + 1
        ) {
            throw new AbortConsensusError(
                "Not enough valid members to forge the block",
            )
        }

        // The secretary is the first member that holds our tip: the first
        // online pinned identity, or the head of the deterministic draw. A
        // member behind the tip has no manager for this block and refuses
        // every phase, and with the seed unchanged on each retry it would be
        // drawn again, so the chain would stand until it caught up. The head
        // gets a short wait first, so a report still in flight does not make
        // nodes pick different secretaries.
        // Under secretaryPassOver with a bound committee, the attempt's target
        // is its first member a quorum has not passed over at this height in
        // the lap (after awaitPassOver; all are: next lap). The secretary is
        // drawn as above from the live members not passed over, else no phase
        // runs; an attempt without the block signs the target.
        this.drawnMembers = [...this.shard.members]
        if (
            this.boundCommittee &&
            isForkActive("secretaryPassOver", this.shard.blockRef - 1)
        ) {
            this.passOver = await import("../routines/passOver")
            this.passOver.openPassOver(
                this.shard.blockRef,
                cVSA,
                this.boundCommittee,
            )
            await this.passOver.awaitPassOver(this.shard.blockRef)
        }
        const bound = this.passOver && this.boundCommittee
        while (bound?.every(id => this.passedOver(id))) this.drawnLap++
        this.drawnSecretary = bound?.find(id => !this.passedOver(id)) ?? null
        const leaders = this.shard.members.filter(
            m => !this.passedOver(m.identity),
        )
        const head = leaders[0]
        if (!head) {
            this.shard.secretaryKey = this.drawnSecretary
            throw new AbortConsensusError(
                `No live member left to lead block ${this.shard.blockRef} in lap ${this.drawnLap}: ending the attempt, ${this.drawnSecretary} is its target`,
            )
        }
        if (bound && this.evidenceBound()) {
            // Under committeeEvidence the target leads: chain data and
            // quorum-signed pass-overs, the same on every member. A target we
            // cannot reach ends our attempt, which signs its pass-over.
            this.shard.secretaryKey = this.drawnSecretary
            if (!this.secretary || !this.canReach(this.secretary)) {
                throw new AbortConsensusError(
                    `The target ${this.drawnSecretary} of block ${this.shard.blockRef} in lap ${this.drawnLap} is not a member we can reach: ending the attempt`,
                )
            }
        } else {
            const deadline = Date.now() + HEAD_ALIGN_WAIT_MS
            while (!this.canLead(head) && Date.now() < deadline) {
                await new Promise(resolve => setTimeout(resolve, 100))
            }
            this.shard.secretaryKey = (
                leaders.find(m => this.canLead(m)) ?? head
            ).identity
        }
        // A member behind our tip cannot reach any phase of this round; the
        // secretary would otherwise wait out a timeout for it on every block.
        // One that reports a phase leaves the set again.
        for (const member of this.shard.members) {
            if (!this.canLead(member)) this.behindMembers.add(member.identity)
        }

        log.only("\n\n\n")
        log.only("INITIALIZED SHARD:")
        log.only(`Last block number: ${lastBlockNumber}`)
        // The round start and its secretary stay at the default level:
        // operators and the devnet fault harnesses time rounds by these lines
        log.info(`We are forging block ${this.shard.blockRef}`)
        log.only(
            `SHARD: ${JSON.stringify(
                this.shard.members.map(m => m.connection.string),
            )}`,
        )
        log.info(`SECRETARY: ${this.secretary.identity}`)

        if (this.checkIfWeAreSecretary() && !this.blockTimestamp) {
            await this.assertParentIntervalElapsed(lastBlockNumber)
        }

        // INFO: Start the secretary routine
        if (this.checkIfWeAreSecretary()) {
            log.only(
                "⬜️ We are the secretary ⬜️. starting the secretary routine",
            )
            this.secretaryRoutine().finally(async () => {
                log.only("Secretary routine finished confetti confetti 🎊🎉")
            })
        }

        // INFO: Initializing the validation phases
        return this.initializeValidationPhases()
    }

    /**
     * Initializes the validation phases for each member of the shard
     * to an empty validation phase, including the current node's. (this.ourValidatorPhase)
     *
     * @returns The list of shard members
     */
    public initializeValidationPhases() {
        for (const member of this.shard.members) {
            this.shard.validationPhases[member.identity] =
                _.cloneDeep(emptyValidationPhase)
        }

        this.ourValidatorPhase = _.cloneDeep(emptyValidationPhase)
        return this.shard.members
    }

    private holdsOurTip(member: Peer): boolean {
        return (
            member.sync?.block === getSharedState.lastBlockNumber &&
            member.sync?.block_hash === getSharedState.lastBlockHash
        )
    }

    /** Ourselves, or a reachable member on our tip. */
    private canLead(member: Peer): boolean {
        return this.canReach(member) && (member.identity === this.ourKey || this.holdsOurTip(member))
    }

    private canReach(member: Peer): boolean {
        return member.identity === this.ourKey || Boolean(member.connection.string)
    }

    /** Under secretaryPassOver: a quorum passed `id` over in this lap. */
    private passedOver(id: string): boolean {
        const { blockRef } = this.shard
        return !!this.passOver?.passedOverAt(blockRef, this.drawnLap).has(id)
    }

    /**
     * Under secretaryPassOver: an attempt that ends with the chain still
     * below its height ended without that block. Whatever it received and
     * whoever it followed, the member signs that the attempt's target is
     * passed over there and exchanges its statements with the members it
     * drew; the next target is drawn once a quorum of the committee signed.
     */
    private passOverIfNoBlock(): void {
        const height = this.shard?.blockRef
        if (
            !this.passOver ||
            !this.drawnSecretary ||
            getSharedState.lastBlockNumber >= height
        ) {
            return
        }
        log.warning(
            `[SECRETARY] The attempt at block ${height} with target ${this.drawnSecretary} ended without the block: signing its pass-over`,
        )
        void this.passOver
            .passOverAndExchange(
                height,
                this.drawnLap,
                this.drawnSecretary,
                this.drawnMembers,
            )
            .catch(e => {
                log.error(
                    `[SECRETARY] Pass-over at block ${height} failed: ${getErrorMessage(e)}`,
                )
            })
    }

    // SECTION Methods called by the Secretary only

    // REVIEW Base check to see if we are the secretary, called by all the methods that the Secretary can call
    public checkIfWeAreSecretary() {
        return this.shard.secretaryKey === getSharedState.publicKeyHex
    }

    /**
     * The secretary routine
     *
     * Sets up a while loop that will be continue when nodes submit their validator phase
     * or when the secretary times out.
     *
     * A timeout means that either:
     * - a node went offline
     * - a node is stuck in a past validator phase
     * - a node was unable to submit its validator phase due to a network issue.
     *
     * In the case of a timeout, the secretary will:
     * - try to ping offline nodes, and if they are offline, remove them from the shard
     * - release the waiting members
     *
     * The loop will restart, until we dispatch the readyToEndConsensus greenlight and end the consensus routine.
     */
    async secretaryRoutine() {
        required(
            this.checkIfWeAreSecretary(),
            "Only the Secretary can run this routine",
        )

        this.runSecretaryRoutine = true
        for (const member of this.shard.members) {
            const waiterId =
                member.identity + Waiter.keys.WAIT_FOR_SECRETARY_ROUTINE

            // INFO: If there are waiting nodes, waiting for the secretary routine, release them.
            // Their waiter is set on the handler for "setValidatorPhase" in manageConsensusRoutines.ts
            if (Waiter.isWaiting(waiterId)) {
                Waiter.resolve(waiterId)
            }
        }

        if (!this.blockTimestamp) {
            // INFO: If the block timestamp is not set, initialize it
            // INFO: This should only happen when starting the consensus
            // If we elect this node to be secretary, after the original secretary
            // went offline, it should already have the original secretary's block timestamp
            log.debug(
                "[SECRETARY ROUTINE] Initializing the block timestamp FOR THE FIRST TIME",
            )
            this.blockTimestamp = getNetworkTimestamp()
            log.debug(
                `[SECRETARY ROUTINE] Block timestamp: ${this.blockTimestamp}`,
            )
        }

        while (this.runSecretaryRoutine) {
            try {
                if (Waiter.isWaiting(Waiter.keys.SET_WAIT_STATUS)) {
                    log.debug(
                        "[SECRETARY ROUTINE] Existing SET_WAIT_STATUS waiter found. Waiting for that one ...",
                    )
                    await Waiter.waitList.get(Waiter.keys.SET_WAIT_STATUS)
                        .promise
                } else {
                    log.debug(
                        "[SECRETARY ROUTINE] Waiting for the set wait status",
                    )
                    await Waiter.wait(
                        Waiter.keys.SET_WAIT_STATUS,
                        this._set_validator_phase_timeout,
                    )
                    log.debug(
                        "[SECRETARY ROUTINE] SET_WAIT_STATUS Lock resolved",
                    )
                }
            } catch (error) {
                log.error(
                    "[SECRETARY ROUTINE] Error waiting for SET_WAIT_STATUS:",
                )

                log.error(error as string)
                if (error instanceof TimeoutError) {
                    // INFO: If the secretary routine times out, we need to handle the nodes that are gone offline
                    // Then release the waiting members
                    // NOTE: To give time for the secretary to check for offline nodes,
                    // we need to give SET_WAIT_STATUS less time than the GREEN_LIGHT waiter
                    // TODO: Adjust the timeouts and test them.

                    log.error(
                        "[SECRETARY ROUTINE] Timeout waiting for SET_WAIT_STATUS",
                    )
                    // NOTE: Not awaited, so the routine keeps taking reports;
                    // one release at a time, and its failure is logged, not thrown.
                    this.startTimeoutRelease()
                }

                if (error instanceof AbortError) {
                    log.warn(
                        "[SECRETARY ROUTINE] AbortError for SET_WAIT_STATUS caught, exiting the secretary routine",
                    )

                    return
                }
            }
        }
    }

    /**
     * Starts releaseAfterTimeout, one at a time. A release holds the lock
     * through its greenlight sends, which can take a while; a timeout that
     * fires meanwhile is queued and rerun once the release finishes, so the
     * next phase is not left waiting for yet another timeout.
     */
    private startTimeoutRelease() {
        if (this.timeoutRelease !== null) {
            log.debug(
                "[SECRETARY ROUTINE] A timeout release is already running, queuing this one",
            )
            this.timeoutReleaseQueued = true
            return
        }
        this.timeoutRelease = this.releaseAfterTimeout()
            .catch(error => {
                log.error(
                    `[SECRETARY ROUTINE] Timeout release failed: ${error}`,
                )
            })
            .finally(() => {
                this.timeoutRelease = null
                if (this.timeoutReleaseQueued) {
                    this.timeoutReleaseQueued = false
                    if (this.runSecretaryRoutine) {
                        this.startTimeoutRelease()
                    }
                }
            })
    }

    /**
     * Releases the members still waiting at our phase after SET_WAIT_STATUS
     * timed out.
     *
     * The offline check can take a while, and members may report a later
     * phase meanwhile. Those are left alone: resetting their wait status
     * would make the next phase time out as well.
     */
    public async releaseAfterTimeout() {
        const waitingMembers = this.getWaitingMembers()
        const stillOnlineMembers =
            await this.handleNodesGoneOffline(waitingMembers)

        const ourPhase = this.ourValidatorPhase.currentPhase
        // Answering ping is not taking part: a member that let the phase time
        // out is not waited for again this round.
        this.markMissedPhase(ourPhase)
        this.releasedPhase = Math.max(this.releasedPhase, ourPhase)
        const notAhead = (pubKey: string) =>
            (this.shard.validationPhases[pubKey]?.currentPhase ?? 0) <=
            ourPhase
        const toRelease = [
            ...new Set(this.getWaitingMembers().concat(stillOnlineMembers)),
        ].filter(notAhead)

        log.debug(
            `[SECRETARY ROUTINE] Releasing the waiting members at phase ${ourPhase}: ${toRelease.length}`,
        )
        if (toRelease.length === 0) {
            return
        }
        await this.releaseWaitingMembers(
            toRelease,
            ourPhase,
            "secretaryRoutine_TIMEOUT",
        )
    }

    /**
     * Handles the nodes that are gone offline
     *
     * INFO: Receives a list of known waiting members
     * We filter the shard members to get the ones that are not in the waiting list
     * We then ping them to check if they are still online
     * If they are not, we mark them unresponsive so the routine stops waiting
     * on them. Shard membership itself is immutable for the round.
     * @param waitingMembers The list of known waiting members
     */
    public async handleNodesGoneOffline(waitingMembers: string[]) {
        log.debug("[SECRETARY ROUTINE] Handling nodes gone offline")
        const maybeOfflineMembers = this.shard.members.filter(
            m => !waitingMembers.includes(m.identity),
        )
        log.debug(
            `Maybe offline members: ${maybeOfflineMembers.map(m => m.identity)}`,
        )

        const promises = maybeOfflineMembers.map(member =>
            member.connection.string || member.isLocalNode
                ? member.connect()
                : Promise.resolve(false),
        )
        const results = await Promise.all(promises)

        const onlineMembers: string[] = []
        for (const [index, isOnline] of results.entries()) {
            const member = maybeOfflineMembers[index]

            if (isOnline) {
                onlineMembers.push(member.identity)
                log.debug(
                    `[SECRETARY ROUTINE] ${member.identity} is still online, will still receive the green light`,
                )
            } else {
                log.debug(
                    `[SECRETARY ROUTINE] ${member.identity} is offline, marking as unresponsive`,
                )

                this.unresponsiveMembers.add(member.identity)
            }
        }

        return onlineMembers
    }

    /**
     * Handles a secretary that stopped serving the round
     *
     * An unreachable secretary (two failed pings) is replaced by the next
     * member and dropped from the shard for this round.
     *
     * With `notServing` the caller saw it miss the release deadline, or fail
     * the phase report through every retry. It is then replaced the same way
     * without the ping, and recorded in `passedOverSecretaries`. Two bounds:
     * never ourselves, and only while the shard without it still holds a
     * quorum. Outside those bounds the ping decides.
     */
    public async handleSecretaryGoneOffline(notServing = false) {
        log.debug("[SECRETARY ROUTINE] Handling secretary going offline")
        if (!this.secretary) {
            log.error(
                "[Consensus] Secretary not found, exiting consensus routine",
            )
            throw new AbortConsensusError(
                "Secretary not found, exiting consensus routine",
            )
        }

        const passOver =
            notServing &&
            !this.checkIfWeAreSecretary() &&
            this.shard.members.length > getCommitteeFloor()

        if (!passOver) {
            const isOnline = await this.secretary.connect()
            log.debug(`Secretary is online: ${isOnline}`)

            if (isOnline) {
                log.debug("Secretary is online, nothing to do")
                return
            }

            // INFO: ping for false negatives
            const isStillOnline = await this.secretary.connect()
            if (isStillOnline) {
                log.debug("Secretary is still online, nothing to do")
                return
            }
        }

        if (this.candidateKey) {
            throw new AbortConsensusError("Cannot replace the secretary after phase 4 candidate release")
        }

        // Under committeeEvidence no member picks a replacement from its own
        // view: the attempt ends and signs the target's pass-over, and the
        // next target is drawn once a quorum signed.
        if (this.passOver && this.evidenceBound()) {
            throw new AbortConsensusError(
                `Secretary ${this.secretary.identity} is not serving block ${this.shard.blockRef}: ending the attempt for its pass-over`,
            )
        }

        if (this.shard.members.length < 2) {
            throw new AbortConsensusError(
                "No committee members available to replace the secretary",
            )
        }

        log.debug(
            "Secretary is offline, electing the second node as the new secretary",
        )

        const exSecretary = this.secretary.identity
        const rest = this.shard.members.filter(m => m.identity !== exSecretary)
        const replacement = (rest.find(m => this.canLead(m)) ?? rest[0]).identity
        // Only the leader entering phase 4 prepared a candidate for release.
        if (
            replacement === getSharedState.publicKeyHex &&
            this.ourValidatorPhase.currentPhase >= TX_SET_PHASE &&
            commitLockActive(this.shard.blockRef) && releasedTxSetActive(this.shard.blockRef)
        ) {
            throw new AbortConsensusError("Cannot take over as secretary during or after phase 4")
        }
        this.shard.secretaryKey = replacement
        if (passOver) {
            this.passedOverSecretaries.add(exSecretary)
            log.warning(
                `[SECRETARY] Secretary ${exSecretary} is not serving block ${this.shard.blockRef} (no release by the deadline, or its phase reports kept failing): replaced for the rest of this attempt, ${this.shard.secretaryKey} leads`,
            )
        }
        // remove secretary from the list of members
        this.shard.members = this.shard.members.filter(
            m => m.identity !== exSecretary,
        )
        delete this.shard.validationPhases[exSecretary]

        if (this.checkIfWeAreSecretary()) {
            // Start the secretary routine
            this.runSecretaryRoutine = true
            this.secretaryRoutine()

            const request: RPCRequest = {
                method: "consensus_routine",
                params: [
                    {
                        method: "getValidatorPhase",
                    },
                ],
            }

            const memberCalls = this.shard.members
                .filter(
                    member =>
                        !this.unresponsiveMembers.has(member.identity) &&
                        (member.connection.string !== "" || member.isLocalNode),
                )
                .map(member =>
                    member
                        .call(request)
                        .then(res => ({ member, res }))
                        .catch(error => ({ member, error })),
                )

            const results = await Promise.all(memberCalls)

            for (const result of results) {
                if ("error" in result) {
                    log.error(
                        `[SECRETARY ROUTINE] Error getting the validator phase from ${result.member.identity}:`,
                        result.error,
                    )
                    continue
                }

                const { member, res } = result
                if (res.result !== 200) {
                    log.error(
                        `[SECRETARY ROUTINE] Error getting the validator phase from ${member.identity}: ${res.result}`,
                    )
                    continue
                }

                const phase = res.response[0] as number
                this.receiveValidatorPhase(member.identity, phase)
            }
        }

        // else {
        //     // TODO: Handle the case where the secretary is offline and we are not the second node
        //     // Send the validator phase to the new secretary

        //     log.debug("We are not the second node. Panicking ...")
        //     process.exit(0)
        // }
    }

    /**
     * Chaos-test helper. Currently unused in production paths.
     *
     * WARNING: process.exit(0) below is intentional — this method exists to
     * simulate an abrupt secretary crash for resilience testing and deliberately
     * bypasses graceful shutdown. Do not wire into production routines without
     * an explicit gating flag.
     *
     * If we're forging block x = 10, kill the node if it is the secretary.
     */
    public async simulateSecretaryGoingOffline() {
        const weAreForgingBlock = this.shard.blockRef === 10
        const weAreSecretary = this.checkIfWeAreSecretary()

        if (weAreForgingBlock && weAreSecretary) {
            log.debug("We are forging block and we are the secretary")
            log.debug("Killing the node using process.exit(0)...")
            process.exit(0)
        }
    }

    /**
     * Chaos-test helper. Currently unused in production paths.
     *
     * WARNING: process.exit(0) below is intentional — this method exists to
     * simulate an abrupt normal-node crash for resilience testing and
     * deliberately bypasses graceful shutdown. Do not wire into production
     * routines without an explicit gating flag.
     *
     * If we're forging block x = 5, kill the node if it is not the secretary.
     */
    public async simulateNormalNodeGoingOffline() {
        const weAreForgingBlock10 = this.shard.blockRef === 5
        const weAreNotTheSecretary = !this.checkIfWeAreSecretary()

        if (weAreForgingBlock10 && weAreNotTheSecretary) {
            log.debug("We are forging block #10 and we are not the secretary")
            log.debug("Killing the node using process.exit(0)...")
            process.exit(0)
        }
    }

    public async simulateNodeBeingLate() {
        // TODO: Delay sending of the validator phase to the secretary
        // and see what happens. Then handle it.
        return
    }

    public async receiveValidatorPhase(memberKey: string, theirPhase: number) {
        log.debug(`OUR PHASE: ${this.ourValidatorPhase.currentPhase}`)
        log.debug(`RECEIVED PHASE: ${theirPhase}`)

        const res = {
            greenlight: false,
        }

        if (!this.shard.validationPhases[memberKey]) {
            // INFO: This happens when a node enters an ongoing consensus
            log.debug(
                "New member trying to enter an ongoing consensus. Doing nothing ...",
            )
            return res
        }

        if (!isKnownPhase(theirPhase)) {
            log.warning(
                `[receiveValidatorPhase] Ignoring unknown phase from ${memberKey}`,
            )
            return res
        }

        this.shard.validationPhases[memberKey].currentPhase = theirPhase
        this.shard.validationPhases[memberKey].phases[theirPhase][1] = true
        this.shard.validationPhases[memberKey].waitStatus = true
        this.unresponsiveMembers.delete(memberKey)
        this.behindMembers.delete(memberKey)
        // Only a report of the phase still being gathered brings a member
        // back: a late report, or one for a phase ahead of ours, would let
        // the member cost the grace again at every later phase.
        if (
            theirPhase === this.ourValidatorPhase.currentPhase &&
            theirPhase > this.releasedPhase
        ) {
            this.missedPhaseMembers.delete(memberKey)
        }

        if (!this.checkIfWeAreSecretary()) {
            log.debug(
                "[receiveValidatorPhase] ⚠️ A non-secretary node is calling this method!",
            )
            log.debug(`Member key: ${memberKey}`)
            log.debug(`Their phase: ${theirPhase}`)
            log.debug(`Our phase: ${this.ourValidatorPhase.currentPhase}`)
            log.debug(
                `SHARD MEMBERS: ${JSON.stringify(
                    this.shard.members.map(m => m.identity),
                    null,
                    2,
                )}`,
            )

            // INFO: Only the secretary should receive this function call!
            // INFO: We should never get in here!
            return res
        }

        // A member behind us, or at a phase whose group release is already
        // done (a validator that restarted, or whose report came late), gets
        // its greenlight now: no other release for that phase is coming, and
        // waiting would keep it out of the round until its own timeout.
        if (
            theirPhase < this.ourValidatorPhase.currentPhase ||
            theirPhase <= this.releasedPhase
        ) {
            log.debug(
                `[SECRETARY ROUTINE] Releasing ${memberKey} at phase ${theirPhase}: behind us or already released`,
            )
            // The answer below can resolve the member's wait before the
            // greenlight call does, so it must carry the peerlist itself.
            if (theirPhase === PEERLIST_PHASE) {
                await this.ensureMergedPeerlist()
            }
            this.releaseWaitingMembers(
                [memberKey],
                theirPhase,
                "receiveValidatorPhase",
            )

            res.greenlight = true
            return res
        }

        return {
            greenlight: await this.releaseWaitingRoutine(true),
        }
    }

    /**
     * A routine that releases waiting members if it's time to do so
     */
    public async releaseWaitingRoutine(resolveWaiter = false) {
        const shouldRelease = this.shouldReleaseWaitingMembers()
        log.debug(
            `[SECRETARY ROUTINE] Should release the waiting members? ${shouldRelease}`,
        )

        // INFO: Check if that peer was the one holding the green light
        if (shouldRelease) {
            if (this.ourValidatorPhase.currentPhase === PEERLIST_PHASE) {
                await this.ensureMergedPeerlist()
            }
            this.releasedPhase = Math.max(
                this.releasedPhase,
                this.ourValidatorPhase.currentPhase,
            )

            // INFO: If we are in the last phase, stop the secretary routine
            if (this.ourValidatorPhase.currentPhase === 6) {
                this.runSecretaryRoutine = false
            }

            if (resolveWaiter) {
                // INFO: Release the waiting members
                Waiter.resolve(Waiter.keys.SET_WAIT_STATUS)
                // The routine's wait restarts for the next phase, so a timeout
                // queued behind a running release is stale; rerunning it would
                // release the next phase before its own wait runs out.
                this.timeoutReleaseQueued = false
            }

            this.clearPhaseGrace()
            this.releaseWaitingMembers([], null, "releaseWaitingRoutine")
            log.debug("[SECRETARY ROUTINE] Released the waiting members")
            return true
        }

        this.armPhaseGrace()
        return false
    }

    /**
     * Once a quorum has reported our phase, gives the rest a short grace and
     * then releases the phase without them. A block needs only the quorum's
     * signatures; a member that reports later is answered on its report.
     */
    private armPhaseGrace() {
        const ourPhase = this.ourValidatorPhase.currentPhase
        if (!this.runSecretaryRoutine || this.releasedPhase >= ourPhase) return
        if (this.phaseGraceTimer !== null && this.phaseGracePhase === ourPhase) {
            return
        }
        const phases = Object.values(this.shard.validationPhases)
        const reported = phases.filter(phase => hasReportedPhase(phase, ourPhase)).length
        if (reported < quorumThreshold(phases.length)) return

        this.clearPhaseGrace()
        this.phaseGracePhase = ourPhase
        this.phaseGraceTimer = setTimeout(() => {
            this.phaseGraceTimer = null
            void this.releaseAfterGrace(ourPhase).catch(error => {
                log.error(
                    `[SECRETARY ROUTINE] Grace release failed: ${getErrorMessage(error)}`,
                )
            })
        }, this._phase_grace_ms)
    }

    private clearPhaseGrace() {
        if (this.phaseGraceTimer !== null) clearTimeout(this.phaseGraceTimer)
        this.phaseGraceTimer = null
        this.phaseGracePhase = 0
    }

    private async releaseAfterGrace(phase: number) {
        if (
            !this.runSecretaryRoutine ||
            this.ourValidatorPhase.currentPhase !== phase ||
            this.releasedPhase >= phase
        ) {
            return
        }
        this.markMissedPhase(phase)
        await this.releaseWaitingRoutine(true)
    }

    /** Records every member that has not reported `phase` as having missed it. */
    private markMissedPhase(phase: number) {
        for (const [pubKey, state] of Object.entries(
            this.shard.validationPhases,
        )) {
            if (pubKey === this.ourKey) continue
            if (hasReportedPhase(state, phase) || this.missedPhaseMembers.has(pubKey)) continue
            this.missedPhaseMembers.add(pubKey)
            log.warning(
                `[SECRETARY ROUTINE] ${pubKey} did not report phase ${phase} of block ${this.shard.blockRef}: not waited for again this round`,
            )
        }
    }

    /**
     * Checks if we can release the waiting members. Checks if all the members are in the same phase as our local node and are waiting for the green light.
     *
     * @returns true if we can release the waiting members, false otherwise
     */
    public shouldReleaseWaitingMembers() {
        const ourPhase = this.ourValidatorPhase.currentPhase

        // The transaction list is ours to release once we hold it: no
        // member's report changes it, so none is waited for. A member that
        // reports phase 4 after this release is answered on its report.
        if (
            ourPhase === TX_SET_PHASE &&
            this.releasedPhase < TX_SET_PHASE &&
            this.ownTxSet !== null
        ) {
            return true
        }

        for (const [pubKey, phase] of Object.entries(
            this.shard.validationPhases,
        )) {
            if (
                this.unresponsiveMembers.has(pubKey) ||
                this.behindMembers.has(pubKey) ||
                this.missedPhaseMembers.has(pubKey)
            ) {
                continue
            }
            if (phase.currentPhase !== ourPhase || !phase.waitStatus) {
                return false
            }
        }

        return true
    }

    /**
     * Sends a greenlight to the waiting members. Pass a list of public keys to release specific members.
     *
     * @param waitingMembers The list of members to release
     */
    public async releaseWaitingMembers(
        waitingMembers: string[] = [],
        phase?: number,
        src?: string,
    ) {
        if (!this.checkIfWeAreSecretary()) {
            log.warn(
                `[SECRETARY ROUTINE] Not releasing waiting members from ${src}: we are not the secretary`,
            )
            return
        }
        log.debug(`RELEASING WAITING MEMBERS FROM: ${src}`)

        if (!phase) {
            phase = this.ourValidatorPhase.currentPhase
        }

        // The merged peerlist travels with the phase 3 greenlight.
        if (phase === PEERLIST_PHASE) await this.ensureMergedPeerlist()
        const peerlist =
            phase === PEERLIST_PHASE ? this.peerlistPayload() ?? undefined : undefined
        // The transaction list travels with the phase 4 greenlight, the
        // same list to every member of the round.
        const released = this.txSetForPhase(phase)
        const candidate = this.candidateForPhase(phase)
        const txSet = candidate !== undefined ? [released, candidate] : released ? [released] : []

        // INFO: Release the waiting members
        // When members are provided, skip check
        if (waitingMembers.length === 0) {
            waitingMembers = this.getWaitingMembers()
        }

        const promises = []
        const contactedMembers: string[] = []

        for (const pubKey of waitingMembers) {
            // The peerlist await above is a gap; a member that reported a
            // later phase during it must keep its wait status.
            const memberPhase = this.shard.validationPhases[pubKey]?.currentPhase
            if (memberPhase !== undefined && memberPhase > phase) {
                log.debug(
                    `[SECRETARY ROUTINE] Not releasing ${pubKey} at phase ${phase}: it already reported phase ${memberPhase}`,
                )
                continue
            }
            const request: RPCRequest = {
                method: "consensus_routine",
                params: [
                    {
                        method: "greenlight",
                        params: [
                            this.shard.blockRef,
                            this.blockTimestamp,
                            phase,
                            peerlist,
                            ...txSet,
                        ],
                    },
                ],
            }

            // INFO: Update the wait status of the member to false
            this.shard.validationPhases[pubKey].waitStatus = false
            const member = this.shard.members.find(m => m.identity === pubKey)
            if (!member || (!member.connection.string && !member.isLocalNode)) {
                log.debug(
                    `[SECRETARY ROUTINE] Skipping greenlight to unreachable member ${pubKey}`,
                )
                continue
            }
            contactedMembers.push(pubKey)
            log.debug(
                `[SECRETARY ROUTINE] Sending greenlight to ${member.identity} with timestamp ${this.blockTimestamp} and phase ${phase}`,
            )
            promises.push(
                member.longCall(request, true, {
                    sleepTime: 250,
                    retries: 4,
                    allowedCodes: [400, 401],
                }),
            )
        }

        const results = await Promise.all(promises)
        this.handleGreenlightResults(contactedMembers, results)

        return true
    }

    /**
     * Logs each member's answer to its greenlight; a 401 means the member
     * follows another secretary.
     */
    private handleGreenlightResults(
        contactedMembers: string[],
        results: RPCResponse[],
    ): void {
        for (const [index, result] of results.entries()) {
            const pubKey = contactedMembers[index]

            if (result.result === 400) {
                log.debug(
                    "[SECRETARY ROUTINE] Received a 400: Consensus not reached",
                )
                log.debug(
                    "The node probably received the green light already via setValidatorPhase response",
                )
                continue
            }

            if (result.result === 200) {
                continue
            }

            if (result.result === 401) {
                // The member follows another secretary: one of us drew the wrong committee.
                this.reportCommitteeMismatch(pubKey, result.extra, "greenlight")
                continue
            }

            log.error(
                `[SECRETARY ROUTINE] Error sending greenlight to ${pubKey} (result=${result?.result}) — skipping this validator and continuing with the round`,
            )
            log.error(`Response: ${JSON.stringify(result)}`)
            // Audit-sweep batch B: was process.exit(1). A single
            // misbehaving validator returning an unexpected HTTP
            // status no longer kills the secretary mid-consensus
            // round. The validator's waitStatus has already been
            // cleared by the time this loop runs, so it does NOT
            // automatically re-enter the wait queue — the round's
            // fallback is the existing `_greenlight_timeout`
            // boundary, which will fire and trigger the standard
            // timeout-recovery path instead of taking the node down
            // with partial round state.
        }
    }

    /**
     * Receives the green light from a validator. Called from the endpoint handler.
     *
     * @param secretaryBlockTimestamp The timestamp of the block proposed by the secretary
     * @param validatorPhase The phase number
     */
    public async receiveGreenLight(
        secretaryBlockTimestamp?: number,
        validatorPhase?: number,
        peerlist?: unknown,
        txSet?: unknown,
        candidate?: unknown,
    ) {
        if (!this.ourValidatorPhase) {
            log.debug("Our phase is undefined, doing nothing")
            return false
        }

        log.debug(`Received green light for phase: ${validatorPhase}`)
        log.debug("---- DIAGNOSTICS ----")
        log.debug(`Our phase: ${this.ourValidatorPhase.currentPhase}`)
        log.debug(`Our blockRef: ${this.shard.blockRef}`)
        log.debug(`Secretary timestamp: ${secretaryBlockTimestamp}`)
        log.debug(`Secretary: ${this.secretary.identity}`)
        log.debug("---- END DIAGNOSTICS ----")

        if (
            secretaryBlockTimestamp !== undefined &&
            secretaryBlockTimestamp !== null &&
            !this.acceptSecretaryTimestamp(secretaryBlockTimestamp, "greenlight")
        ) {
            return false
        }

        // The secretary releases a phase below ours only from a round it
        // started after ours: the round we are in is over.
        if (
            this.isNewerRound(secretaryBlockTimestamp) &&
            validatorPhase < this.ourValidatorPhase.currentPhase
        ) {
            this.leaveSupersededRound(
                secretaryBlockTimestamp,
                `phase ${validatorPhase} greenlight`,
            )
            return true
        }

        if (secretaryBlockTimestamp < this.blockTimestamp) {
            log.debug(
                "Greenlight received for an older block,returning false ...",
            )
            return false
        }

        if (validatorPhase === TX_SET_PHASE && candidate !== undefined &&
            commitLockActive(this.shard.blockRef) && releasedTxSetActive(this.shard.blockRef)) {
            if (secretaryBlockTimestamp !== this.blockTimestamp || !this.candidateSecretary() ||
                !this.keepCandidate(candidate)) return false
        }

        // A released list is the list of one round. We keep it, and let it
        // release our phase 4 wait, only when it names the round we are in;
        // while we do not know our round yet, no list is ours. The answer
        // to our own phase 4 report carries the list of the round it reached.
        if (
            validatorPhase === TX_SET_PHASE &&
            txSet !== undefined &&
            txSet !== null &&
            secretaryBlockTimestamp !== this.blockTimestamp
        ) {
            log.warning(
                `[SECRETARY] Leaving the transaction list of round ${secretaryBlockTimestamp} for block ${this.shard.blockRef}: we are in round ${this.blockTimestamp}`,
            )
            return false
        }

        // INFO: Only assign the block timestamp if it's greater than the current block timestamp
        // NOTE: Stray greenlights from previous rounds need to be ignored
        if (
            secretaryBlockTimestamp &&
            secretaryBlockTimestamp > this.blockTimestamp
        ) {
            this.blockTimestamp = secretaryBlockTimestamp
        }

        if (validatorPhase === PEERLIST_PHASE && isPeerlistPayload(peerlist)) {
            await this.receiveMergedPeerlist(peerlist)
        }
        if (validatorPhase === TX_SET_PHASE) {
            this.receiveTxSet(txSet)
        }

        // The attempt may have ended while the peerlist was checked. Waiter
        // keys are per height and phase, so resolving or holding one now
        // would release the next attempt's wait without that attempt's
        // peerlist.
        if (this.ended) {
            return false
        }

        const waiterKey =
            Waiter.keys.GREEN_LIGHT + this.shard.blockRef + validatorPhase
        log.debug(`Waiter key: ${waiterKey}`)

        if (Waiter.isWaiting(waiterKey)) {
            Waiter.resolve(waiterKey, secretaryBlockTimestamp)
            this.ourValidatorPhase.waitStatus = false
            return true
        }

        if (this.ourValidatorPhase.currentPhase <= validatorPhase) {
            log.debug(`[SECRETARY ROUTINE] Pre-holding the key: ${waiterKey}`)
            log.debug(`Is Waiting for key: ${Waiter.isWaiting(waiterKey)}`)
            log.debug(
                `Waitlist keys: ${JSON.stringify(Array.from(Waiter.waitList.keys()))}`,
            )
            Waiter.preHold(waiterKey, secretaryBlockTimestamp)
            return true
        }

        if (this.ourValidatorPhase.currentPhase > validatorPhase) {
            // INFO: Older greenlight received, ignoring it
            return true
        }

        log.error(
            "[SECRETARY] Received an unexpected green light — ignoring to preserve consensus round",
        )
        log.error(`[SECRETARY] Validator phase: ${validatorPhase}`)
        log.error(
            `[SECRETARY] Our phase: ${this.ourValidatorPhase.currentPhase}`,
        )
        log.error(
            `[SECRETARY] Secretary block timestamp: ${secretaryBlockTimestamp}`,
        )
        log.error(`[SECRETARY] Block timestamp: ${this.blockTimestamp}`)
        return false
    }

    /**
     * Whether the secretary's block timestamp is one we would sign. A value we
     * would refuse at signing is refused here already, so it never becomes the
     * round's timestamp.
     */
    private acceptSecretaryTimestamp(
        timestamp: unknown,
        source: "greenlight" | "getBlockTimestamp" | "phase report answer",
    ): boolean {
        const verdict = checkCosignTimestamp(timestamp, getNetworkTimestamp())
        if (verdict.valid) return true
        log.error(
            `[SECRETARY] Refusing the ${source} timestamp from ${this.secretary?.identity} for block ${this.shard?.blockRef}: ${verdict.reason}`,
        )
        return false
    }

    /** Whether `timestamp` is a round of the secretary started after ours. */
    private isNewerRound(timestamp: unknown): timestamp is number {
        return (
            typeof timestamp === "number" &&
            Number.isFinite(timestamp) &&
            this.blockTimestamp !== null &&
            this.blockTimestamp !== undefined &&
            timestamp > this.blockTimestamp
        )
    }

    /**
     * Ends this attempt's wait for the secretary: it restarted the height in
     * a newer round, and the release this wait expects belongs to a round
     * no member is in any more. Nothing is signed on this path.
     */
    private leaveSupersededRound(timestamp: number, source: string): void {
        if (this.supersededBy === null) {
            log.warning(
                `[SECRETARY] Secretary ${this.secretary?.identity} moved block ${this.shard.blockRef} on to round ${timestamp} (${source}) while we are in round ${this.blockTimestamp}: leaving this attempt to join it`,
            )
        }
        this.supersededBy = Math.max(this.supersededBy ?? 0, timestamp)
        // The key below may already belong to the next attempt.
        if (this.ended) {
            return
        }
        const waiterKey =
            Waiter.keys.GREEN_LIGHT +
            this.shard.blockRef +
            this.ourValidatorPhase.currentPhase
        if (Waiter.isWaiting(waiterKey)) {
            Waiter.resolve(waiterKey, SUPERSEDED_ROUND)
        }
    }

    /**
     * Gets the members that are waiting for the green light
     *
     * @returns The list of members that are waiting for the green light
     */
    public getWaitingMembers() {
        const ourPhase = this.ourValidatorPhase.currentPhase
        const waitingMembers: string[] = []

        for (const [pubKey, phase] of Object.entries(
            this.shard.validationPhases,
        )) {
            if (this.unresponsiveMembers.has(pubKey) || this.behindMembers.has(pubKey)) {
                continue
            }
            if (phase.currentPhase === ourPhase && phase.waitStatus) {
                waitingMembers.push(pubKey)
            }
        }

        return waitingMembers
    }

    /**
     * Sends our local validator phase to the secretary and waits for the green light
     * If resolved, returns the secretary block timestamp
     */
    public async sendOurValidatorPhaseToSecretary(
        retries = 3,
    ): Promise<number | typeof SUPERSEDED_ROUND | null> {
        log.debug("Sending our validator phase to the secretary")
        log.debug(`Our phase: ${this.ourValidatorPhase.currentPhase}`)
        log.debug(`Shard block ref: ${this.shard.blockRef}`)

        if (this.supersededBy !== null) {
            return SUPERSEDED_ROUND
        }

        const waiterKey =
            Waiter.keys.GREEN_LIGHT +
            this.shard.blockRef +
            this.ourValidatorPhase.currentPhase
        const greenlight: Promise<number | null> = Waiter.wait(
            waiterKey,
            this._greenlight_timeout,
        )

        log.debug("Greenlight waiter created")
        log.debug(`Waiter key: ${waiterKey}`)

        const sendStatus = async () => {
            for (let attempt = 1; ; attempt++) {
                const res = await sendStatusOnce()
                if (res !== UNSIGNED_PHASE_REPLY) return res
                if (attempt >= PHASE_REPLY_ATTEMPTS) {
                    return {
                        result: 500,
                        response: "Max retries reached",
                        require_reply: false,
                        extra: null,
                    } as RPCResponse
                }
            }
        }

        const sendStatusOnce = async (): Promise<
            RPCResponse | typeof UNSIGNED_PHASE_REPLY
        > => {
            const phase = this.ourValidatorPhase.currentPhase
            const blockRef = this.shard.blockRef
            const nonce = randomBytes(16).toString("hex")
            // What the secretary's signed answer must name: this report, from us
            const report: PhaseReport = {
                nonce,
                member: getSharedState.publicKeyHex,
                phase,
                seed: this.shard.CVSA,
                blockRef,
            }
            // The last report names what we could not forge of the list; the
            // first, what we could not forge of an earlier list at this
            // height, so a new secretary counts it before it lists.
            const carried = phase === 1 ? [...ownUntakenTxs(blockRef)] : []
            const untaken =
                phase === LAST_PHASE && this.untakenTxs.length > 0
                    ? this.untakenTxs
                    : carried.length > 0
                      ? carried
                      : null
            const request: RPCRequest = {
                method: "consensus_routine",
                params: [
                    {
                        method: "setValidatorPhase",
                        params: [
                            phase,
                            report.seed,
                            blockRef,
                            untaken,
                            nonce,
                        ],
                    },
                ],
            }

            if (!this.secretary) {
                // INFO: Node is running alone, and has kicked itself out of the shard
                return {
                    result: 500,
                    extra: {
                        greenlight: true,
                        timestamp: this.blockTimestamp,
                    },
                } as RPCResponse
            }

            if (
                !this.secretary.connection.string &&
                !this.secretary.isLocalNode
            ) {
                log.debug(
                    `Secretary ${this.secretary.identity} has no connection string, skipping the call`,
                )
                return {
                    result: 500,
                    response: "Secretary unreachable (no connection string)",
                    require_reply: false,
                    extra: null,
                } as RPCResponse
            }

            log.debug("Sending setValidatorPhase request to the secretary")
            log.debug(`Secretary is: ${this.secretary.connection.string}`)
            const secretary = this.secretary
            const res = await secretary.longCall(request, true, {
                retries,
                sleepTime: 250,
                allowedCodes: [400, 401],
            })
            if (
                !phaseReplyNeedsProof(res, secretary, blockRef) ||
                (await phaseReplySignedBy(secretary.identity, report, res))
            ) {
                return res
            }
            log.warning(
                `[SEND OUR VALIDATOR PHASE] Answer (result=${res.result}) is not signed by secretary ${secretary.identity}; reporting again`,
            )
            return UNSIGNED_PHASE_REPLY
        }

        let reReports = 0
        // The handler runs detached from our wait: an attempt it ends must
        // end the wait too, not leave it to the greenlight timeout.
        const handleSendStatusRes = async (res: RPCResponse) => {
            try {
                return await handleSendStatusResOnce(res)
            } catch (error) {
                if (!(error instanceof AbortConsensusError)) throw error
                log.warning(`[SEND OUR VALIDATOR PHASE] ${error.message}`)
                if (!this.ended && Waiter.isWaiting(waiterKey)) {
                    Waiter.resolve<number>(waiterKey, "abortConsensus" as any)
                }
                return null
            }
        }
        const handleSendStatusResOnce = async (res: RPCResponse) => {
            log.debug(
                `Our validator phase (${this.ourValidatorPhase.currentPhase}) sent to the secretary!`,
            )
            log.debug(`Set validator phase response: ${JSON.stringify(res)}`)

            // Waiter keys are per height and phase, not per attempt: an
            // answer reaching an attempt that already ended would resolve
            // the next attempt's wait.
            if (this.ended) {
                return null
            }

            if (!Waiter.isWaiting(waiterKey)) {
                // INFO: The secretary sent the green light for the phase before
                // the setValidatorPhase request returned.
                log.debug(
                    "[SEND OUR VALIDATOR PHASE] Key has already been resolved, doing nothing",
                )
                return null
            }

            if (res.result === 401) {
                if (isCommitteeView(res.extra)) {
                    // The secretary we drew does not have us in its committee.
                    this.reportCommitteeMismatch(
                        this.secretary?.identity ?? "unknown",
                        res.extra,
                        "setValidatorPhase",
                    )
                } else {
                    log.error(
                        `[SEND OUR VALIDATOR PHASE] Secretary refused us: ${JSON.stringify(res)}`,
                    )
                }
                Waiter.resolve<number>(waiterKey, "abortConsensus" as any)
                return null
            }

            if ([400, 500].includes(res.result)) {
                const secretaryUnreachable =
                    res.result === 500 || res.response === "Max retries reached"

                if (!secretaryUnreachable) {
                    // NOTE: A 400 is returned if the block reference is
                    // lower than the secretary's block reference
                    log.debug(
                        "[SEND OUR VALIDATOR PHASE] Secretary rejected the setValidatorPhase request",
                    )
                    Waiter.resolve<number>(waiterKey, "abortConsensus" as any)
                    return null
                }

                log.debug(
                    "[SEND OUR VALIDATOR PHASE] Secretary unreachable, checking if it went offline",
                )
                const previousSecretary = this.shard.secretaryKey
                // The report failed through every retry: whatever a ping
                // says, this secretary is not taking phase reports.
                await this.handleSecretaryGoneOffline(true)

                if (
                    this.shard.secretaryKey !== previousSecretary &&
                    Waiter.isWaiting(waiterKey)
                ) {
                    log.debug(
                        "[SEND OUR VALIDATOR PHASE] Resending our phase to the new secretary",
                    )
                    const retryRes = await sendStatus()
                    return await handleSendStatusRes(retryRes)
                }

                if (Waiter.isWaiting(waiterKey)) {
                    log.debug(
                        "[SEND OUR VALIDATOR PHASE] Secretary unchanged, aborting this round",
                    )
                    Waiter.resolve<number>(waiterKey, "abortConsensus" as any)
                }
                return null
            }

            log.debug(
                `[SEND OUR VALIDATOR PHASE] SendStatus callback got response: ${JSON.stringify(res)}`,
            )

            if (isCommitteeView(res.extra) && res.extra.reason === "seedMismatch") {
                // INFO: Logs parts used to create the current CVSA
                await getCommonValidatorSeed(null, (message: string) => {
                    log.error(message)
                })
                this.reportCommitteeMismatch(
                    this.secretary?.identity ?? "unknown",
                    res.extra,
                    "setValidatorPhase seed",
                )
                Waiter.resolve<number>(waiterKey, "abortConsensus" as any)
                return null
            }

            // INFO: Extract the greenlight status and resolve the waiter
            const greenlight = Boolean(res.extra.greenlight) || false
            const timestamp = Number(res.extra.timestamp) || null
            // const blockRef = res.extra.blockRef

            // Our report reached a round the secretary started after ours,
            // which holds no place for this attempt.
            if (
                res.extra.blockRef === this.shard.blockRef &&
                this.isNewerRound(timestamp) &&
                this.acceptSecretaryTimestamp(timestamp, "phase report answer")
            ) {
                this.leaveSupersededRound(timestamp, "phase report answer")
                return null
            }

            if (greenlight && !this.secretary?.isLocalNode) {
                // The answer is not signed by the secretary: it only tells us
                // the release is out. The round's timestamp, peerlist and
                // transaction list come with the secretary's greenlight call,
                // which checks the sender. If that call does not arrive, a
                // second report makes the secretary send it again.
                log.debug(
                    "[SEND OUR VALIDATOR PHASE] Phase released; waiting for the secretary's greenlight call",
                )
                if (reReports < GREENLIGHT_CALL_REREPORTS) {
                    reReports++
                    setTimeout(() => {
                        if (this.ended || !Waiter.isWaiting(waiterKey)) return
                        sendStatus()
                            .then(handleSendStatusRes)
                            .catch((error: Error) => {
                                log.error(
                                    `Error reporting our validator phase again: ${error}`,
                                )
                            })
                    }, GREENLIGHT_CALL_WAIT_MS)
                }
                return null
            }

            if (greenlight) {
                log.debug(
                    "[SEND OUR VALIDATOR PHASE] SendStatus callback received greenlight",
                )
                log.debug(`Response.extra: ${JSON.stringify(res.extra)}`)

                if (this.mergedPeerlist === null && isPeerlistPayload(res.extra.peerlist)) {
                    await this.receiveMergedPeerlist(res.extra.peerlist)
                    if (this.ended) {
                        return null
                    }
                }
                // As with the peerlist: this answer can resolve our wait
                // before the greenlight call does, so it carries the list.
                if (this.ourValidatorPhase.currentPhase === TX_SET_PHASE) {
                    this.receiveTxSet(res.extra.txSet)
                }

                // INFO: Resolve the waiter with the timestamp
                return Waiter.resolve<number>(waiterKey, timestamp)
            }

            return null
        }

        // INFO: Send the request and handle the response non-blocking

        try {
            sendStatus()
                .then(handleSendStatusRes)
                .catch((error: Error) => {
                    log.error(
                        `Error sending our validator phase to the secretary: ${error}`,
                    )
                    console.error(error)
                })
            // INFO: Wait for the green light
            log.debug("[SEND OUR VALIDATOR PHASE] Waiting for the green light")
            const greenlightRes = await greenlight
            log.debug(
                `[SEND OUR VALIDATOR PHASE] Green light waiter resolved with: ${greenlightRes}`,
            )
            return greenlightRes
        } catch (error) {
            log.error(`Error waiting for the green light: ${error}`)
            if (error instanceof TimeoutError) {
                log.warning(
                    "[SEND OUR VALIDATOR PHASE] Timeout waiting for green light",
                )
            }

            if (error instanceof AbortError) {
                log.debug(
                    "[SEND OUR VALIDATOR PHASE] AbortError caught, resolving with null",
                )

                return null
            }

            // The attempt ended while it waited: nothing is left to recover,
            // and the waiter key may already belong to the next attempt.
            if (this.ended) {
                return null
            }

            // The deadline passed without a release. A secretary that runs
            // the round releases on its own timeout well inside it, so this
            // one is not serving the phase, whether or not it answers ping.
            const previousSecretary = this.shard.secretaryKey
            await this.handleSecretaryGoneOffline(true)

            if (this.shard.secretaryKey !== previousSecretary && !this.ended) {
                // Report to the new secretary and wait for its release of
                // this phase: it carries the round's timestamp and, at the
                // peerlist phase, the merged peerlist no block is forged
                // without. As at phase 1, it may still be starting its
                // routine, hence the longer retry budget.
                return await this.sendOurValidatorPhaseToSecretary(
                    Math.max(retries, 5),
                )
            }

            // INFO: Resend the request and handle the response
            const res = await sendStatus()
            return await handleSendStatusRes(res)
        }
    }

    public async endConsensusRoutine() {
        log.debug("Ending the consensus routine")
        this.ended = true
        this.passOverIfNoBlock()
        let manager: SecretaryManager = null

        if (this.shard) {
            manager = SecretaryManager.instances.get(this.shard.blockRef)
        }

        if (manager) {
            manager.runSecretaryRoutine = false
            const filter = (key: string) =>
                key.includes("greenLight" + this.shard.blockRef)

            const waiterKeys = Array.from(Waiter.waitList.keys()).filter(filter)
            const waiters = waiterKeys.map(key => Waiter.wait(key))

            try {
                await Promise.all(waiters)
            } catch (error) {
                log.error(
                    `[SECRETARY] Error waiting for hanging greenlights: ${error instanceof Error ? error.message : String(error)} — continuing with pre-held cleanup`,
                )
            }

            Waiter.preHeld
                .keys()
                .filter(filter)
                .forEach(key => Waiter.preHeld.delete(key))
        }

        // INFO: Delete pre-held keys for ended consensus round

        log.debug("[SECRETARY ROUTINE] Secretary routine finished 🎉")

        Waiter.abort(Waiter.keys.SET_WAIT_STATUS)

        for (const [key, instance] of SecretaryManager.instances) {
            if (instance === this) SecretaryManager.instances.delete(key)
        }

        // SecretaryManager.instance = null
        // TODO: Abort all waiters

        // INFO: Resolve all hanging waiters
        // if (Waiter.isWaiting(Waiter.keys.GREEN_LIGHT)) {
        //     log.debug(
        //         "GREEN_LIGHT waiter found WHEN ENDING THE CONSENSUS ..., KILLING IT it",
        //     )
        //     Waiter.abort(Waiter.keys.GREEN_LIGHT)
        // }

        // if (Waiter.isWaiting(Waiter.keys.SET_WAIT_STATUS)) {
        //     log.debug(
        //         "SET_WAIT_STATUS waiter found WHEN ENDING THE CONSENSUS ..., KILLING IT it",
        //     )
        //     Waiter.abort(Waiter.keys.SET_WAIT_STATUS)
        // }
    }

    // SECTION Methods called by the shard members
    /**
     * Setting the status of a phase for the local validator
     *
     * @param phase The phase number
     * @param status The boolean value to set
     */
    async setOurValidatorPhase(phase: number, status: boolean) {
        log.debug(`[setOurValidatorPhase] Setting our phase to: ${phase}`)
        // INFO: Update the current phase and the status of the phase
        this.ourValidatorPhase.currentPhase = phase
        this.ourValidatorPhase.phases[phase][1] = status
        this.ourValidatorPhase.waitStatus = true
    }

    /** Whether `identity`, keyed as the peer table keys it, is a member of a round this node holds. */
    public static isRoundMember(identity: string): boolean {
        for (const manager of SecretaryManager.instances.values()) {
            if (manager.shard?.members?.some(m => m.identity === identity)) return true
        }
        return false
    }

    /** Shard of the running round for the next block, or null if no round is running. */
    public static runningShard(): Peer[] | null {
        const manager = SecretaryManager.instances.get(
            getSharedState.lastBlockNumber + 1,
        )
        if (!manager || manager.ended || !manager.shard?.members?.length) {
            return null
        }
        return manager.shard.members
    }

    // ANCHOR Singleton logic
    public static getInstance(
        blockRef?: number,
        initialize = false,
    ): SecretaryManager {
        // INFO: If blockRef is not provided, use the last block number + 1
        // ie. assume we're using this instance for latest block
        if (!blockRef) {
            blockRef = getSharedState.lastBlockNumber + 1
        }

        const existing = SecretaryManager.instances.get(blockRef)

        if (!existing || (existing.ended && initialize)) {
            if (initialize) {
                for (const key of SecretaryManager.instances.keys()) {
                    if (key <= getSharedState.lastBlockNumber) {
                        SecretaryManager.instances.delete(key)
                    }
                }
                SecretaryManager.instances.set(blockRef, new SecretaryManager())
            } else {
                log.debug(
                    `[SECRETARY] No manager instance for block ${blockRef}. Known blocks: ${JSON.stringify(
                        Array.from(SecretaryManager.instances.keys()),
                    )}`,
                )
                return null
            }
        }

        return SecretaryManager.instances.get(blockRef)
    }

    /**
     * Files this instance under `shard.blockRef`, dropping any stale key it was
     * registered with.
     *
     * consensusRoutine registers the instance under the block ref it samples
     * before syncing, but `shard.blockRef` is derived after the sync. If the
     * node ingested a block in between, the two diverge — and every message on
     * the wire (greenlight, setValidatorPhase) carries `shard.blockRef`, so
     * lookups from the request handlers miss.
     */
    private registerUnderShardBlockRef() {
        for (const [key, instance] of SecretaryManager.instances) {
            if (instance === this && key !== this.shard.blockRef) {
                SecretaryManager.instances.delete(key)
                log.warning(
                    `[SECRETARY] Re-keyed the manager instance from block ${key} to ${this.shard.blockRef}`,
                )
            }
        }

        SecretaryManager.instances.set(this.shard.blockRef, this)
    }

    /**
     * Gets the block timestamp from the secretary
     *
     * @returns The block timestamp or null if there was an error
     */
    public async getSecretaryBlockTimestamp() {
        const request: RPCRequest = {
            method: "consensus_routine",
            params: [{ method: "getBlockTimestamp" }],
        }

        const res = await this.secretary.call(request)

        if (res.result === 200) {
            const timestamp = res.response[0]
            if (!this.acceptSecretaryTimestamp(timestamp, "getBlockTimestamp")) {
                return null
            }
            this.blockTimestamp = timestamp as number
            return this.blockTimestamp
        }

        log.error(
            `[SECRETARY MANAGER] Error getting the block timestamp from the secretary: ${res.result}`,
        )
        return null
    }
}
