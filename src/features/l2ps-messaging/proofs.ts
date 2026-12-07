/**
 * The strings an L2PS messaging client signs to prove it holds its key.
 *
 * Each names the node (its identity key) and the server session (random per
 * process, sent in the `hello` frame), so a proof captured on one node is not
 * accepted by another node hosting the same subnet, nor by the same node
 * after a restart cleared its replay memory. Each names the subnet, so a
 * proof for one subnet is not accepted on another.
 */

export const PROOF_DOMAIN = "l2ps-im:v2"

export function registerProofMessage(
    nodeKey: string,
    session: string,
    l2psUid: string,
    publicKey: string,
    timestamp: number,
): string {
    return `${PROOF_DOMAIN}:register:${nodeKey}:${session}:${l2psUid}:${publicKey}:${timestamp}`
}

export function historyProofMessage(
    nodeKey: string,
    session: string,
    l2psUid: string,
    peerKey: string,
    timestamp: number,
): string {
    return `${PROOF_DOMAIN}:history:${nodeKey}:${session}:${l2psUid}:${peerKey}:${timestamp}`
}
