import { GCRMain } from "@/model/entities/GCRv2/GCR_Main"
import { Repository } from "typeorm"
import log from "@/utilities/logger"
import { dataSource } from "@/model/datasource"
import { web2UserIdLookupKey } from "@/libs/identity/web2UserId"
import { web2CanonicalIdsActiveAtApply } from "@/forks/web2ProofBindingGate"
import { identityCarryoverActiveAtApply } from "@/forks/identityCarryoverGate"
import { GenesisImportedIdentity } from "@/model/entities/GenesisImportedIdentity"
import { readState } from "../../stateReadError"
import {
    firstConnectionKey,
    type FirstConnectionData,
    type FirstConnectionType,
} from "@/libs/blockchain/genesis/carryover"

/**
 * Safe wrapper for GCR repository saves.
 * Logs errors and returns failure result instead of crashing.
 */
export async function safeGCRSave(
    repository: Repository<GCRMain>,
    gcr: GCRMain,
    operation: string,
): Promise<{ success: boolean; error?: string }> {
    try {
        await repository.save(gcr)
        return { success: true }
    } catch (error) {
        const errorMessage = error instanceof Error ? error.message : String(error)
        log.error(`[GCR] Database save failed during ${operation}`, {
            error: errorMessage,
            pubkey: gcr.pubkey?.substring(0, 16),
        })
        return { success: false, error: `Database error: ${errorMessage}` }
    }
}

/**
 * Whether the genesis import carried this identity over. Its first link was
 * rewarded on the source network and those points came over with the account,
 * so under identityCarryover no later link of it is a first connection.
 */
export async function carriedOverAtGenesis(
    type: FirstConnectionType,
    data: FirstConnectionData,
): Promise<boolean> {
    if (!identityCarryoverActiveAtApply()) return false
    const key = firstConnectionKey(type, data)
    if (key === null) return false
    const row = await readState("genesis imported identity", () =>
        dataSource.getRepository(GenesisImportedIdentity).findOneBy({ identityKey: key }),
    )
    return row !== null
}

export async function isFirstConnection(
    type: FirstConnectionType,
    data: FirstConnectionData,
    currentAccount?: string,
): Promise<boolean> {
    if (await carriedOverAtGenesis(type, data)) return false

    const gcrMainRepository = dataSource.getRepository(GCRMain)
    if (type === "humanpassport") {
        const result = await gcrMainRepository
            .createQueryBuilder("gcr")
            .where(
                "EXISTS (SELECT 1 FROM jsonb_array_elements(COALESCE(gcr.identities->'humanpassport', '[]'::jsonb)) AS hp WHERE LOWER(hp->>'address') = LOWER(:address))",
                { address: data.address },
            )
            .andWhere("gcr.pubkey != :currentAccount", { currentAccount })
            .getOne()

        return !result
    }

    if (type !== "web3" && type !== "ud" && type !== "nomis" && type !== "ethos") {
        // Handle web2 identity types: twitter, github, telegram, discord
        const queryTemplate = `
            EXISTS (SELECT 1 FROM jsonb_array_elements(COALESCE(gcr.identities->'web2'->'${type}', '[]'::jsonb)) as ${type}_id WHERE ${type}_id->>'userId' = :userId)
        `

        const result = await gcrMainRepository
            .createQueryBuilder("gcr")
            .where(queryTemplate, {
                // Runs during block application, so the canonical key only
                // applies from the fork height.
                userId: web2CanonicalIdsActiveAtApply()
                    ? web2UserIdLookupKey(data.userId)
                    : data.userId,
            })
            .andWhere("gcr.pubkey != :currentAccount", { currentAccount })
            .getOne()

        /**
         * Return true if no account has this userId
         */
        return !result
    } else if (type === "ud") {
        /**
         * Check if this UD domain exists anywhere
         */
        const result = await gcrMainRepository
            .createQueryBuilder("gcr")
            .where(
                "EXISTS (SELECT 1 FROM jsonb_array_elements(COALESCE(gcr.identities->'ud', '[]'::jsonb)) AS ud_id WHERE LOWER(ud_id->>'domain') = LOWER(:domain))",
                { domain: data.domain },
            )
            .andWhere("gcr.pubkey != :currentAccount", { currentAccount })
            .getOne()

        /**
         * Return true if no account has this domain
         */
        return !result
    } else {
        /**
         * For web3 wallets, check if this address exists in any account for this chain/subchain
         */
        const addressToCheck =
            data.chain === "evm" ? data.address.toLowerCase() : data.address

        const rootKey = type === "web3" ? "xm" : type === "ethos" ? "ethos" : "nomis"

        const result = await gcrMainRepository
            .createQueryBuilder("gcr")
            .where(
                `
                EXISTS (
                    SELECT 1
                    FROM jsonb_array_elements(
                        COALESCE(gcr.identities->:rootKey->:chain->:subchain, '[]'::jsonb)
                    ) AS item
                    WHERE item->>'address' = :address
                )
                `,
                {
                    rootKey,
                    chain: data.chain,
                    subchain: data.subchain,
                    address: addressToCheck,
                },
            )
            .andWhere("gcr.pubkey != :currentAccount", { currentAccount })
            .getOne()

        /**
         * Return true if this is the first connection
         */
        return !result
    }
}

export function normalizeNomisAddress(
    chain: string,
    address: string,
): string {
    if (chain === "evm") {
        return address.trim().toLowerCase()
    }

    return address.trim()
}

export function normalizeEthosAddress(
    chain: string,
    address: string,
): string {
    if (chain === "evm") {
        return address.trim().toLowerCase()
    }

    return address.trim()
}
