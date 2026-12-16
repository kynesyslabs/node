import { web2ProofBindingActiveForPendingBlock } from "@/forks/web2ProofBindingGate"
import { telegramSenderBindingActive } from "@/forks/telegramSenderBindingGate"
import { isTelegramBotKey, telegramBotKeysActive } from "@/forks/telegramBotKeysGate"
import { web2BoundProofMessage } from "./web2/boundMessage"
import { GithubProofParser } from "./web2/github"
import { TwitterProofParser } from "./web2/twitter"
import { DiscordProofParser } from "./web2/discord"
import { DomainProofParser, DOMAIN_PROOF_PATH } from "./web2/domain"
import { type Web2ProofParser, nonCanonicalClaim } from "./web2/parsers"
import { Web2CoreTargetIdentityPayload } from "@kynesyslabs/demosdk/abstraction"
import { hexToUint8Array, ucrypto } from "@kynesyslabs/demosdk/encryption"
import { Twitter } from "../identity/tools/twitter"
import type { GenesisBlock } from "node_modules/@kynesyslabs/demosdk/build/types/blockchain/blocks" // TODO Properly import from types
import log from "src/utilities/logger"
import { sanitizeForLog } from "src/utilities/logSafe"
import {
    TelegramAttestationPayload,
    TelegramSignedAttestation,
} from "@kynesyslabs/demosdk/abstraction"
import { toInteger } from "lodash"
import Chain from "../blockchain/chain"
import fs from "fs"
import { getSharedState } from "@/utilities/sharedState"
import TxValidatorPool from "../blockchain/validation/txValidatorPool"
import {
    noteRefusedSignature,
    signatureMemoKey,
    signatureRefusedBefore,
    telegramAttestationSizeRefusal,
} from "./telegramAttestation"

/**
 * Verifies telegram dual signature attestation (user + bot signatures)
 *
 * @param payload - The telegram identity payload
 * @param sender - The sender's ed25519 address
 * @returns Verification result
 */
/**
 * Whether `botAddress` may attest Telegram accounts. Under `telegramBotKeys`
 * only the bot keys the genesis lists do; before it, any genesis account
 * holding 1000 DEM or more.
 */
function checkBotAuthorization(botAddress: string): boolean {
    if (telegramBotKeysActive()) return isTelegramBotKey(botAddress)
    return getSharedState.genesisIdentities.has(botAddress)
}

function sameAccountKey(a: unknown, b: unknown): boolean {
    const norm = (v: unknown) =>
        typeof v === "string" ? v.trim().toLowerCase().replace(/^0x/, "") : ""
    const left = norm(a)
    return left.length > 0 && left === norm(b)
}

