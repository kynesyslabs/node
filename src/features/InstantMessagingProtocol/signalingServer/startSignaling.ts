import log from "src/utilities/logger"
import { isMainnetChainId } from "src/libs/blockchain/genesis/genesisPin"
import type { SignalingServer } from "./signalingServer"

export type SignalingStart =
    | { status: "ready"; server: SignalingServer }
    | { status: "skipped"; reason: string }
    | { status: "failed"; error: Error }

/**
 * Why signaling must not run on this network in this mode, or null. In the
 * transitional mode any client may register a client ID that is not its
 * signing key, and peers that look the ID up get that client's key, so a
 * node on a mainnet chain id runs signaling in the strict mode or not at all.
 */
export function signalingModeProblem(
    registerMode: string,
    chainId: unknown,
): string | null {
    if (registerMode === "strict" || !isMainnetChainId(chainId)) return null
    return (
        `SIGNALING_REGISTER_MODE=${registerMode} on chain id ${String(chainId)}, which is not a ` +
        "test network's: client IDs there are not bound to their signing keys. Set " +
        "SIGNALING_ENABLED=false (the mainnet setting) or SIGNALING_REGISTER_MODE=strict"
    )
}

/**
 * Starts the signaling server when enabled. A failure is returned, not
 * thrown: instant messaging is an optional service and a busy port must not
 * take a validator off the network.
 */
export function startSignaling(
    enabled: boolean,
    port: number,
    create: (port: number) => SignalingServer,
    modeProblem: string | null = null,
): SignalingStart {
    if (!enabled) {
        log.info("[NETWORK] Signaling server disabled (SIGNALING_ENABLED=false)")
        return { status: "skipped", reason: "SIGNALING_ENABLED=false" }
    }
    if (modeProblem) {
        log.error(`[NETWORK] Signaling server not started: ${modeProblem}`)
        return { status: "skipped", reason: modeProblem }
    }
    try {
        const server = create(port)
        log.info(`[NETWORK] Signaling server started on port ${port}`)
        return { status: "ready", server }
    } catch (error) {
        const err = error instanceof Error ? error : new Error(String(error))
        log.error(
            `[NETWORK] Signaling server failed to start on port ${port}: ${err.message}. ` +
                "The node runs on without instant messaging signaling.",
        )
        return { status: "failed", error: err }
    }
}
