/**
 * Which pool a UD resolution is counted in: the anonymous node call, RPC or
 * gossip admission, or a merge or rebuild check (no pool).
 */
export type UdLane = "public" | "admission" | "consensus"

export interface UdCaller {
    lane: UdLane
    /** Who asked: the client IP for the node call, the tx sender at admission. */
    client?: string
}
