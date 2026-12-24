import { Peer, PeerManager } from "src/libs/peer"
import { getSharedState } from "src/utilities/sharedState"
import { getStakedSet } from "src/libs/consensus/stakedSet"
import log from "src/utilities/logger"
import { validatorsRequired } from "@/config/requireValidators"

let vetoActive = false

export const DISCREDIT_MS = 60_000

// Peers that could not serve a height credited to them. Until the entry
// expires or the peer serves us blocks, only its corroborated sync state
// counts. The whole claim is ignored, not just the failed height, so
// re-advertising one block higher buys nothing.
const discredited = new Map<string, number>()

// Heights a peer backed by serving a quorum-verified child of our head.
// peer.sync (handleUpdatePeerSyncData) and the gossip height
// (advertisedHeight) count only up to our head, so these and a catch-up in
// progress are the only heights above it that count: without them a
// lagging node never sees the network ahead.
const verifiedClaims = new Map<string, number>()

/**
 * A catch-up mark ends this long after the later of: the height probe's last
 * verified block of the peer (or the probe holding syncLock for it), or the
 * last block fast sync applied from the peer.
 */
export const CATCH_UP_IDLE_MS = 30_000

// Peers whose quorum-verified blocks above our head we are adopting while
// they claim more: their claim and when the mark was last set or renewed.
// Kept in memory only. Each counts up to one sync batch above our head,
// never past its claim, until the catch-up ends (endCatchUp), the peer fails
// to serve (discreditAdvertisedHeight) or CATCH_UP_IDLE_MS pass with neither
// a block of it verified by the probe (markCatchUp) nor one applied by fast
// sync (renewCatchUp).
const catchingUp = new Map<string, { claim: number; at: number }>()

/**
 * The peer's signed gossip height, counted up to our own head. A heights
 * record above it reaches the height probe (handleUpdatePeerSyncData),
 * which credits the blocks it verifies through creditVerifiedHeight.
 */
function advertisedHeight(peer: Peer): number {
    return Math.min(peer.gossip?.height ?? 0, getSharedState.lastBlockNumber)
}

/** `peer` served a verified block above our head while claiming `height`. */
export function creditVerifiedHeight(peer: Peer, height: number): void {
    const key = peer.identity.toLowerCase()
    verifiedClaims.set(key, Math.max(verifiedClaims.get(key) ?? 0, height))
    discredited.delete(key)
}

/**
 * A block `peer` served verified with quorum while it claims `claim` above
 * it: the peer stays ahead of our head until its catch-up ends.
 */
export function markCatchUp(peer: Peer, claim: number, now = Date.now()): void {
    catchingUp.set(peer.identity.toLowerCase(), { claim, at: now })
}

/** The catch-up from `peer` reached its claim or stopped. */
export function endCatchUp(peer: Peer): void {
    catchingUp.delete(peer.identity.toLowerCase())
}

/**
 * One sync batch (batchSyncBlockSize) above our head, up to the claim, while
 * a catch-up is live. Fast sync still verifies every block it adopts.
 */
function catchUpHeight(key: string, now: number): number {
    const mark = catchingUp.get(key)
    if (!mark) return 0
    if (mark.at + CATCH_UP_IDLE_MS <= now) {
        catchingUp.delete(key)
        return 0
    }
    return Math.min(
        getSharedState.lastBlockNumber + getSharedState.batchSyncBlockSize,
        mark.claim,
    )
}

/**
 * Records that `peer` failed to serve blocks it advertised. A peer that
 * is really ahead serves them on a later attempt and is credited again.
 */
export function discreditAdvertisedHeight(peer: Peer): void {
    const key = peer.identity.toLowerCase()
    catchingUp.delete(key)
    // Only a verified height can be above our head
    const height = Math.max(
        advertisedHeight(peer),
        verifiedClaims.get(key) ?? 0,
    )
    if (height <= getSharedState.lastBlockNumber) return
    // A later probe has to verify the claim again
    verifiedClaims.delete(key)
    discredited.set(key, Date.now() + DISCREDIT_MS)
    log.warning(
        `[networkAheadVeto] ${peer.identity} advertised height ${height} but could not serve it; ignoring its claims for ${DISCREDIT_MS / 1000}s`,
    )
}

/**
 * Fast sync applied a quorum-verified block from `peer`: a live catch-up from
 * it goes on. A lapsed or ended catch-up stays ended, and a discredit stays.
 */
export function renewCatchUp(peer: Peer, now = Date.now()): void {
    const mark = catchingUp.get(peer.identity.toLowerCase())
    if (mark && mark.at + CATCH_UP_IDLE_MS > now) mark.at = now
}

