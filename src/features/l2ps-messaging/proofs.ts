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

/** Query parameter carrying the client's nonce for the node's signed `hello`. */
export const HELLO_NONCE_PARAM = "hello"
const HELLO_NONCE = /^[0-9a-f]{32}$/

export function isHelloNonce(value: unknown): value is string {
    return typeof value === "string" && HELLO_NONCE.test(value)
}

/**
 * The string the node signs in `hello`, with the key it names: it proves the
 * key is the node's, over the client's fresh nonce, so a server that only
 * claims another node's key is caught before the client signs anything for it.
 */
export function helloProofMessage(
    nodeKey: string,
    session: string,
    nonce: string,
): string {
    return `${PROOF_DOMAIN}:hello:${nodeKey}:${session}:${nonce}`
}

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
