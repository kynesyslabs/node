import { ConcurrencyGate, GateRejectedError, GateTimeoutError } from "./concurrencyGate"
import {
    STORAGE_READS_ACQUIRE_TIMEOUT_MS,
    STORAGE_READS_MAX_CONCURRENT,
    STORAGE_READS_MAX_QUEUE,
} from "src/utilities/constants"

export const STORAGE_READS_BUSY = "This node is busy serving storage reads; retry shortly"

let readGate: ConcurrencyGate | null = null

/** Drops the read gate; tests start each case from an empty one. */
export function resetStorageReadGate(): void {
    readGate = null
}

/**
 * Runs a Storage Program read in the one read gate every caller shares (RPC
 * node calls and the REST routes alike): STORAGE_READS_MAX_CONCURRENT at once
 * and a short queue. `busy` when the caller is past the queue or waited too
 * long.
 */
export async function runStorageRead<T>(read: () => Promise<T>): Promise<{ busy: false; value: T } | { busy: true }> {
    readGate ??= new ConcurrencyGate({
        maxConcurrent: STORAGE_READS_MAX_CONCURRENT,
        maxQueue: STORAGE_READS_MAX_QUEUE,
        acquireTimeoutMs: STORAGE_READS_ACQUIRE_TIMEOUT_MS,
    })
    try {
        return { busy: false, value: await readGate.run(read) }
    } catch (error) {
        if (error instanceof GateRejectedError || error instanceof GateTimeoutError) return { busy: true }
        throw error
    }
}
