import {
    IdentityPayload,
    IdentityAttestationPayload,
    IdentityCommitmentPayload,
    InferFromSignaturePayload,
    Web2CoreTargetIdentityPayload,
    UDIdentityAssignPayload,
} from "@kynesyslabs/demosdk/abstraction"
import { verifyWeb2Proof } from "@/libs/abstraction"
import { xmFieldLengthRefusal } from "@/libs/identity/xmProof"
import { Transaction } from "@kynesyslabs/demosdk/types"
import { PqcIdentityAssignPayload } from "@kynesyslabs/demosdk/abstraction"
import IdentityManager from "@/libs/blockchain/gcr/gcr_routines/identityManager"
import type { HumanPassportClaim } from "@/libs/identity/humanPassportClaim"
import { UDIdentityManager } from "@/libs/blockchain/gcr/gcr_routines/udIdentityManager"
import { NomisWalletIdentity, EthosWalletIdentity } from "@/model/entities/types/IdentityTypes"
import { Referrals } from "@/features/incentive/referrals"
import { verifyTLSNProof, TLSNIdentityPayload } from "@/libs/tlsnotary"
import { inBroadcastCheck } from "@/libs/tlsnotary/broadcastChecks"
import { isForkActive } from "@/forks/forkGates"
import { getSharedState } from "@/utilities/sharedState"
import Datasource from "@/model/datasource"
import { ProofVerifier } from "@/features/zk/proof/ProofVerifier"
import { attestationKey, refusedPairing, startPairing, type PairingSlot } from "@/features/zk/proof/attestationAdmission"
import {
    attestationContextError,
    nonCanonicalSignalError,
} from "@/features/zk/proof/publicSignals"
import { WEB2_CONTEXTS } from "@/libs/identity/web2Contexts"
import { keylessWeb2AssignRefusal, tlsnLinkContexts } from "@/forks/keylessWeb2IdentityGate"
import { zkEnrollmentBindingActive } from "@/forks/zkEnrollmentBindingGate"
import { zkEnrollmentFor } from "@/libs/blockchain/gcr/gcr_routines/routines/zkRoutines"
import { IdentityCommitment } from "@/model/entities/GCRv2/IdentityCommitment"

import { identityContextRefusal } from "@/libs/blockchain/validation/txShapeRules"
import { groth16ProofProblem } from "@/features/zk/proof/groth16Shape"

import type { IdentityResponse } from "./identityReply"

/**
 * Verifies the signature in the identity payload using the appropriate handler
 *
 * @param payload - The identity payload
 * @param sender - The sender's address (from the transaction)
 * @param options.broadcast - The tx is a broadcast (RPC or gossip): under `tlsnVerified`, a TLSN presentation check takes one of the slots broadcasts share (broadcastChecks)
 * @param options.deadlineAt - The caller's admission deadline (performance.now()), which that check runs to
 * @returns Response with success status, message, and optional data
 */
