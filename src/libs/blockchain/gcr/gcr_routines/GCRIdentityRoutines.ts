// TODO GCREditIdentity but typed as any due to union type constraints <- we have a lot of editOperations marked as any. Why is that? Should we standardize the identity operation types?

import { GCRMain } from "@/model/entities/GCRv2/GCR_Main"
import type { GCREntityCaches, GCRResult } from "../handleGCR"
import { GCREdit } from "@kynesyslabs/demosdk/types"
import { forgeToHex } from "@/libs/crypto/forgeUtils"
import {
    applyXmIdentityAdd,
    applyXmIdentityRemove,
    rollbackXmIdentityAdd,
    rollbackXmIdentityRemove,
    applyWeb2IdentityAdd,
    applyWeb2IdentityRemove,
    rollbackWeb2IdentityAdd,
    rollbackWeb2IdentityRemove,
    applyPqcIdentityAdd,
    applyPqcIdentityRemove,
    applyUdIdentityAdd,
    applyUdIdentityRemove,
    applyAwardPoints,
    applyAwardPointsRollback,
    applyZkCommitmentAdd,
    applyZkAttestationAdd,
    applyNomisIdentityUpsert,
    applyNomisIdentityRemove,
    applyHumanPassportIdentityAdd,
    applyHumanPassportIdentityRemove,
    applyEthosIdentityUpsert,
    applyEthosIdentityRemove,
    applyTLSNIdentityAdd,
    applyTLSNIdentityRemove,
    rollbackTLSNIdentityAdd,
    rollbackTLSNIdentityRemove,
} from "./routines"
import type { EditPlace } from "./routines/removedIdentities"
import { identityAccountGrowthRefusal, identityAccountSize } from "@/libs/identity/identityAccountBounds"

export default class GCRIdentityRoutines {
    static async apply(
        editOperation: GCREdit,
        accountGCR: GCRMain,
        simulate?: boolean, // NEEDED by zk transactions
        /** The set being applied, whose ZK claims a proof must not repeat. */
        entities?: GCREntityCaches,
        /** Set on a block apply only: where an unlink's undo record goes. */
        place?: EditPlace,
    ): Promise<GCRResult> {
        if (
            editOperation.type !== "identity" ||
            !("context" in editOperation)
        ) {
            return {
                success: false,
                message: "Invalid edit operation for identity routine",
            }
        }

        const identityEdit = structuredClone(editOperation)

        // CONVERT operation.account to hex
        identityEdit.account =
            typeof identityEdit.account === "string"
                ? identityEdit.account
                : forgeToHex(identityEdit.account)

        // The opposite routine cannot undo these: a remove edit carries
        // only the name of the link and an add edit is shaped differently.
        if (identityEdit.isRollback) {
            switch (identityEdit.context + identityEdit.operation) {
                case "web2add":
                    return rollbackWeb2IdentityAdd(identityEdit, accountGCR)
                case "web2remove":
                    return rollbackWeb2IdentityRemove(
                        identityEdit,
                        accountGCR,
                        place,
                    )
                case "xmadd":
                    return rollbackXmIdentityAdd(identityEdit, accountGCR)
                case "xmremove":
                    return rollbackXmIdentityRemove(
                        identityEdit,
                        accountGCR,
                        place,
                    )
                case "tlsnadd":
                    return rollbackTLSNIdentityAdd(identityEdit, accountGCR, entities)
                case "tlsnremove":
                    return rollbackTLSNIdentityRemove(
                        identityEdit,
                        accountGCR,
                        place,
                    )
            }
        }

        // A link that grows the account (not a rollback, which restores what
        // a block held) is measured on the state it leaves behind.
        const bounded =
            !identityEdit.isRollback &&
            identityEdit.operation === "add" &&
            (identityEdit.context as string) !== "points"
        const before = bounded ? structuredClone(accountGCR.identities) : null
        const result = await GCRIdentityRoutines.applyOperation(identityEdit, accountGCR, simulate, entities, place)
        if (bounded && result.success) {
            const refusal = identityAccountGrowthRefusal(
                identityAccountSize(before),
                identityAccountSize(accountGCR.identities),
            )
            if (refusal) {
                accountGCR.identities = before
                return { success: false, message: refusal }
            }
        }
        return result
    }

