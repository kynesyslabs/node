import { GCRMain } from "@/model/entities/GCRv2/GCR_Main"
import { inheritedKeyRefusal } from "@/libs/identity/bucketKeys"
import {
    PQC_IDENTITY_MAX_ENTRIES,
    PQC_IDENTITY_MAX_KEYS_PER_ALGORITHM,
    pqcAssignEntryRefusal,
} from "@/libs/identity/pqcBounds"
import { isForkActive } from "@/forks/forkGates"
import { getSharedState } from "@/utilities/sharedState"
import { GCRResult } from "../../handleGCR"
import { Repository } from "typeorm"
import ensureGCRForUser from "../ensureGCRForUser"
import { PqcIdentityEdit } from "@/model/entities/types/IdentityTypes"
import { safeGCRSave } from "./utils"

export async function applyPqcIdentityAdd(
    editOperation: any,
    accountGCR: GCRMain,
): Promise<GCRResult> {
    const identities: PqcIdentityEdit[] = editOperation.data

    if (!Array.isArray(identities)) {
        return {
            success: false,
            message: "Invalid edit operation data: expected array",
        }
    }

    const shapeBound = isForkActive("txShapeBinding", getSharedState.lastBlockNumber ?? 0)
    if (shapeBound) {
        if (identities.length === 0) {
            return {
                success: false,
                message: "pqc identity payload must not be empty",
            }
        }
        if (identities.length > PQC_IDENTITY_MAX_ENTRIES) {
            return {
                success: false,
                message: `pqc identity payload has ${identities.length} entries, more than ${PQC_IDENTITY_MAX_ENTRIES}`,
            }
        }
    }

    const existingPqc = accountGCR.identities.pqc || {}
    const addedByAlgorithm = new Map<string, Set<string>>()

    for (const identity of identities) {
        if (!identity || typeof identity !== "object" || Array.isArray(identity)) {
            return {
                success: false,
                message: "Invalid identity data: expected object",
            }
        }
        const { algorithm, address, signature, timestamp } = identity

        if (!algorithm || !address || !signature || !timestamp) {
            return {
                success: false,
                message:
                    "Invalid identity data: missing algorithm, address or signature",
            }
        }
        const reservedKey = inheritedKeyRefusal({ algorithm })
        if (reservedKey) return { success: false, message: reservedKey }

        if (shapeBound) {
            const entryRefusal = pqcAssignEntryRefusal(identity, { requireTimestamp: true })
            if (entryRefusal) return { success: false, message: entryRefusal }
        }

        const existingList = Array.isArray(existingPqc[algorithm]) ? existingPqc[algorithm] : []
        const pending = addedByAlgorithm.get(algorithm) ?? new Set<string>()
        const keyExists =
            existingList.some(
                (key: { address: string; signature: string }) =>
                    key.address === address,
            ) || pending.has(address)

        if (keyExists) {
            return {
                success: false,
                message: `Identity already exists for algorithm ${algorithm}`,
            }
        }

        if (shapeBound && existingList.length + pending.size >= PQC_IDENTITY_MAX_KEYS_PER_ALGORITHM) {
            return {
                success: false,
                message: `Account already has ${PQC_IDENTITY_MAX_KEYS_PER_ALGORITHM} ${algorithm} identities`,
            }
        }

        pending.add(address)
        addedByAlgorithm.set(algorithm, pending)
    }

    accountGCR.identities.pqc = existingPqc

    for (const identity of identities) {
        const { algorithm, address, signature, timestamp } = identity
        accountGCR.identities.pqc[algorithm] =
            accountGCR.identities.pqc[algorithm] || []
        accountGCR.identities.pqc[algorithm].push({
            address,
            signature,
            timestamp,
        })
    }

    return {
        success: true,
        message: "PQC identities added",
        entity: accountGCR,
    }
}

export async function applyPqcIdentityRemove(
    editOperation: any,
    accountGCR: GCRMain,
): Promise<GCRResult> {
    const identities = editOperation.data

    if (!Array.isArray(identities)) {
        return {
            success: false,
            message: "Invalid edit operation data: expected array",
        }
    }

    if (!accountGCR.identities || !accountGCR.identities.pqc) {
        return {
            success: false,
            message: "No PQC identities found",
        }
    }

    for (const identity of identities) {
        const { algorithm, address } = identity

        if (!algorithm || !address) {
            return {
                success: false,
                message: "Invalid identity data: missing algorithm or address",
            }
        }
        const reservedKey = inheritedKeyRefusal({ algorithm })
        if (reservedKey) return { success: false, message: reservedKey }

        if (
            !accountGCR.identities.pqc[algorithm] ||
            !Array.isArray(accountGCR.identities.pqc[algorithm])
        ) {
            return {
                success: false,
                message: `No PQC identities found for algorithm ${algorithm}`,
            }
        }

        const keyExists = accountGCR.identities.pqc[algorithm].some(
            (key: { address: string; signature: string }) =>
                key.address === address,
        )

        if (!keyExists) {
            return {
                success: false,
                message: `Identity not found for algorithm ${algorithm}`,
            }
        }

        accountGCR.identities.pqc[algorithm] = accountGCR.identities.pqc[
            algorithm
        ].filter(
            (key: { address: string; signature: string }) =>
                key.address !== address,
        )
    }

    return {
        success: true,
        message: "PQC identities removed",
        entity: accountGCR,
    }
}
