import type { Socket } from "net"

import { ERROR_CODE_POOL_CAPACITY } from "../constants"
import { MessageFramer } from "../transport/MessageFramer"
import { CONNECTION_REPLY_SEQUENCE } from "../transport/types"

/**
 * Room above the pool's connection cap for the listening socket's own limit:
 * at the cap the server must still hand a newcomer to the pool, which may
 * evict a free-key connection for it; a native limit equal to the cap would
 * drop the socket before that check runs.
 */
export const NATIVE_SOCKET_HEADROOM = 64

export function nativeSocketCap(maxConnections: number): number {
    return maxConnections + NATIVE_SOCKET_HEADROOM
}

/** How long a refused socket may take to read its refusal before it is cut. */
const REFUSAL_FLUSH_MS = 2_000

/**
 * Close a socket the server has no room for, telling the peer first: the
 * refusal comes before the server read anything, so the peer knows no
 * handler ran and may send its request another way. A silent close would
 * leave it unable to tell this from a peer that acted and then went away.
 */
export function refuseAtCapacity(socket: Socket): void {
    const payload = Buffer.from(
        JSON.stringify({ error: "Connection limit reached", code: ERROR_CODE_POOL_CAPACITY }),
    )
    const frame = MessageFramer.encodeMessage(
        { version: 1, opcode: 0xff, sequence: CONNECTION_REPLY_SEQUENCE, payloadLength: payload.length },
        payload,
    )
    socket.pause()
    socket.end(frame)
    setTimeout(() => socket.destroy(), REFUSAL_FLUSH_MS).unref?.()
}
