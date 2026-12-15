import { DefaultChain } from "node_modules/@kynesyslabs/demosdk/build/multichain/core"
import readGCRForUser from "./readGCRForUser"
import log from "src/utilities/logger"
import {
    InferFromSignatureTargetIdentityPayload,
    InferFromSignaturePayload,
} from "@kynesyslabs/demosdk/abstraction"
import {
    APTOS,
    EVM,
    IBC,
    MULTIVERSX,
    NEAR,
    SOLANA,
    TON,
    XRPL,
    BTC,
} from "@kynesyslabs/demosdk/xm-localsdk"

// TODO: refactor import to use high level abstraction module
import { PqcIdentityAssignPayload } from "node_modules/@kynesyslabs/demosdk/build/types/abstraction"
import { hexToUint8Array, ucrypto } from "@kynesyslabs/demosdk/encryption"
import { CrossChainTools } from "@/libs/identity/tools/crosschain"
import { chainIds } from "sdk/localsdk/multichain/configs/chainIds"
import { NomisWalletIdentity, SavedHumanPassportIdentity, EthosWalletIdentity } from "@/model/entities/types/IdentityTypes"
import { HumanPassportProvider, type HumanPassportVerification } from "@/libs/identity/tools/humanpassport"
import {
    type HumanPassportClaim,
    humanPassportRecord,
    sortedStamps,
} from "@/libs/identity/humanPassportClaim"
import TxValidatorPool from "../../validation/txValidatorPool"
import { PoolBusyError } from "../../validation/txValidatorPool.errors"
import { IDENTITY_ADMISSION_TIMEOUT_MS } from "../../validation/identityAdmission"
import { pqcAssignPayloadsRefusal } from "@/libs/identity/pqcBounds"
import type { IdentityResponse } from "@/libs/network/routines/transactions/identityReply"
import { NomisApiClient } from "@/libs/identity/tools/nomis"
import { EthosApiClient } from "@/libs/identity/tools/ethos"
import {
    isParsableTimestamp,
    sameOptionalProviderNumber,
    sameOptionalString,
    sameProviderNumber,
} from "@/libs/identity/scoreBinding"
import { normalizeEthosAddress, normalizeNomisAddress } from "./routines/utils"
import {
    ethosScoreGate,
    nomisScoreGate,
    nomisScoreKey,
    nomisWalletKeys,
} from "@/libs/identity/scoreFetchGates"
import { foldAddress } from "@/libs/blockchain/gcr/normalizePubkey"
import { forgetHumanPassportClaim } from "@/libs/identity/humanPassportClaimGate"
import { sameWeb2UserId } from "@/libs/identity/web2UserId"
import { xmProofBindingActiveForPendingBlock } from "@/forks/xmProofBindingGate"
import {
    KEY_DERIVED_CHAINS,
    checkAddressDerivedFromKey,
    checkXmDisplayAddress,
    canonicalXmAddress,
    canonicalWalletAddress,
    checkXmSignedData,
    isNearNamedAccount,
    nearKeyBytes,
    xmFieldLengthRefusal,
} from "@/libs/identity/xmProof"
import { verifyNearNamedAccountKey } from "@/libs/identity/nearAccessKey"
import { xmEd25519Refusal } from "@/libs/identity/xmEd25519"
import {
    WORKER_XM_CHAINS,
    verifyXmSignature,
    type XmChainSdk,
} from "@/libs/identity/xmSignature"
import { isXmRebuild, verifyWithinMainThreadBudget } from "@/libs/identity/xmMainThreadBudget"

type PqcVerifyOutcome = "verified" | "invalid" | "busy" | "timeout"

async function verifyPqcSignatureBefore(
    pool: Pick<TxValidatorPool, "verifyUnlessBusy">,
    signed: {
        algorithm: "ed25519"
        signature: Uint8Array
        publicKey: Uint8Array
        message: Uint8Array
    },
    timeoutMs: number,
): Promise<PqcVerifyOutcome> {
    let timer: ReturnType<typeof setTimeout> | undefined
    const verifyPromise: Promise<PqcVerifyOutcome> = Promise.resolve()
        .then(() => pool.verifyUnlessBusy(signed))
        .then(
            (ok): PqcVerifyOutcome => (ok ? "verified" : "invalid"),
            (err): PqcVerifyOutcome => (err instanceof PoolBusyError ? "busy" : "invalid"),
        )
    const timeoutPromise = new Promise<PqcVerifyOutcome>(resolve => {
        timer = setTimeout(() => resolve("timeout"), timeoutMs)
    })
    try {
        return await Promise.race([verifyPromise, timeoutPromise])
    } finally {
        clearTimeout(timer)
    }
}