/**
 * `peer` served a batch, so its advertised height counts again. Fast sync
 * applied it verified, so a live catch-up from it goes on (renewCatchUp).
 */
export function creditAdvertisedHeight(peer: Peer): void {
    discredited.delete(peer.identity.toLowerCase())
    renewCatchUp(peer)
}

export function clearDiscreditedHeights(): void {
    discredited.clear()
    verifiedClaims.clear()
    catchingUp.clear()
}

/**
 * The height this peer is believed to be at, discredited claims excluded.
 * A gossip height above our head counts only once its blocks verify, or
 * as up to one sync batch above our head while a catch-up from the peer is
 * live.
 */
export function credibleHeight(peer: Peer, now = Date.now()): number {
    const corroborated = peer.sync.block ?? 0
    const key = peer.identity.toLowerCase()
    const until = discredited.get(key)
    if (until !== undefined) {
        if (until > now) return corroborated
        discredited.delete(key)
    }
    return Math.max(
        corroborated,
        advertisedHeight(peer),
        verifiedClaims.get(key) ?? 0,
        catchUpHeight(key, now),
    )
}

/**
 * The height `peer` itself claims: its sync record, its gossip height as
 * advertised (not capped at our head), its verified heights and the claim of
 * a live catch-up from it (markCatchUp, which carries it with gossip off),
 * or its sync record alone while discredited. Read only by fast sync's
 * tail-child check (fetchChildBlock), which decides whether a batch tail the
 * peer served is stored now or with its child in a later batch. Whether the
 * network is ahead is credibleHeight's to say.
 */
export function claimedHeight(peer: Peer, now = Date.now()): number {
    const corroborated = peer.sync.block ?? 0
    const key = peer.identity.toLowerCase()
    if ((discredited.get(key) ?? 0) > now) return corroborated
    const mark = catchingUp.get(key)
    return Math.max(
        corroborated,
        peer.gossip?.height ?? 0,
        verifiedClaims.get(key) ?? 0,
        mark && mark.at + CATCH_UP_IDLE_MS > now ? mark.claim : 0,
    )
}

export async function getAheadValidatorPeers(): Promise<Peer[]> {
    const ourBlock = getSharedState.lastBlockNumber
    const onlinePeers = await PeerManager.getInstance().getOnlinePeers()
    // peer.sync and the gossip height count only up to our own head: a
    // peer is ahead once the height probe has verified a block of it above
    // our head (creditVerifiedHeight), and while a catch-up from it is live
    // (markCatchUp).
    const now = Date.now()
    const aheadPeers = onlinePeers.filter(
        peer => credibleHeight(peer, now) > ourBlock,
    )

    if (aheadPeers.length === 0) {
        return []
    }

    const validatorAddresses = await getStakedSet()
    if (validatorAddresses.size === 0) {
        // Same bootstrap edge case guarded in peerlistMerge/getShard: with no
        // validator set to filter against, ANY peer claiming a higher block
        // can veto forging or abort a round before voting. Surface it rather
        // than falling back silently.
        if (validatorsRequired()) {
            throw new Error(
                "[networkAheadVeto] no active validators AND DEMOS_REQUIRE_VALIDATORS=true; refusing to operate",
            )
        }
        log.warning(
            "[networkAheadVeto] SECURITY: no active validators in DB; vetoing on unfiltered " +
                "ahead-peers. This is only acceptable on development networks.",
        )
        return aheadPeers
    }

    return aheadPeers.filter(peer =>
        validatorAddresses.has(peer.identity.toLowerCase()),
    )
}

export async function isNetworkAhead(context: string): Promise<boolean> {
    const aheadPeers = await getAheadValidatorPeers()

    if (aheadPeers.length === 0) {
        if (vetoActive) {
            vetoActive = false
            log.info(
                `[networkAheadVeto] Veto lifted at block ${getSharedState.lastBlockNumber}`,
            )
        }
        return false
    }

    vetoActive = true
    log.warning(
        `[networkAheadVeto] (${context}) Deferring consensus at block ${getSharedState.lastBlockNumber}: ` +
            `${aheadPeers.length} validator peer(s) ahead: ` +
            JSON.stringify(
                aheadPeers.map(peer => ({
                    peer: peer.connection.string,
                    block: peer.sync.block,
                    advertised: peer.gossip?.height ?? null,
                })),
            ),
    )

    try {
        const { getMetricsService } = await import("@/features/metrics")
        getMetricsService().incrementCounter(
            "consensus_network_ahead_veto_total",
            { context },
            1,
        )
    } catch (error) {
        log.debug("[networkAheadVeto] Metrics unavailable: " + error)
    }

    return true
}
