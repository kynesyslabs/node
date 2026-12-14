import type { Socket } from "net"

import { ERROR_CODE_POOL_CAPACITY } from "../constants"
import { MessageFramer } from "../transport/MessageFramer"
import { CONNECTION_REPLY_SEQUENCE } from "../transport/types"

/**
 * The pool decides who gets a slot: at its cap it may evict a free-key
 * connection for a newcomer, or refuse it with a reply. The listening
 * socket's own limit is only a file-descriptor backstop, far above the
 * pool's cap, so refused and evicted sockets still closing cannot fill it
 * and keep a reconnecting validator from reaching the pool.
 */
export const NATIVE_SOCKET_BACKSTOP = 1024

export function nativeSocketCap(maxConnections: number): number {
    return Math.max(maxConnections * 4, maxConnections + NATIVE_SOCKET_BACKSTOP)
}

/** How long a refused socket may take to read its refusal before it is cut. */
const REFUSAL_FLUSH_MS = 500

const capacityPayload = Buffer.from(
    JSON.stringify({ error: "Connection limit reached", code: ERROR_CODE_POOL_CAPACITY }),
)

export function isCapacityRefusal(payload: Buffer): boolean {
    return payload.equals(capacityPayload)
}

/**
 * Close a socket the server has no room for, telling the peer first: the
 * refusal comes before the server read anything, so the peer knows no
 * handler ran and may send its request another way. A silent close would
 * leave it unable to tell this from a peer that acted and then went away.
 */
export function refuseAtCapacity(socket: Socket): void {
    const payload = capacityPayload
    const frame = MessageFramer.encodeMessage(
        { version: 1, opcode: 0xff, sequence: CONNECTION_REPLY_SEQUENCE, payloadLength: payload.length },
        payload,
    )
    socket.pause()
    socket.end(frame)
    setTimeout(() => socket.destroy(), REFUSAL_FLUSH_MS).unref?.()
}