async function verifyTelegramProof(
    payload: Web2CoreTargetIdentityPayload,
    sender: string,
) {
    try {
        // Parse the telegram attestation from proof field
        const telegramAttestation = payload.proof as TelegramSignedAttestation
        log.debug(
            "telegramAttestation from " +
                sanitizeForLog(telegramAttestation?.payload?.telegram_user_id ?? "?"),
        )

        // Validate attestation structure
        if (!telegramAttestation.payload || !telegramAttestation.signature) {
            return {
                success: false,
                message: "Invalid telegram attestation format",
            }
        }

        const sizeRefusal = telegramAttestationSizeRefusal(
            telegramAttestation.payload,
            (telegramAttestation.signature as { data?: unknown }).data,
        )
        if (sizeRefusal) return { success: false, message: sizeRefusal }

        // REVIEW: Enhanced input validation with type safety and normalization
        // Validate attestation data types first (trusted source should have proper format)
        if (
            typeof telegramAttestation.payload.telegram_user_id !== "number" &&
            typeof telegramAttestation.payload.telegram_user_id !== "string"
        ) {
            return {
                success: false,
                message: "Invalid telegram_id type in bot attestation",
            }
        }

        if (typeof telegramAttestation.payload.username !== "string") {
            return {
                success: false,
                message: "Invalid username type in bot attestation",
            }
        }

        // Safe type conversion and normalization
        const attestationId =
            telegramAttestation.payload.telegram_user_id.toString()
        const payloadId = payload.userId?.toString() || ""

        const attestationUsername = telegramAttestation.payload.username
            .toLowerCase()
            .trim()
        const payloadUsername = payload.username?.toLowerCase()?.trim() || ""

        // Verify the telegram_id and username match with normalized comparison
        if (attestationId !== payloadId) {
            return {
                success: false,
                message: `Telegram ID mismatch: expected ${payloadId}, got ${attestationId}`,
            }
        }

        if (attestationUsername !== payloadUsername) {
            return {
                success: false,
                message: `Telegram username mismatch: expected ${payloadUsername}, got ${attestationUsername}`,
            }
        }

        // Extract the attestation components
        const { payload: attestationPayload, signature } = telegramAttestation
        const { bot_address: botAddress } = attestationPayload

        // The key that signed the challenge is the account the bot attested
        // for. Attestations are public once linked, so without this any
        // account could replay someone else's and claim their Telegram account.
        if (
            telegramSenderBindingActive() &&
            !sameAccountKey(attestationPayload.public_key, sender)
        ) {
            return {
                success: false,
                message: "Telegram attestation was not issued to the sender",
            }
        }

        // An account cannot be the bot for its own link: it would vouch for
        // a Telegram account it does not hold.
        if (
            telegramBotKeysActive() &&
            (sameAccountKey(botAddress, attestationPayload.public_key) ||
                sameAccountKey(botAddress, sender))
        ) {
            return {
                success: false,
                message: "Telegram attestation is signed by the account it links",
            }
        }

        // The bot set is in memory: checked before either signature, so a
        // link from an unknown bot costs no verify at apply.
        if (!checkBotAuthorization(botAddress)) {
            return {
                success: false,
                message: telegramBotKeysActive()
                    ? "Unauthorized bot - not a Telegram bot key of this network"
                    : "Unauthorized bot - not found in genesis addresses",
            }
        }

        // Prepare the message that was signed (stringify the payload for consistent hashing)
        const messageToVerify = JSON.stringify(attestationPayload)
        const memoKey = signatureMemoKey(
            String(botAddress),
            String(signature.type),
            signature.data,
            messageToVerify,
            String(attestationPayload.public_key),
            String(attestationPayload.signature),
        )
        if (signatureRefusedBefore(memoKey)) {
            return {
                success: false,
                message: "Telegram attestation signature verification failed before",
            }
        }

        // Both signatures are checked in this thread, not on the worker pool:
        // apply re-checks a Telegram link, and a pool that is busy or down
        // would fail it on one node while the others link it.
        const botSignatureValid = await ucrypto.verify({
            algorithm: signature.type,
            message: new TextEncoder().encode(messageToVerify),
            publicKey: hexToUint8Array(botAddress), // Bot's public key
            signature: hexToUint8Array(signature.data), // Bot signature
        })

        if (!botSignatureValid) {
            noteRefusedSignature(memoKey)
            return {
                success: false,
                message: "Bot signature verification failed",
            }
        }

        // The user's signature is checked after the bot's, which a sender
        // cannot forge for a genesis bot.
        const userSignatureValid = await ucrypto.verify({
            algorithm: "ed25519",
            message: new TextEncoder().encode(attestationPayload.challenge),
            publicKey: hexToUint8Array(attestationPayload.public_key),
            signature: hexToUint8Array(attestationPayload.signature),
        })

        if (!userSignatureValid) {
            noteRefusedSignature(memoKey)
            return {
                success: false,
                message: "User challenge signature verification failed",
            }
        }

        return {
            success: true,
            message: "Telegram proof verified successfully",
        }
    } catch (error) {
        const errorMsg = error instanceof Error ? error.message : String(error)
        return {
            success: false,
            message: `Failed to verify telegram proof: ${errorMsg}`,
        }
    }
}

/**
 * Fetches the proof data using the appropriate parser and verifies the signature
 *
 * @param payload - The proof payload
 * @returns true if the proof is valid, false otherwise
 */
