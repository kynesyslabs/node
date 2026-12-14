import * as forge from "node-forge"
import { RPCResponse } from "@kynesyslabs/demosdk/types"

export type AuthMessage = [
    string,
    forge.pki.ed25519.NativeBuffer,
    forge.pki.ed25519.BinaryBuffer,
]

/**
 * The legacy `auth` handshake is retired: peers sign every request
 * (peerHttpAuth.ts, the Omni auth block), and no client sends it. It used to
 * read the node key, run a pure-JS signature check and add the claimed
 * address to the peer list, all for an unsigned request; it now answers
 * without doing any of that.
 */
export async function manageAuth(_data: unknown): Promise<RPCResponse> {
    return {
        result: 410,
        response: "Gone",
        require_reply: false,
        extra: "auth is retired: peers authenticate each request with signed headers",
    }
}