/*
 * Example of a payload for the gcr_routine method
 * payload = {
 *     method: "gcr_routine",
 *     params: [
 *         {
 *             method: "identity_assign_from_write|identity_assign_from_signature",
 *             params: [the appropriate payload]
 *         }
 *     ],
 * }
 */

// SUPPORTED CHAINS
const chains: { [key: string]: typeof DefaultChain } = {
    solana: SOLANA,
    evm: EVM,
    egld: MULTIVERSX,
    ton: TON,
    xrpl: XRPL,
    ibc: IBC,
    atom: IBC,
    near: NEAR,
    // @ts-expect-error - BTC module contains more fields than the DefaultChain type
    btc: BTC,
    aptos: APTOS,
}

/** The buckets a provider check at admission is charged to: the sender's (shared with its public reads) and the wallet's. */
function admissionCallers(sender: string, wallet: string): string[] {
    return [foldAddress(sender), wallet]
}

function rateLimited(provider: string, retryAfterMs: number): { success: false; message: string } {
    return {
        success: false,
        message: `${provider} score checks for this account are rate limited; retry in ${Math.ceil(retryAfterMs / 1000)} s`,
    }
}

export default class IdentityManager {
    constructor() {}

    /**
     * Filter the connections of a user
     *
     * @param sender The ed25519 address of the user
     * @param payload The payload containing the signature to verify
     */
    static async filterConnections(
        sender: string,
        payload: InferFromSignaturePayload,
    ): Promise<{
        success: boolean
        message: string
        twitterAccountConnected: boolean
    }> {
        // INFO: Check if the user has a Twitter account
        const account = await readGCRForUser(sender)
        const twitterAccounts = account.identities.web2["twitter"] || []
        let twitterAccountConnected = false

        if (twitterAccounts.length > 0) {
            twitterAccountConnected = true
        }

        const response = {
            success: false,
            twitterAccountConnected,
        }

        // INFO: Check if target address is active
        const { chain, subchain, chainId, targetAddress, isEVM } =
            payload.target_identity

        // SECTION: EVM Checks
        // INFO: Check if the chainId is provided
        if (isEVM && !chainId) {
            return {
                ...response,
                message: "Failed: EVM chainId not provided",
            }
        }

        // INFO: Check if the chainId matches the subchain
        if (isEVM && chainId === chainIds.eth.sepolia) {
            return {
                ...response,
                message: "Failed: Testnet addresses are not supported",
            }
        }

        // INFO: Check if the given chainId and subchain are supported
        if (isEVM && !chainIds.eth[subchain]) {
            return {
                ...response,
                message: "Failed: Unsupported chain",
            }
        }

        // INFO: Check if the chainId matches the subchain
        if (isEVM && chainIds.eth[subchain] !== chainId) {
            return {
                ...response,
                message: "Failed: ChainId does not match the given subchain",
            }
        }

        // INFO: Check if the target address is active
        // if (isEVM && typeof chainId === "number") {
        //     const txcount = await CrossChainTools.countEthTransactionsByAddress(
        //         targetAddress,
        //         chainId,
        //     )

        //     if (txcount === 0) {
        //         return {
        //             success: false,
        //             message: "Failed: Target address is not active",
        //         }
        //     }
        // }

        // SECTION: SOLANA Checks
        // INFO: Check if the subchain is mainnet
        if (chain === "solana" && subchain !== "mainnet") {
            return {
                ...response,
                message: "Failed: Testnet addresses are not supported",
            }
        }

        // INFO: Check if the target address is active
        //     if (chain === "solana") {
        //         const txcount =
        //             await CrossChainTools.countSolanaTransactionsByAddress(
        //                 targetAddress,
        //             )

        //         if (txcount === 0) {
        //             return {
        //                 success: false,
        //                 message: "Failed: Target address is not active",
        //             }
        //         }
        //     }

        return {
            ...response,
            success: true,
            message: "Filter check passed",
        }
    }

