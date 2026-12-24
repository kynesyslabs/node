import { nftGatingScheduled } from "@/forks/nftValidatorGatingGate"
import log from "src/utilities/logger"
import { loadNftAllowlist } from "./nftAllowlist"
import { startSeatProofSlotBackfill } from "./seatProofSlots"
import { startSeatWatch } from "./seatWatch"
import {
    endpointHostKey,
    probeSolanaEndpoints,
    resolveSolanaEndpoints,
    solanaFullHistoryWarning,
} from "./solanaRpc"

/**
 * Boot check for NFT gating, run only on a network that schedules
 * `nftValidatorGating`: the allowlist reads and hashes as pinned, and the
 * configured Solana endpoints are probed. No key is required and an
 * endpoint that does not answer is only reported: Solana is read at
 * admission alone, where a node that cannot reach it leaves seat
 * transactions out of its blocks, so starting without it costs that node
 * its say on seats, not the chain's safety. A bad allowlist does refuse the
 * start, since apply judges every seat against it.
 */
export async function ensureNftGatingReady(): Promise<void> {
    if (!nftGatingScheduled()) return
    loadNftAllowlist()
    // Asked together, so boot waits one read timeout at most.
    const [probes, history] = await Promise.all([probeSolanaEndpoints(), solanaFullHistoryWarning()])
    for (const probe of probes) {
        if (probe.ok) {
            log.info(`[BOOT] Solana endpoint ${probe.url} answers`)
        } else {
            log.warning(`[BOOT] Solana endpoint ${probe.url} does not answer`)
        }
    }
    if (!probes.some(probe => probe.ok)) {
        log.warning(
            "[BOOT] no Solana endpoint answers; this node cannot judge validator NFT proofs " +
                "and leaves seat transactions out until one does (set VALIDATOR_SOLANA_RPCS)",
        )
    }
    // A stake's NFT proof and challenge evidence count only when endpoints
    // with two different host names (endpointHostKey: no port) return the
    // same view of the transaction, as fetchAgreedBy in solanaProof.ts.
    const hostKeys = resolveSolanaEndpoints().map(endpointHostKey)
    if (new Set(hostKeys.filter(key => key !== null)).size < 2) {
        log.warning(
            "[BOOT] the Solana endpoints have fewer than two different host names, so this node " +
                "admits no stake that takes a seat and no validatorChallenge: their Solana " +
                "transactions count only when endpoints with two different host names " +
                "return them alike (set VALIDATOR_SOLANA_RPCS)",
        )
    }
    if (new Set(hostKeys.filter(key => key !== null)).size < 3) {
        log.warning(
            "[BOOT] the Solana endpoints have fewer than three different host names, so one host " +
                "that answers wrongly about who holds an NFT is not outvoted: a split answer is " +
                "judged again later and the stake waits (list three or more hosts in VALIDATOR_SOLANA_RPCS)",
        )
    }
    if (history !== null) log.warning(`[BOOT] ${history}`)
    // In the background: boot does not wait on Solana
    startSeatProofSlotBackfill()
    startSeatWatch()
}
