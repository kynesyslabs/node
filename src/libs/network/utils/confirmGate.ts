import { ConcurrencyGate, GateRejectedError, GateTimeoutError } from "./concurrencyGate"
import {
    TX_CONFIRMS_ACQUIRE_TIMEOUT_MS,
    TX_CONFIRMS_MAX_CONCURRENT,
    TX_CONFIRMS_MAX_QUEUE,
} from "src/utilities/constants"

export const TX_CONFIRMS_BUSY = "This node is busy validating transactions; retry shortly"

let confirmGate: ConcurrencyGate | null = null

/** Drops the confirm gate; tests start each case from an empty one. */
export function resetConfirmGate(): void {
    confirmGate = null
}

/**
 * Runs an outside confirmTx validation in the one gate HTTP and OmniProtocol
 * share: TX_CONFIRMS_MAX_CONCURRENT at once and a short queue. `busy` when
 * the caller is past the queue or waited too long.
 */
export async function runConfirm<T>(validate: () => Promise<T>): Promise<{ busy: false; value: T } | { busy: true }> {
    confirmGate ??= new ConcurrencyGate({
        maxConcurrent: TX_CONFIRMS_MAX_CONCURRENT,
        maxQueue: TX_CONFIRMS_MAX_QUEUE,
        acquireTimeoutMs: TX_CONFIRMS_ACQUIRE_TIMEOUT_MS,
    })
    try {
        return { busy: false, value: await confirmGate.run(validate) }
    } catch (error) {
        if (error instanceof GateRejectedError || error instanceof GateTimeoutError) return { busy: true }
        throw error
    }
}