    /**
     * Verify the xm identity payload signature
     *
     * @param payload - The payload containing the signature to verify
     *
     * @returns {success: boolean, message: string}
     */
    static async verifyPayload(
        payload: InferFromSignaturePayload,
        sender: string,
    ): Promise<{ success: boolean; message: string }> {
        const lengthRefusal = xmFieldLengthRefusal(payload?.target_identity)
        if (lengthRefusal) return { success: false, message: lengthRefusal }
        const target = payload.target_identity as unknown as Record<string, unknown>
        for (const f of ["chain", "targetAddress", "signature", "signedData"] as const)
            if (typeof target[f] !== "string") return { success: false, message: `${f} must be a string` }
        for (const f of ["publicKey", "displayAddress", "subchain"] as const)
            if (target[f] != null && typeof target[f] !== "string") return { success: false, message: `${f} must be a string` }

        const { success, message, twitterAccountConnected } =
            await this.filterConnections(sender, payload)

        if (!success) {
            return {
                success: false,
                message: message,
            }
        }

        // Filter out crosschain addresses without activity here!

        const chainId = payload.target_identity.chain
        if (!Object.prototype.hasOwnProperty.call(chains, chainId)) {
            return {
                success: false,
                message: `Unsupported chain: ${chainId}`,
            }
        }

        const {
            signature,
            publicKey,
            targetAddress,
            signedData,
            displayAddress,
        } = payload.target_identity as unknown as InferFromSignatureTargetIdentityPayload

        // The address is stored under displayAddress when one is sent, so it
        // has to be the address that was proven.
        const displayCheck = checkXmDisplayAddress(
            chainId,
            targetAddress,
            displayAddress,
        )
        if (displayCheck.ok === false) {
            return { success: false, message: displayCheck.message }
        }

        // The edit is built from the signed payload and apply stores
        // displayAddress (or targetAddress) as it is, lower-cased only for
        // EVM. Apply cannot rewrite it without changing the state that
        // replayed blocks produce, so a payload whose stored spelling is not
        // the canonical one is refused here instead.
        const canonical = canonicalWalletAddress(chainId, targetAddress)
        if (!canonical) {
            return { success: false, message: `Invalid ${chainId} address` }
        }
        const subchain = payload.target_identity.subchain
        if (await this.isXmWalletLinked(sender, chainId, canonical, subchain)) {
            return {
                success: false,
                message: `${chainId} wallet is already linked to this account`,
            }
        }
        const stored = displayAddress || targetAddress
        const storedForm = payload.target_identity.isEVM
            ? stored.toLowerCase()
            : stored
        if (storedForm !== canonical) {
            return {
                success: false,
                message: `${chainId} address must be sent in its canonical form: ${canonical}`,
            }
        }

        // These verifiers check the signature against the key the client
        // sent; without this the key is not tied to the address at all.
        if (chainId === "near" && isNearNamedAccount(canonical)) {
            const key = typeof publicKey === "string" ? nearKeyBytes(publicKey) : null
            if (!key) {
                return { success: false, message: "near proof is missing publicKey" }
            }
            const keyCheck = await verifyNearNamedAccountKey({
                network: subchain,
                accountId: canonical,
                publicKey: key,
            })
            if (keyCheck.ok === false) {
                return { success: false, message: keyCheck.message }
            }
        } else if ((KEY_DERIVED_CHAINS as readonly string[]).includes(chainId)) {
            const keyCheck = checkAddressDerivedFromKey({
                chain: chainId,
                subchain,
                publicKey,
                targetAddress,
            })
            if (keyCheck.ok === false) {
                return { success: false, message: keyCheck.message }
            }
        }

        if (xmProofBindingActiveForPendingBlock()) {
            const bound = checkXmSignedData({
                chain: chainId,
                targetAddress,
                sender,
                signedData,
            })
            if (bound.ok === false) {
                return { success: false, message: bound.message }
            }
        }

        const refusal = xmEd25519Refusal(chainId, signature, publicKey, targetAddress)
        if (refusal) {
            return { success: false, message: refusal }
        }

        const check = { chainId, signedData, signature, publicKey, targetAddress }
        let messageVerified = false
        try {
            if (Object.hasOwn(WORKER_XM_CHAINS, chainId)) {
                // In a validator worker, not on the main thread
                const pool = TxValidatorPool.getInstance()
                const verdict = isXmRebuild()
                    ? await pool.verifyXmSignature(check, "consensus")
                    : await pool.verifyXmSignatureUnlessBusy(check)
                if ("error" in verdict) {
                    // What the catch below returns for an error the verifier throws
                    log.error("Error: " + verdict.error)
                    return { success: false, message: verdict.error }
                }
                messageVerified = verdict.verified
            } else {
                // On this thread (see WORKER_XM_CHAINS), within a merge's budget
                messageVerified = await verifyWithinMainThreadBudget(() =>
                    verifyXmSignature(check, chains[chainId] as unknown as XmChainSdk),
                )
            }

            if (!messageVerified) {
                return {
                    success: false,
                    message: `${chainId} payload signature could not be verified`,
                }
            }

            return {
                success: true,
                message:
                    `${chainId} payload signature verified` +
                    (!twitterAccountConnected
                        ? ". Twitter account not connected, won't award points"
                        : ""),
            }
        } catch (error) {
            if (error instanceof PoolBusyError) {
                return { success: false, message: "identity proof could not be verified in time" }
            }
            log.error("Error: " + error)
            return {
                success: false,
                message: error.toString(),
            }
        }
    }

