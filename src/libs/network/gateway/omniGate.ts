import { OmniOpcode } from "src/libs/omniprotocol/protocol/opcodes"
import type { ReceiveContext } from "src/libs/omniprotocol/types/message"
import { gateEnabled, isLoopbackAddress } from "./gatewayNetwork"
import { isUngatedRpc } from "./gatewayPolicy"

/**
 * OmniProtocol opcodes served without a gateway: the handshake and protocol
 * frames, peer discovery, sync, consensus, the L2PS participant sync and the
 * sudo opcodes. NODE_CALL is open here and gated by the method it carries.
 * OmniPoint speaks HTTP only, so every other opcode is served to validators
 * and this host alone on a gated network.
 */
const OPEN_OPCODES: ReadonlySet<number> = new Set([
    OmniOpcode.PING,
    OmniOpcode.HELLO_PEER,
    OmniOpcode.NODE_CALL,
    OmniOpcode.GET_PEERLIST,
    OmniOpcode.GET_PEER_INFO,
    OmniOpcode.MEMPOOL_SYNC,
    OmniOpcode.MEMPOOL_MERGE,
    OmniOpcode.PEERLIST_SYNC,
    OmniOpcode.BLOCK_SYNC,
    OmniOpcode.GET_BLOCKS,
    OmniOpcode.GET_BLOCK_BY_NUMBER,
    OmniOpcode.CONSENSUS_GENERIC,
    OmniOpcode.PROPOSE_BLOCK_HASH,
    OmniOpcode.VOTE_BLOCK_HASH,
    OmniOpcode.BROADCAST_BLOCK,
    OmniOpcode.GET_COMMON_VALIDATOR_SEED,
    OmniOpcode.GET_VALIDATOR_TIMESTAMP,
    OmniOpcode.SET_VALIDATOR_PHASE,
    OmniOpcode.GET_VALIDATOR_PHASE,
    OmniOpcode.GREENLIGHT,
    OmniOpcode.GET_BLOCK_TIMESTAMP,
    OmniOpcode.VALIDATOR_STATUS_SYNC,
    OmniOpcode.ADMIN_RATE_LIMIT_UNBLOCK,
    OmniOpcode.ADMIN_GET_CAMPAIGN_DATA,
    OmniOpcode.ADMIN_AWARD_POINTS,
    OmniOpcode.L2PS_SYNC_MEMPOOL,
    OmniOpcode.L2PS_GET_PARTICIPATION,
    OmniOpcode.PROTO_VERSION_NEGOTIATE,
    OmniOpcode.PROTO_CAPABILITY_EXCHANGE,
    OmniOpcode.PROTO_ERROR,
    OmniOpcode.PROTO_PING,
    OmniOpcode.PROTO_DISCONNECT,
])

/**
 * A sender a gated node serves anything to: this host, or a validator whose
 * signature on this message verified.
 */
async function isTrustedOmniSender(context: ReceiveContext): Promise<boolean> {
    if (isLoopbackAddress(context.remoteAddress)) return true
    return context.isAuthenticated === true && (await context.isProvenValidator?.()) === true
}

/** Whether a gated node refuses this opcode from this sender. */
export async function omniOpcodeGated(opcode: number, context: ReceiveContext): Promise<boolean> {
    if (!gateEnabled() || OPEN_OPCODES.has(opcode)) return false
    return !(await isTrustedOmniSender(context))
}

/** Whether a gated node refuses the RPC request a NODE_CALL carries from this sender. */
export async function omniNodeCallGated(
    request: { method: string; params: unknown[] },
    context: ReceiveContext,
): Promise<boolean> {
    if (!gateEnabled() || isUngatedRpc(request)) return false
    return !(await isTrustedOmniSender(context))
}