export default async function handleIdentityRequest(
    tx: Transaction,
    sender: string,
    options: { broadcast?: boolean; deadlineAt?: number } = {},
): Promise<IdentityResponse> {
    // The proof below is verified by method and the record stored by
    // context, so a mismatch would store an unverified claim. Refused on
    // every fork schedule here; in a block under txShapeBinding.
    const contextRefusal = identityContextRefusal(tx)
    if (contextRefusal) return { success: false, message: contextRefusal }

    const payload = tx.content.data[1] as IdentityPayload & {
        payload: {
            referralCode?: string
        }
    }
    const referralCode = (payload.payload as { referralCode?: string } | null | undefined)?.referralCode

    if (referralCode) {
        const referrerAccount =
            await Referrals.findAccountByReferralCode(referralCode)

        if (!referrerAccount) {
            return {
                success: false,
                message: "Error: Referrer account not found",
            }
        }

        if (referrerAccount.pubkey === tx.content.from_ed25519_address) {
            return {
                success: false,
                message: "Error: Referrer and new user are the same",
            }
        }
    }

    if (tx.content.from_ed25519_address !== sender) {
        return {
            success: false,
            message: "Error: Tx sender and request sender address do not match",
        }
    }

    switch (payload.method) {
        case "xm_identity_assign":
            // NOTE: Sender here is the ed25519 address coming from the transaction body
            // because the xm identity tx can be signed with both ed25519 and pqc.
            // The sender address here will be the message to verify using the signature in the payload.
            return await IdentityManager.verifyPayload(
                payload.payload as InferFromSignaturePayload,
                sender,
            )
        case "ud_identity_assign":
            // NOTE: Sender here is the ed25519 address coming from the transaction body
            // UD follows signature-based verification like XM
            // Type assertion needed: UDIdentityAssignPayload imported from different SDK paths
            // (abstraction vs types) creates incompatible types despite identical structure.
            // Unlike other handlers that pass payload.payload, UD's verifyPayload expects
            // the full wrapper object with nested .payload property.
            return await UDIdentityManager.verifyPayload(
                payload as unknown as Parameters<
                    typeof UDIdentityManager.verifyPayload
                >[0],
                sender,
            )
        case "pqc_identity_assign":
            // NOTE: Sender here should be the ed25519 address coming from the request headers
            return await IdentityManager.verifyPqcPayload(
                payload.payload as PqcIdentityAssignPayload["payload"],
                sender,
                options.deadlineAt,
            )
        case "web2_identity_assign": {
            const web2Payload = payload.payload as Web2CoreTargetIdentityPayload
            // Apply refuses it too; refused here before any provider call,
            // so a validator without provider credentials decides it alike.
            const keyless = keylessWeb2AssignRefusal(web2Payload.context)
            if (keyless) return { success: false, message: keyless }
            if (
                ["twitter", "github", "discord"].includes(web2Payload.context) &&
                (await IdentityManager.isWeb2AccountLinked(
                    sender,
                    web2Payload.context,
                    web2Payload.userId,
                ))
            ) {
                return {
                    success: false,
                    message: `${web2Payload.context} account is already linked to this account`,
                }
            }
            // NOTE: Sender here should be the ed25519 address coming from the request headers
            return await verifyWeb2Proof(web2Payload, sender)
        }
        case "nomis_identity_assign":
            return await IdentityManager.verifyNomisPayload(
                payload.payload as NomisWalletIdentity,
                sender,
            )
        case "humanpassport_identity_assign":
            // The SDK type predates the signed score; the payload is passed
            // through to the edit as sent, so the fields arrive all the same.
            return await IdentityManager.verifyHumanPassportPayload(
                payload.payload as unknown as HumanPassportClaim,
                sender,
            )
        case "ethos_identity_assign":
            return await IdentityManager.verifyEthosPayload(
                payload.payload as EthosWalletIdentity,
                sender,
            )
        case "tlsn_identity_assign": {
            const check = (live?: () => boolean) =>
                verifyTLSNProof(payload.payload as TLSNIdentityPayload, { sender, live })
            // The tip test verifyTLSNProof uses: before the fork its check reads the structure only and takes no slot.
            return options.broadcast &&
                isForkActive("tlsnVerified", getSharedState.lastBlockNumber ?? 0)
                ? await inBroadcastCheck(tx, check, options.deadlineAt)
                : await check()
        }
        case "zk_commitmentadd": {
            const commitments = payload.payload as IdentityCommitmentPayload[]
            if (!Array.isArray(commitments) || commitments.length === 0) {
                return {
                    success: false,
                    message: "Invalid ZK commitment payload",
                }
            }
            // Apply decides enrolment. Judged here too, against the tip, so a
            // client is told before a block refuses the commitment.
            const provider = commitments[0]?.provider
            if (zkEnrollmentBindingActive() && typeof provider === "string") {
                const db = await Datasource.getInstance()
                const bound = await zkEnrollmentFor(
                    sender.startsWith("0x") ? sender : `0x${sender}`,
                    await IdentityManager.getIdentities(sender, "web2"),
                    provider,
                    db.getDataSource().getRepository(IdentityCommitment),
                )
                if ("refusal" in bound) {
                    return { success: false, message: bound.refusal }
                }
            }
            return {
                success: true,
                message: "ZK commitment accepted",
            }
        }
        case "zk_attestationadd": {
            const attestations = payload.payload as IdentityAttestationPayload[]
            const attestation = attestations[0]

            if (!Array.isArray(attestations) || attestations.length === 0 || !attestation) {
                return {
                    success: false,
                    message: "Invalid ZK attestation payload",
                }
            }

            // A signal counts only in its canonical decimal form: refused
            // here on every fork schedule, at apply under zkCanonicalSignals.
            const malformed = nonCanonicalSignalError(attestation.public_signals)
            if (malformed) return { success: false, message: malformed }

            // Apply refuses another context; refusing it here too keeps a
            // client from being told an attestation passed that never lands.
            const contextError = attestationContextError(attestation.public_signals)
            if (contextError) return { success: false, message: contextError }
            // Before any parse of the proof; node-local, so on every schedule
            const proofProblem = groth16ProofProblem(attestation.proof)
            if (proofProblem) return { success: false, message: `Invalid ZK attestation: ${proofProblem}` }

            const key = attestationKey(attestation.proof, attestation.public_signals)
            const known = refusedPairing(key)
            if (known) return { success: false, message: known }

            // Checked only: the nullifier is marked when the block that
            // carries the transaction commits
            const db = await Datasource.getInstance()
            const verifier = new ProofVerifier(db.getDataSource())
            let slot: PairingSlot | null = null
            let failed = false
            let result: Awaited<ReturnType<ProofVerifier["checkIdentityAttestation"]>>
            try {
                result = await verifier.checkIdentityAttestation(
                    { proof: attestation.proof, publicSignals: attestation.public_signals },
                    () => {
                        const started = startPairing(key)
                        slot = started
                        return "reason" in started ? started.reason : null
                    },
                )
                // Past the slot only the pairing refuses; a throw keeps nothing
                failed = !result.valid
            } finally {
                const taken = slot as PairingSlot | null
                if (taken?.ok) taken.end(failed)
            }

            return {
                success: result.valid,
                message: result.reason ?? (result.valid ? "ZK attestation verified" : "Invalid ZK attestation"),
            }
        }
        case "web2_identity_remove":
        case "tlsn_identity_remove": {
            // No link is stored under another context, so the remove could
            // only fail in its block (an inherited name such as constructor
            // used to throw there); the client is told now instead.
            const web2 = payload.method === "web2_identity_remove"
            const context = (payload.payload as { context?: unknown }).context
            const known = web2 ? WEB2_CONTEXTS : tlsnLinkContexts()
            if (typeof context !== "string" || !known.has(context)) {
                return {
                    success: false,
                    message: `Unsupported ${web2 ? "web2" : "TLSN"} context: ${String(context)}`,
                }
            }
            return {
                success: true,
                message: "Identity removed",
            }
        }
        case "xm_identity_remove": {
            // No link holds a longer field, and canonicalizing the target
            // to find the entry can decode it.
            const lengthRefusal = xmFieldLengthRefusal(payload.payload)
            if (lengthRefusal) return { success: false, message: lengthRefusal }
            return { success: true, message: "Identity removed" }
        }
        case "pqc_identity_remove":
        case "nomis_identity_remove":
        case "ethos_identity_remove":
        case "ud_identity_remove":
        case "humanpassport_identity_remove":
            return {
                success: true,
                message: "Identity removed",
            }
        default:
            return {
                success: false,
                message: `Unsupported identity method: ${
                    (payload as IdentityPayload).method
                }`,
            }
    }
}