    /**
     * Verify the payload signature for a pqc identity assign payload
     *
     * @param payloads - An array of payloads to verify
     * @param senderEd25519 - The ed25519 public key of the sender
     * @param deadlineAt - Admission deadline timestamp (performance.now())
     *
     * @returns {IdentityResponse}
     */
    static async verifyPqcPayload(
        payloads: PqcIdentityAssignPayload["payload"],
        senderEd25519: string,
        deadlineAt: number = performance.now() + IDENTITY_ADMISSION_TIMEOUT_MS,
    ): Promise<IdentityResponse> {
        const refusal = pqcAssignPayloadsRefusal(payloads)
        if (refusal) {
            return { success: false, message: refusal }
        }

        let publicKey: Uint8Array
        try {
            publicKey = hexToUint8Array(senderEd25519)
        } catch {
            return { success: false, message: "Invalid sender public key" }
        }
        if (publicKey.length !== 32) {
            return { success: false, message: "Invalid sender public key" }
        }

        const pool = TxValidatorPool.getInstance()
        for (const payload of payloads) {
            let signature: Uint8Array
            try {
                signature = hexToUint8Array(payload.signature)
            } catch {
                return {
                    success: false,
                    message: `${payload.algorithm} payload has invalid signature encoding`,
                }
            }
            if (signature.length !== 64) {
                return {
                    success: false,
                    message: `${payload.algorithm} payload could not be verified`,
                }
            }

            const remainingMs = deadlineAt - performance.now()
            if (remainingMs <= 0) {
                return {
                    success: false,
                    retryable: true,
                    message: "PQC identity verification timed out",
                }
            }

            const outcome = await verifyPqcSignatureBefore(
                pool,
                {
                    algorithm: "ed25519",
                    signature,
                    publicKey,
                    message: new TextEncoder().encode(payload.address),
                },
                remainingMs,
            )
            if (outcome === "busy") {
                return {
                    success: false,
                    retryable: true,
                    message: "Node busy, retry later",
                }
            }
            if (outcome === "timeout") {
                return {
                    success: false,
                    retryable: true,
                    message: "PQC identity verification timed out",
                }
            }
            if (outcome !== "verified") {
                return {
                    success: false,
                    message: `${payload.algorithm} payload could not be verified`,
                }
            }
        }

        return {
            success: true,
            message: `Signature proof${
                payloads.length > 1 ? "s" : ""
            } verified. ${JSON.stringify(
                payloads.map(p => p.algorithm),
            )} identities assigned`,
        }
    }