    private static async applyOperation(
        identityEdit: Extract<GCREdit, { type: "identity"; context: unknown }>,
        accountGCR: GCRMain,
        simulate: boolean | undefined,
        entities: GCREntityCaches | undefined,
        place: EditPlace | undefined,
    ): Promise<GCRResult> {
        let operation = identityEdit.operation
        if (identityEdit.isRollback) {
            if (operation === "add") {
                operation = "remove"
            } else if (operation === "remove") {
                operation = "add"
            }
        }

        let result: GCRResult

        switch (operation) {
            case "zk_commitmentadd":
                result = await applyZkCommitmentAdd(
                    identityEdit,
                    simulate,
                    entities,
                    accountGCR,
                )
                break
            case "zk_attestationadd":
                result = await applyZkAttestationAdd(
                    identityEdit,
                    simulate,
                    entities,
                )
                break
            default:
                switch (identityEdit.context + operation) {
                    case "xmadd":
                        result = await applyXmIdentityAdd(
                            identityEdit,
                            accountGCR,
                        )
                        break
                    case "xmremove":
                        result = await applyXmIdentityRemove(
                            identityEdit,
                            accountGCR,
                            place,
                        )
                        break
                    case "web2add":
                        result = await applyWeb2IdentityAdd(
                            identityEdit,
                            accountGCR,
                        )
                        break
                    case "web2remove":
                        result = await applyWeb2IdentityRemove(
                            identityEdit,
                            accountGCR,
                            place,
                        )
                        break
                    case "pqcadd":
                        result = await applyPqcIdentityAdd(
                            identityEdit,
                            accountGCR,
                        )
                        break
                    case "pqcremove":
                        result = await applyPqcIdentityRemove(
                            identityEdit,
                            accountGCR,
                        )
                        break
                    case "udadd":
                        result = await applyUdIdentityAdd(
                            identityEdit,
                            accountGCR,
                        )
                        break
                    case "udremove":
                        result = await applyUdIdentityRemove(
                            identityEdit,
                            accountGCR,
                        )
                        break
                    case "pointsadd":
                        result = await applyAwardPoints(
                            identityEdit,
                            accountGCR,
                        )
                        break
                    case "pointsremove":
                        result = await applyAwardPointsRollback(
                            identityEdit,
                            accountGCR,
                        )
                        break
                    case "nomisadd":
                        result = await applyNomisIdentityUpsert(
                            identityEdit,
                            accountGCR,
                        )
                        break
                    case "nomisremove":
                        result = await applyNomisIdentityRemove(
                            identityEdit,
                            accountGCR,
                        )
                        break
                    case "humanpassportadd":
                        result = await applyHumanPassportIdentityAdd(
                            identityEdit,
                            accountGCR,
                        )
                        break
                    case "humanpassportremove":
                        result = await applyHumanPassportIdentityRemove(
                            identityEdit,
                            accountGCR,
                        )
                        break
                    case "ethosadd":
                        result = await applyEthosIdentityUpsert(
                            identityEdit,
                            accountGCR,
                        )
                        break
                    case "ethosremove":
                        result = await applyEthosIdentityRemove(
                            identityEdit,
                            accountGCR,
                        )
                        break
                    case "tlsnadd":
                        result = await applyTLSNIdentityAdd(
                            identityEdit,
                            accountGCR,
                            entities,
                        )
                        break

                    case "tlsnremove":
                        result = await applyTLSNIdentityRemove(
                            identityEdit,
                            accountGCR,
                            place,
                        )
                        break
                    default:
                        result = {
                            success: false,
                            message: "Unsupported identity operation",
                        }
                }
        }

        return result
    }
}
