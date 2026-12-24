import { peerIdentityKey } from "src/libs/network/peerHttpAuth"

/**
 * Whether this node may dial the gossip address `identity` advertised: only
 * a seed's or a validator's. A verified hello proves the key, not that its
 * holder has a seat, so anyone could otherwise make this node open
 * connections, from its own address, to an endpoint of their choosing.
 */
export async function mayDialGossipOf(identity: string | undefined): Promise<boolean> {
    if (!identity) return false
    const key = peerIdentityKey(identity)
    const { PeerManager } = await import("src/libs/peer")
    if (PeerManager.getInstance().getSeedPeers().some(seed => seed.identity === key)) {
        return true
    }
    // Whoever the consensus merge admits: the staked set, or on a
    // development network without validator rows, the peers it knows.
    const { isMergePeerEligible } = await import("src/libs/consensus/mergePeerEligibility")
    return isMergePeerEligible(key)
}
