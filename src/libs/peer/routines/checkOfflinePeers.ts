import log from "src/utilities/logger"
import PeerManager from "../PeerManager"
import { OFFLINE_RECHECK_CONCURRENCY, forEachBounded } from "../peerTableLimits"
import { getSharedState } from "src/utilities/sharedState"

// REVIEW Check offline peers asynchronously
export default async function checkOfflinePeers(): Promise<void> {
    // INFO add a reentrancy check
    if (getSharedState.inPeerRecheckLoop) {
        return
    }

    getSharedState.inPeerRecheckLoop = true
    const now = Date.now()

    if (
        now - getSharedState.lastPeerRecheck <
        getSharedState.peerRecheckSleepTime
    ) {
        getSharedState.inPeerRecheckLoop = false
        return
    }

    log.info("[PEER RECHECK] Checking offline peers")
    getSharedState.lastPeerRecheck = now
    const peerman = PeerManager.getInstance()

    await peerman.refreshValidatorKeys()
    const expired = peerman.expireOfflinePeers(now)
    if (expired > 0) log.info(`[PEER RECHECK] Dropped ${expired} peers offline too long`)

    // A bounded number of hellos at a time, and the lists in their replies
    // are not followed: a recheck only learns whether these keys are back.
    const offlinePeers = peerman.getOfflinePeers()
    const checkPromises = [
        forEachBounded(Object.values(offlinePeers), OFFLINE_RECHECK_CONCURRENCY, offlinePeer =>
            PeerManager.sayHelloToPeer(offlinePeer, false, false),
        ),
    ]

    // Online peers that went silent get one ping; a failure moves them to
    // the offline table so the hello above recovers them later.
    const quietPeers = peerman.getQuietPeers()
    const probePromises = quietPeers.map(async quietPeer => {
        const alive = await quietPeer.connect()
        if (alive) {
            // The probe is the proof of life here; do not depend on the
            // transport having refreshed it.
            peerman.updatePeerLastSeen(quietPeer.identity)
        } else {
            log.warning(
                `[PEER RECHECK] ${quietPeer.identity} @ ${quietPeer.connection.string} silent for ${Math.round((now - (quietPeer.status.timestamp ?? 0)) / 1000)}s and not answering: marking offline`,
            )
            PeerManager.markPeerOffline(quietPeer)
        }
    })

    await Promise.all([...checkPromises, ...probePromises])
    getSharedState.inPeerRecheckLoop = false
    log.info(
        `[PEER RECHECK] Finished checking ${Object.keys(offlinePeers).length} offline and ${quietPeers.length} quiet peers`,
    )
}