    /**
     * Whether `address` is already linked to `sender` through a verified xm
     * identity. Score identities (Nomis, Ethos, Human Passport) read a public
     * score for an address; they say nothing about who controls it, so the
     * wallet-ownership proof is the xm signature the account already made.
     * EVM and Solana addresses are the same on every subchain, so any subchain
     * counts unless `subchain` is given. Stored entries are compared in their
     * canonical form, so one linked before canonical spellings were enforced
     * still matches. Fields longer than a link may hold never match, and are
     * refused before canonicalizing, which can decode them.
     */
    static async isXmWalletLinked(
        sender: string,
        chain: string,
        address: string,
        subchain?: string,
    ): Promise<boolean> {
        if (xmFieldLengthRefusal({ chain, subchain, targetAddress: address })) return false
        const comparable = (a: string) =>
            canonicalWalletAddress(chain, a) ?? canonicalXmAddress(chain, a)
        const xm = (await this.getIdentities(sender, "xm")) || {}
        const byChain = xm[chain] || {}
        const lists =
            subchain === undefined ? Object.values(byChain) : [byChain[subchain]]
        const wanted = comparable(address)
        return lists.some(
            (list: any) =>
                Array.isArray(list) &&
                list.some(
                    (id: { address?: string }) =>
                        comparable(id?.address ?? "") === wanted,
                ),
        )
    }

    /**
     * Verify a Nomis identity assign payload before the transaction is
     * accepted. Apply stores the signed score as is and never asks Nomis, so
     * this is the only place the score is checked against the provider: the
     * signed score, scoreType and mintedScore must equal what Nomis reports
     * for the default model now, and an unreachable Nomis refuses the
     * transaction.
     *
     * @param payload - The signed payload
     * @param sender - The Demos account the transaction comes from
     */
    static async verifyNomisPayload(
        payload: NomisWalletIdentity,
        sender: string,
    ): Promise<{ success: boolean; message: string }> {
        if (!payload.chain || !payload.subchain || !payload.address) {
            return {
                success: false,
                message:
                    "Invalid Nomis identity payload: missing chain, subchain or address",
            }
        }

        if (
            typeof payload.score !== "number" ||
            !Number.isFinite(payload.score) ||
            payload.score <= 0 ||
            !Number.isInteger(payload.scoreType) ||
            !isParsableTimestamp(payload.lastSyncedAt)
        ) {
            return {
                success: false,
                message:
                    "Invalid Nomis identity payload: score, scoreType and lastSyncedAt are required",
            }
        }

        if (!(await this.isXmWalletLinked(sender, payload.chain, payload.address))) {
            return {
                success: false,
                message:
                    "Nomis wallet is not linked to this account: link it as a cross-chain identity first",
            }
        }

        const nomisWallet = normalizeNomisAddress(payload.chain, payload.address)
        let fetched: Awaited<ReturnType<NomisApiClient["getWalletScore"]>>
        try {
            // Charged to the sender and the wallet, as a public read is: every
            // refused copy of the tx would otherwise spend this node's quota.
            // The current score replaces the wallet's cached reads, so the
            // next read is what admission compared; refused, they are kept.
            const checked = await nomisScoreGate().fresh(
                admissionCallers(sender, `nomis:${nomisWallet}`),
                nomisScoreKey(payload.chain, nomisWallet, {}),
                () => NomisApiClient.getInstance().getWalletScore(nomisWallet, { chain: payload.chain }),
                nomisWalletKeys(payload.chain, nomisWallet),
            )
            if ("retryAfterMs" in checked) return rateLimited("Nomis", checked.retryAfterMs)
            fetched = checked.value
        } catch {
            return {
                success: false,
                message: "Could not confirm the Nomis score with Nomis; try again later",
            }
        }

        if (
            !sameProviderNumber(payload.score, fetched?.score) ||
            payload.scoreType !== (fetched?.scoreType ?? 0) ||
            !sameOptionalProviderNumber(
                payload.mintedScore,
                fetched?.mintData?.mintedScore,
            )
        ) {
            return {
                success: false,
                message:
                    "Nomis score in the transaction does not match the score Nomis reports; fetch it again",
            }
        }

        return {
            success: true,
            message: "Nomis identity payload verified",
        }
    }

