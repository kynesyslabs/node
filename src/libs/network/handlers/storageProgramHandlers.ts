import getStorageProgram from "../routines/nodecalls/getStorageProgram"
import getStorageProgramAll from "../routines/nodecalls/getStorageProgramAll"
import getStorageProgramFieldType from "../routines/nodecalls/getStorageProgramFieldType"
import getStorageProgramFields from "../routines/nodecalls/getStorageProgramFields"
import getStorageProgramLimits from "../routines/nodecalls/getStorageProgramLimits"
import getStorageProgramItem from "../routines/nodecalls/getStorageProgramItem"
import getStorageProgramValue from "../routines/nodecalls/getStorageProgramValue"
import getStorageProof from "../routines/nodecalls/getStorageProof"
import getStorageProgramsByOwner from "../routines/nodecalls/getStorageProgramsByOwner"
import hasStorageProgramField from "../routines/nodecalls/hasStorageProgramField"
import searchStoragePrograms from "../routines/nodecalls/searchStoragePrograms"
import type { NodeCallHandler } from "./types"
import type { RPCResponse } from "@kynesyslabs/demosdk/types"
import {
    ConcurrencyGate,
    GateRejectedError,
    GateTimeoutError,
} from "../utils/concurrencyGate"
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
 * Runs a storage read in the node-wide read gate (STORAGE_READS_*): a
 * caller past the queue, or one that waited too long, gets a 503.
 */
async function gated(read: () => Promise<RPCResponse>): Promise<RPCResponse> {
    readGate ??= new ConcurrencyGate({
        maxConcurrent: STORAGE_READS_MAX_CONCURRENT,
        maxQueue: STORAGE_READS_MAX_QUEUE,
        acquireTimeoutMs: STORAGE_READS_ACQUIRE_TIMEOUT_MS,
    })
    try {
        return await readGate.run(read)
    } catch (error) {
        if (error instanceof GateRejectedError || error instanceof GateTimeoutError) {
            return {
                result: 503,
                response: STORAGE_READS_BUSY,
                require_reply: false,
                extra: { retryAfterMs: STORAGE_READS_ACQUIRE_TIMEOUT_MS },
            }
        }
        throw error
    }
}

/**
 * Read ACLs are checked against the verified sender only. A requesterAddress
 * in the request body is the caller's own claim, so it is replaced; without
 * a verified sender the read is anonymous.
 */
function asVerifiedRequester(data: unknown, sender: string) {
    const fields = data && typeof data === "object" ? data : {}
    return { ...fields, requesterAddress: sender || undefined }
}

/**
 * Read-side RPC handlers for the StorageProgram subsystem.
 *
 * Each handler returns its own RPCResponse (not the shared mutable
 * `response` argument) — the dispatcher's adapter just returns whatever
 * we hand back. ACL enforcement happens inside each handler via
 * GCRStorageProgramRoutines.checkReadPermission against the verified
 * sender, with anonymous callers limited to public programs. Every read
 * that touches the database runs in the node-wide read gate.
 */
export const storageProgramHandlers: Record<string, NodeCallHandler> = {
    // No read check: a proof serves a program's record, which carries the
    // hash of its data and never the data, so every program is provable.
    getStorageProof: async data => {
        return await gated(() => getStorageProof(data))
    },
    getStorageProgram: async (data, _response, sender) => {
        return await gated(() => getStorageProgram(asVerifiedRequester(data, sender)))
    },
    getStorageProgramAll: async (data, _response, sender) => {
        return await gated(() => getStorageProgramAll(asVerifiedRequester(data, sender)))
    },
    getStorageProgramFields: async (data, _response, sender) => {
        return await gated(() => getStorageProgramFields(asVerifiedRequester(data, sender)))
    },
    getStorageProgramFieldType: async (data, _response, sender) => {
        return await gated(() => getStorageProgramFieldType(asVerifiedRequester(data, sender)))
    },
    getStorageProgramLimits: async () => getStorageProgramLimits(),
    getStorageProgramItem: async (data, _response, sender) => {
        return await gated(() => getStorageProgramItem(asVerifiedRequester(data, sender)))
    },
    getStorageProgramValue: async (data, _response, sender) => {
        return await gated(() => getStorageProgramValue(asVerifiedRequester(data, sender)))
    },
    getStorageProgramsByOwner: async (data, _response, sender) => {
        return await gated(() => getStorageProgramsByOwner(asVerifiedRequester(data, sender)))
    },
    hasStorageProgramField: async (data, _response, sender) => {
        return await gated(() => hasStorageProgramField(asVerifiedRequester(data, sender)))
    },
    searchStoragePrograms: async (data, _response, sender) => {
        return await gated(() => searchStoragePrograms(asVerifiedRequester(data, sender)))
    },
}
