import axios from "axios"

import { Config } from "src/config"

/**
 * Axios options that stop reading a peer's reply past the largest one the
 * protocol sends: the mempool merge answers with a whole pool, so a reply
 * gets the same ceiling as a peer request body (`RPC_PEER_MAX_BODY_BYTES`).
 * Without them axios buffers and parses any size before a caller sees it.
 */
export function peerReplyLimits(
    maxBytes: number = Config.getInstance().server.rpcPeerMaxBodyBytes,
): { maxContentLength: number; maxBodyLength: number } {
    return { maxContentLength: maxBytes, maxBodyLength: maxBytes }
}

/** True when axios gave up on a reply for being over `peerReplyLimits`. */
export function isReplyTooLarge(error: unknown): boolean {
    return (
        axios.isAxiosError(error) &&
        error.code === "ERR_BAD_RESPONSE" &&
        /maxContentLength/.test(error.message)
    )
}