    /**
     * Verify an Ethos identity assign payload before the transaction is
     * accepted. Apply stores the signed score as is and never asks Ethos, so
     * this is the only place the score is checked against the provider: the
     * signed score and profileId (and displayName/username when metadata is
     * sent) must equal what Ethos reports now, and an unreachable Ethos
     * refuses the transaction.
     *
     * @param payload - The signed payload
     * @param sender - The Demos account the transaction comes from
     */
    static async verifyEthosPayload(
        payload: EthosWalletIdentity,
        sender: string,
    ): Promise<{ success: boolean; message: string }> {
        if (!payload.chain || !payload.subchain || !payload.address) {
            return {
                success: false,
                message:
                    "Invalid Ethos identity payload: missing chain, subchain or address",
            }
        }

        if (
            typeof payload.score !== "number" ||
            !Number.isFinite(payload.score) ||
            payload.score < 0 ||
            !isParsableTimestamp(payload.lastSyncedAt)
        ) {
            return {
                success: false,
                message:
                    "Invalid Ethos identity payload: score and lastSyncedAt are required",
            }
        }

        if (!(await this.isXmWalletLinked(sender, payload.chain, payload.address))) {
            return {
                success: false,
                message:
                    "Ethos wallet is not linked to this account: link it as a cross-chain identity first",
            }
        }

        const ethosWallet = normalizeEthosAddress(payload.chain, payload.address)
        let fetched: Awaited<ReturnType<EthosApiClient["getScore"]>>
        try {
            // Charged and cached as the Nomis check is
            const checked = await ethosScoreGate().fresh(
                admissionCallers(sender, `ethos:${ethosWallet}`),
                ethosWallet,
                () => EthosApiClient.getInstance().getScore(ethosWallet),
            )
            if ("retryAfterMs" in checked) return rateLimited("Ethos", checked.retryAfterMs)
            fetched = checked.value
        } catch {
            return {
                success: false,
                message: "Could not confirm the Ethos score with Ethos; try again later",
            }
        }

        const metadataMatches =
            payload.metadata == null ||
            (sameOptionalString(
                payload.metadata.displayName,
                fetched?.displayName,
            ) &&
                sameOptionalString(payload.metadata.username, fetched?.username))

        if (
            !sameProviderNumber(payload.score, fetched?.score) ||
            !sameOptionalProviderNumber(payload.profileId, fetched?.profileId) ||
            !metadataMatches
        ) {
            return {
                success: false,
                message:
                    "Ethos score in the transaction does not match the score Ethos reports; fetch it again",
            }
        }

        return {
            success: true,
            message: "Ethos identity payload verified",
        }
    }

    // SECTION Helper functions and Getters
    /**
     * Get the identities related to a demos address
     * @param address - The address to get the identities of
     * @param chain - The chain to get the identities of
     * @param subchain - The subchain to get the identities of
     * @returns The identities of the address
     */
    static async getXmIdentities(
        address: string,
        chain: string,
        subchain: string,
    ) {
        if (!chain && !subchain) {
            return null
        }

        const data = await this.getIdentities(address, "xm")
        return (data[chain] || {})[subchain] || []
    }

    /**
     * Get the web2 identities related to a demos address
     * @param address - The address to get the identities of
     * @param context - The context of the identities to get
     * @returns The identities of the address
     */
    static async getWeb2Identities(address: string, context: string) {
        const data = await this.getIdentities(address, "web2")
        return data[context] || []
    }

    static async getPQCIdentity(address: string) {
        return await this.getIdentities(address, "pqc")
    }

    /**
     * Get the identities related to a demos address
     * @param address - The address to get the identities of
     * @param key - The key to get the identities of
     * @returns The identities of the address
     */
    static async getIdentities(
        address: string,
        key?: "xm" | "web2" | "pqc" | "ud" | "nomis" | "humanpassport" | "ethos",
    ): Promise<any> {
        // Admission and reads land here; a stored row may only come from
        // block apply, or nodes would hold different account sets.
        const gcr = await readGCRForUser(address)
        if (key) {
            return gcr.identities[key]
        }

        return gcr.identities
    }

    /**
     * Whether the account already holds this web2 account under any spelling
     * of its id. Apply compares ids exactly until web2ProofBinding, so a
     * second link as the number 42 after the string "42" is refused here.
     */
    static async isWeb2AccountLinked(
        sender: string,
        context: string,
        userId: unknown,
    ): Promise<boolean> {
        const web2 = (await this.getIdentities(sender, "web2")) || {}
        const linked: Array<{ userId?: unknown }> = web2[context] || []
        return linked.some(
            id => id.userId === userId || sameWeb2UserId(id.userId, userId),
        )
    }

