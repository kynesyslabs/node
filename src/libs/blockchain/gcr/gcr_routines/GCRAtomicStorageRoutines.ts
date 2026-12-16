import {
    assertStorageWriteAllowed,
    ATOMIC_STORAGE_DOMAIN,
    deriveStorageAddress,
    storageValueDigest,
    StorageWriteError,
} from "@/libs/atomic-work/storageWrite"
import { jcsCanonicalize } from "@/libs/crypto/jcs"
import { GCRStorageProgram } from "@/model/entities/GCRv2/GCR_StorageProgram"
import { nestsDeeperThan } from "@/libs/blockchain/validation/postgresStorable"
import { STORAGE_PROGRAM_MAX_JSON_DEPTH, storageCountRefusal } from "./GCRStorageProgramRoutines"

/** Same ceiling as an ordinary storage program. */
const MAX_VALUE_BYTES = 1048576

export interface StoragePutEdit {
    type: "storage-program-put"
    isRollback?: boolean
    txhash?: string
    target: string
    writer: string
    name: string
    discriminator: string
    mode: "create-only" | "compare-and-set"
    valueDigest: string
    expectedPriorDigest?: string | null
    /** The value itself, carried in the signed transaction. */
    value: unknown
}

interface AtomicWriteMeta {
    valueDigest: string
    discriminator: string
    /** What this write replaced, for a block rollback; null if it created. */
    previous: Record<string, unknown> | null
}

type Outcome = { success: boolean; message: string }

function atomicMeta(program: GCRStorageProgram | null | undefined): AtomicWriteMeta | null {
    const meta = program?.metadata as { atomicWork?: AtomicWriteMeta } | null | undefined
    return meta?.atomicWork ?? null
}

function currentDigest(program: GCRStorageProgram | null | undefined): string | undefined {
    if (!program || program.isDeleted) return undefined
    return atomicMeta(program)?.valueDigest ?? storageValueDigest(program.data)
}

/**
 * What a rollback needs to put an entry back. It is stored in the entry's
 * metadata, which the storage state root commits to, so it holds only state
 * every node agrees on: not the timestamps the database stamps from each
 * node's clock, nor the derived leaf. The fee total is a decimal string
 * because JSON has no bigint. One level: a block writes an address at most
 * once, and a rollback only undoes that block.
 */
function snapshotOf(current: GCRStorageProgram): Record<string, unknown> {
    const { createdAt: _c, updatedAt: _u, smtLeaf: _l, totalFeesPaid, ...stored } = current
    const snapshot: Record<string, unknown> = { ...stored }
    if (totalFeesPaid !== undefined && totalFeesPaid !== null) {
        snapshot.totalFeesPaid = totalFeesPaid.toString()
    }
    const meta = atomicMeta(current)
    if (meta) snapshot.metadata = { atomicWork: { ...meta, previous: null } }
    return snapshot
}

function restoredFrom(previous: Record<string, unknown>): GCRStorageProgram {
    const restored = Object.assign(new GCRStorageProgram(), previous)
    if (typeof previous.totalFeesPaid === "string") {
        restored.totalFeesPaid = BigInt(previous.totalFeesPaid)
    }
    return restored
}

/**
 * A Work's write to its derived storage address.
 *
 * Written into the ordinary storage-program table, so the result is readable
 * through the usual storage API. The address, the value's digest and the
 * replace rule are all checked here against the signed edit; the writer is
 * bound to the sender before this runs.
 */
export function applyAtomicStoragePut(
    edit: StoragePutEdit,
    programs: Map<string, GCRStorageProgram | null>,
    isRollback: boolean,
): Outcome {
    const current = programs.get(edit.target) ?? null

    if (isRollback) {
        if (!current || current.lastModifiedByTx !== edit.txhash || !atomicMeta(current)) {
            return { success: false, message: `cannot undo ${edit.target}: it was not written by this tx` }
        }
        const previous = atomicMeta(current)!.previous
        programs.set(edit.target, previous ? restoredFrom(previous) : null)
        return { success: true, message: "storage write undone" }
    }

    if (edit.target !== deriveStorageAddress(ATOMIC_STORAGE_DOMAIN, edit.writer, edit.name, edit.discriminator)) {
        return { success: false, message: `${edit.target} is not the address this writer derives` }
    }

    let canonical: string
    try {
        canonical = jcsCanonicalize(edit.value ?? null)
    } catch (error) {
        return { success: false, message: `value is not canonical JSON: ${error}` }
    }
    if (Buffer.byteLength(canonical, "utf8") > MAX_VALUE_BYTES) {
        return { success: false, message: `value exceeds ${MAX_VALUE_BYTES} bytes` }
    }
    // The result is a public program anyone can read for free, so it holds
    // to an ordinary program's shape bounds.
    if (nestsDeeperThan(edit.value, STORAGE_PROGRAM_MAX_JSON_DEPTH)) {
        return { success: false, message: `value nests deeper than ${STORAGE_PROGRAM_MAX_JSON_DEPTH} levels` }
    }
    const counts = storageCountRefusal(edit.value, "value")
    if (counts) return { success: false, message: counts }
    if (storageValueDigest(edit.value) !== edit.valueDigest) {
        return { success: false, message: "value does not match its declared digest" }
    }

    const priorDigest = currentDigest(current)
    try {
        assertStorageWriteAllowed(priorDigest === undefined ? undefined : { valueDigest: priorDigest }, {
            address: edit.target,
            valueDigest: edit.valueDigest,
            mode: edit.mode,
            expectedPriorDigest: edit.expectedPriorDigest,
        })
    } catch (error) {
        if (error instanceof StorageWriteError) return { success: false, message: error.message }
        throw error
    }

    const txhash = edit.txhash ?? ""
    const previous = current ? snapshotOf(current) : null

    const next = Object.assign(new GCRStorageProgram(), current ?? {}) as GCRStorageProgram
    if (!current) {
        next.storageAddress = edit.target
        next.owner = edit.writer
        next.programName = edit.name
        next.encoding = "json"
        // Work outputs are evidence: anyone checking a receipt has to be
        // able to read what it commits to.
        next.acl = { mode: "public" }
        next.storageLocation = "onchain"
        next.ipfsCid = null
        next.salt = edit.discriminator
        next.createdByTx = txhash
        next.totalFeesPaid = 0n
        next.interactionTxs = []
    }
    next.data = edit.value as GCRStorageProgram["data"]
    next.sizeBytes = Buffer.byteLength(canonical, "utf8")
    next.metadata = {
        atomicWork: { valueDigest: edit.valueDigest, discriminator: edit.discriminator, previous },
    }
    next.lastModifiedByTx = txhash
    next.interactionTxs = [...(next.interactionTxs ?? []), txhash]
    next.isDeleted = false
    next.deletedByTx = null

    programs.set(edit.target, next)
    return { success: true, message: current ? "storage value replaced" : "storage value created" }
}