export async function verifyWeb2Proof(
    payload: Web2CoreTargetIdentityPayload,
    sender: string,
) {
    let parser:
        | typeof TwitterProofParser
        | typeof GithubProofParser
        | typeof DiscordProofParser
        | typeof DomainProofParser

    switch (payload.context) {
        case "twitter":
            parser = TwitterProofParser
            break
        case "github":
            parser = GithubProofParser
            break
        case "telegram":
            // Telegram uses dual signature validation, handle separately
            return await verifyTelegramProof(payload, sender)
        case "discord":
            parser = DiscordProofParser
            break
        case "domain": {
            // The proof must be the well-known file ON the claimed domain.
            // Binding the proof URL's host to the claimed hostname is what stops
            // a sender from pointing at someone else's (their own) valid proof
            // while claiming an unrelated domain.
            let proofUrl: URL
            try {
                proofUrl = new URL(payload.proof as string)
            } catch {
                return {
                    success: false,
                    message: "Invalid domain proof URL",
                }
            }
            if (proofUrl.protocol !== "https:") {
                return {
                    success: false,
                    message: "Domain proof URL must use https",
                }
            }
            if (proofUrl.pathname !== DOMAIN_PROOF_PATH) {
                return {
                    success: false,
                    message: `Domain proof must be hosted at ${DOMAIN_PROOF_PATH}`,
                }
            }
            // Reject non-default ports: URL.hostname strips the port, so the
            // host<->claim check below would otherwise pass example.com:9999,
            // letting a claim ride on a service the owner may not control.
            if (proofUrl.port !== "") {
                return {
                    success: false,
                    message: "Domain proof URL must use the default https port",
                }
            }
            // The claimed domain comes from an untrusted payload; guard its type
            // before calling toLowerCase() (optional chaining only covers
            // null/undefined, so a non-string would throw and escape as a 500
            // instead of a clean verification failure).
            if (typeof payload.username !== "string") {
                return {
                    success: false,
                    message: "Domain proof is missing a valid claimed domain",
                }
            }
            // proofUrl.hostname is already lower-cased by the URL parser;
            // normalise the client-supplied username so casing never mismatches.
            if (proofUrl.hostname !== payload.username.toLowerCase()) {
                return {
                    success: false,
                    message: "Proof host does not match the claimed domain",
                }
            }
            parser = DomainProofParser
            break
        }
        default:
            return {
                success: false,
                message: `Unsupported proof context: ${payload.context}`,
            }
    }

    const nonCanonical = nonCanonicalClaim(payload.context, {
        username: payload.username,
        userId: payload.userId,
    })
    if (nonCanonical) {
        return { success: false, message: nonCanonical }
    }

    // INFO: Check if Twitter account is a bot
    if (payload.context === "twitter") {
        const isBot = await Twitter.getInstance().checkIsBot(
            payload.username,
            payload.userId,
        )
        if (isBot === undefined) {
            return {
                success: false,
                message: "Failed to verify Twitter/X account",
            }
        }

        if (isBot) {
            return {
                success: false,
                message: "You cannot connect this Twitter/X account",
            }
        }
    }

    const instance = await parser.getInstance()

    // The following contexts will need parsing, so we can assume payload.proof is a string
    try {
        const { message, type, signature } = await instance.readData(
            payload.proof as string,
            { username: payload.username, userId: payload.userId, sender },
        )
        // Domain proofs (#897 / DEM-767): the signed message is domain-separated
        // and bound to the verified host AND the sender, so a signature can't be
        // lifted onto another domain, identity, or web2 context. Reconstruct it
        // from payload.username (already asserted === the proof URL host above)
        // and the tx sender; the parsed payload tag is ignored for domain.
        // This shape MUST stay in lockstep with the SDK's createDomainProofPayload.
        // Freshness (nonce/issuedAt) is the Tier-2 follow-up tracked in DEM-767.
        // Every context binds its claim into the signed message: `domain` to
        // the verified host, the rest to context + claimed handle. Without it
        // the signed text is the constant "dw2p", and a proof copied out of
        // someone's public post is a valid proof under whatever handle it is
        // republished on — enough to claim a handle the signer does not own.
        const boundMessage =
            payload.context === "domain"
                ? `dacs-domain:v1:${(payload.username as string).toLowerCase()}:${sender}`
                : web2BoundProofMessage(
                      payload.context,
                      String(payload.username ?? ""),
                      sender,
                  )
        try {
            const verifyAgainst = async (candidate: string) =>
                await TxValidatorPool.getInstance().verify({
                    algorithm: type,
                    message: new TextEncoder().encode(candidate),
                    publicKey: hexToUint8Array(sender),
                    signature: hexToUint8Array(signature),
                })

            let verified = await verifyAgainst(boundMessage)

            // Until the fork activates, a proof signed the old way (the parsed
            // payload tag, i.e. the constant) still verifies, so clients can
            // migrate without a flag day. `domain` was already bound when it
            // shipped and never accepts the legacy shape.
            if (
                !verified &&
                payload.context !== "domain" &&
                !web2ProofBindingActiveForPendingBlock()
            ) {
                verified = await verifyAgainst(message)
            }

            return {
                success: verified,
                message: verified
                    ? `Verified ${payload.context} proof`
                    : `Failed to verify ${payload.context} proof`,
            }
        } catch (error) {
            const errorMsg = error instanceof Error ? error.message : String(error)
            return {
                success: false,
                message: `Failed to verify ${
                    payload.context
                } proof: ${errorMsg}`,
            }
        }
    } catch (error) {
        log.error(error)
        const errorMsg = error instanceof Error ? error.message : String(error)
        return {
            success: false,
            message: errorMsg,
        }
    }
}

export { TwitterProofParser, Web2ProofParser }