    static async getUDIdentities(address: string) {
        return await this.getIdentities(address, "ud")
    }

    // SECTION: Human Passport Identity

    /**
     * Verify a Human Passport identity assign payload before the transaction
     * is accepted. Apply stores the signed score as is and never asks Human
     * Passport, so this is the only place the score is checked against the
     * provider: the signed score, threshold, stamps, score time and expiry
     * must equal what Human Passport reports now, the score
     * must pass, and an unreachable provider refuses the transaction.
     *
     * @param payload - The signed identity payload
     * @param sender - The transaction sender, whose linked xm wallet the address must be
     */
    static async verifyHumanPassportPayload(
        payload: HumanPassportClaim,
        sender: string,
    ): Promise<{ success: boolean; message: string }> {
        // payload.signature is not consulted: ownership of the address is the
        // xm identity the sender already proved, checked below.
        const record = humanPassportRecord(payload)
        if (typeof record === "string") {
            return { success: false, message: `Invalid Human Passport payload: ${record}` }
        }

        if (!(await this.isXmWalletLinked(sender, "evm", payload.address))) {
            return {
                success: false,
                message:
                    "Human Passport wallet is not linked to this account: link it as a cross-chain identity first",
            }
        }

        // Apply stores what was signed and reads nothing else, so a field left
        // out here is stored empty for good: an omitted expiry never expires.
        if (
            payload.stamps === undefined ||
            payload.lastScoreTimestamp === undefined ||
            payload.expirationTimestamp === undefined
        ) {
            return {
                success: false,
                message:
                    "Invalid Human Passport payload: stamps, lastScoreTimestamp and expirationTimestamp are required: send the claim getHumanPassportClaim returns",
            }
        }

        let fetched: HumanPassportVerification
        try {
            fetched = await HumanPassportProvider.getInstance().verifyAddress(payload.address)
        } catch (error) {
            const errorMsg = error instanceof Error ? error.message : String(error)
            log.error(`[IdentityManager] Human Passport verification failed: ${errorMsg}`)
            return {
                success: false,
                message: "Could not confirm the Human Passport score with Human Passport; try again later",
            }
        }

        if (!fetched.passingScore) {
            return {
                success: false,
                message: `Human Passport score ${fetched.score} below threshold (${fetched.threshold}). ` +
                    "User needs to verify more stamps at https://app.passport.xyz/. Transaction not applied.",
            }
        }

        const sameStamps =
            JSON.stringify(sortedStamps(payload.stamps)) ===
            JSON.stringify(sortedStamps(fetched.stamps))
        if (
            !sameProviderNumber(payload.score, fetched.score) ||
            !sameProviderNumber(payload.threshold, fetched.threshold) ||
            !sameStamps ||
            payload.lastScoreTimestamp !== fetched.lastScoreTimestamp ||
            (payload.expirationTimestamp ?? null) !== (fetched.expirationTimestamp ?? null)
        ) {
            forgetHumanPassportClaim(payload.address)
            return {
                success: false,
                message:
                    "Human Passport score in the transaction does not match the score Human Passport reports; fetch it again",
            }
        }

        return {
            success: true,
            message: `Human Passport identity verified with score ${fetched.score}`,
        }
    }

    /**
     * Get Human Passport identities for a Demos address
     */
    static async getHumanPassportIdentities(
        address: string,
    ): Promise<SavedHumanPassportIdentity[]> {
        const identities = await this.getIdentities(address, "humanpassport")
        return identities || []
    }

    /**
     * The Human Passport claim a wallet signs into an identity assign, as
     * Human Passport reports it now. Admission compares every one of these
     * fields with the provider, so a wallet must send them all; the score
     * alone cannot build an admissible claim. The fetch refreshes the
     * provider cache that this node's admission reads next.
     */
    static async getHumanPassportClaim(address: string): Promise<HumanPassportClaim> {
        const v = await HumanPassportProvider.getInstance().verifyAddress(address, true)
        return {
            address: v.address,
            verificationMethod: "api",
            score: v.score,
            threshold: v.threshold,
            stamps: v.stamps,
            lastScoreTimestamp: v.lastScoreTimestamp,
            expirationTimestamp: v.expirationTimestamp,
        }
    }
}
