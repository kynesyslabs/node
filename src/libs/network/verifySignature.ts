/**
 * Signature Verification Utility
 *
 * Shared signature verification logic for both rate limiter middleware
 * and RPC route handlers. Supports ed25519, falcon, and ml-dsa algorithms.
 */

import { ucrypto, hexToUint8Array } from "@kynesyslabs/demosdk/encryption"
import { Ed25519SignedObject, signedObject } from "@kynesyslabs/demosdk/types"
import log from "src/utilities/logger"
import Hashing from "src/libs/crypto/hashing"
import { isRefusedEd25519 } from "src/libs/crypto/ed25519Refusal"
import TxValidatorPool from "../blockchain/validation/txValidatorPool"
import { PoolBusyError } from "../blockchain/validation/txValidatorPool.errors"
import { audienceKey, httpAuthMessage } from "./peerHttpAuth"
import { SeenAuthMessages } from "./authReplayCache"
import { getSharedState } from "src/utilities/sharedState"

/**
 * Max age of a timestamp-bound auth header (audit C3b). A captured header is
 * only replayable within this window, not forever.
 */
export const AUTH_TIMESTAMP_MAX_AGE_MS = 5 * 60 * 1000

/**
 * Body-bound requests accepted within the timestamp window; a repeat is a
 * replay. Sized well above what honest peers send in one window.
 */
export const seenAuthMessages = new SeenAuthMessages(200_000)

/**
 * Timestamp-form auth headers that verified, until they expire. That form
 * is valid for AUTH_TIMESTAMP_MAX_AGE_MS and may be sent again, so a copy is
 * answered from here instead of being verified once more.
 */
const VERIFIED_HEADERS_MAX = 20_000
const verifiedHeaders = new Map<string, number>()

function headerVerified(key: string, now: number): boolean {
    const expiry = verifiedHeaders.get(key)
    if (expiry === undefined) return false
    if (expiry > now) return true
    verifiedHeaders.delete(key)
    return false
}

function rememberVerifiedHeader(key: string, expiry: number): void {
    if (verifiedHeaders.size >= VERIFIED_HEADERS_MAX) {
        const oldest = verifiedHeaders.keys().next().value
        if (oldest !== undefined) verifiedHeaders.delete(oldest)
    }
    verifiedHeaders.set(key, expiry)
}

/**
 * The replay cache lives in memory, so it starts empty: a request signed
 * before this process started could be replayed once. Body-bound requests
 * signed before then are refused; the slack covers a peer clock a little
 * behind ours.
 */
export const PROCESS_START_MS = Date.now()
export const PROCESS_START_MONO_MS = performance.now()

/**
 * When this process started, on the wall clock as it reads now. Taken as
 * uptime on the monotonic clock, so a clock set back after start moves the
 * start back with it instead of refusing every fresh request until the wall
 * clock catches up with the old reading.
 */
function processStartMs(now: number): number {
    return now - (performance.now() - PROCESS_START_MONO_MS)
}
export const RESTART_CLOCK_SLACK_MS = 2_000

/**
 * How far ahead of our clock a call the sudo key signed for this node may be
 * dated: a sudo call raises the durable replay floor to its timestamp, and
 * one dated far ahead would refuse every honest call until the clock caught
 * up. Peers name this node too and are not held to it: their clocks differ
 * by more, and their signing sequence runs ahead of the clock under load.
 */
export const AUDIENCE_FUTURE_SLACK_MS = 5_000

export interface VerificationResult {
    /**
     * Whether the signature is valid
     */
    valid: boolean

    /** Not judged: the worker pool was full. Not a failure of the signer. */
    busy?: boolean

    /**
     * The full identity string (e.g., "ed25519:abc123...")
     */
    identity: string | null

    /**
     * The public key portion (hex string without algorithm prefix)
     */
    publicKey: string | null

    /**
     * The signature algorithm used
     */
    algorithm: string | null

    /**
     * The body hash the signature covers, when the caller used the
     * body-bound form; the body itself still has to be checked against it.
     */
    bodyHash?: string | null

    /** Whether the signature names this node as the request's audience. */
    audienceBound?: boolean

    /** The timestamp the signature covers, in the body-bound form. */
    timestamp?: number

    /**
     * Set on a refusal when the request is sound but names another node:
     * its signature verifies and its timestamp is in the window. It was
     * signed for delivery elsewhere, so the refusal is not a failed check of
     * its signer or of the address it came from.
     */
    forAnotherNode?: boolean

    /**
     * Error message if verification failed
     */
    error?: string
}

const SUPPORTED_ALGORITHMS = ["ed25519", "falcon", "ml-dsa"]


/**
 * Verify a signature from request headers
 *
 * Matches the logic in validateIdentityHeaders from server_rpc.ts:
 * - For "algorithm:publicKey" format: message = publicKey hex (splits[1])
 * - For plain identity format: message = full identity string
 *
 * @param identity - The identity header value (e.g., "ed25519:abc123..." or plain hex)
 * @param signature - The signature header value (hex encoded)
 * @returns Verification result with identity details
 */
export async function verifySignature(
    identity: string,
    signature: string,
    timestamp?: string | null,
    requireTimestampBinding = false,
    bodyHash?: string | null,
    audience?: string | null,
    options: { reserved?: boolean } = {},
): Promise<VerificationResult> {
    if (!identity || !signature) {
        return {
            valid: false,
            identity: null,
            publicKey: null,
            algorithm: null,
            error: "Missing identity or signature",
        }
    }

    // The body-bound form is only sent by upgraded nodes, so its timestamp
    // is checked whatever the fork state.
    const bodyBound = typeof bodyHash === "string"
    if (bodyBound && !/^[0-9a-f]{64}$/.test(bodyHash)) {
        return {
            valid: false,
            identity,
            publicKey: null,
            algorithm: null,
            error: "Malformed body-hash header",
        }
    }

    // An audience is part of the body-bound form only, and must be us. One
    // that is not us is refused below, once the rest of the request has been
    // checked: the refusal then tells a sound request from one that is not.
    const audienceBound = typeof audience === "string"
    if (audienceBound && !bodyBound) {
        return {
            valid: false,
            identity,
            publicKey: null,
            algorithm: null,
            error: "Audience needs a body-bound signature",
        }
    }
    const ours = getSharedState.publicKeyHex
    const forAnotherNode =
        audienceBound && (!ours || audienceKey(audience) !== audienceKey(ours))

    // The body-bound form names our network; until it is known no such
    // request can be checked, so peer methods are not served yet.
    const genesisHash = getSharedState.genesisBlockHash
    if (bodyBound && !genesisHash) {
        return {
            valid: false,
            identity,
            publicKey: null,
            algorithm: null,
            error: "Genesis hash not known yet",
        }
    }

    // AUDIT C3b — when timestamp-binding is required (nonceEnforcement fork
    // active), the auth signature must cover `${identity}:${timestamp}` with a
    // fresh timestamp, so a captured header is not a static replayable bearer
    // token. A legacy client that signs the bare public key (no/empty
    // timestamp) is rejected with a clear upgrade message.
    if (requireTimestampBinding || bodyBound) {
        const timestampError =
            checkAuthTimestamp(timestamp) ??
            (bodyBound
                ? restartReplayError(Number(timestamp), audienceBound && isSudoIdentity(identity))
                : null)
        if (timestampError) {
            return {
                valid: false,
                identity,
                publicKey: null,
                algorithm: null,
                error: timestampError,
            }
        }
    }

    try {
        // "algorithm:publicKeyHex" signs the bare key hex in legacy form;
        // the plain format (just the key hex) signs the whole identity.
        const { algorithm, publicKeyHex } = identityKey(identity)

        // Body-bound form signs identity, timestamp and body hash; the
        // timestamp form signs sha256(`${identity}:${timestamp}`); legacy
        // form signs the bare publicKey hex or plain identity.
        let authMessage = publicKeyHex
        if (bodyBound) {
            authMessage = httpAuthMessage(
                genesisHash!,
                identity,
                timestamp!,
                bodyHash!,
                audienceBound ? audienceKey(audience) : undefined,
            )
        } else if (requireTimestampBinding) {
            authMessage = Hashing.sha256(`${identity}:${timestamp}`)
        }

        const signatureObj: signedObject = {
            algorithm: algorithm,
            signature: hexToUint8Array(signature),
            message: new TextEncoder().encode(authMessage),
            publicKey: hexToUint8Array(publicKeyHex),
        } as Ed25519SignedObject

        const headerKey =
            !bodyBound && requireTimestampBinding
                ? Hashing.sha256(`${identity}|${timestamp}|${signature.toLowerCase()}`)
                : null
        const isValid =
            (headerKey !== null && headerVerified(headerKey, Date.now())) ||
            (!(
                algorithm === "ed25519" &&
                isRefusedEd25519(signatureObj.publicKey, signatureObj.signature)
            ) &&
                (await TxValidatorPool.getInstance().verifyUnlessBusy(signatureObj, options)))
        if (isValid && headerKey !== null) {
            rememberVerifiedHeader(headerKey, Number(timestamp) + AUTH_TIMESTAMP_MAX_AGE_MS)
        }

        // Never served here, so it takes no place in the replay memory.
        if (isValid && forAnotherNode) {
            return {
                valid: false,
                identity,
                publicKey: publicKeyHex,
                algorithm,
                error: "Request is for another node",
                forAnotherNode: true,
            }
        }

        if (
            isValid &&
            bodyBound &&
            !seenAuthMessages.claim(
                authMessage,
                Number(timestamp) + AUTH_TIMESTAMP_MAX_AGE_MS,
            )
        ) {
            log.debug(`[verifySignature] Replayed request from: ${identity}`)
            return {
                valid: false,
                identity,
                publicKey: publicKeyHex,
                algorithm,
                error: "Replayed request",
            }
        }

        if (isValid) {
            return {
                valid: true,
                identity,
                publicKey: publicKeyHex,
                algorithm,
                bodyHash: bodyBound ? bodyHash : null,
                audienceBound,
                timestamp: bodyBound ? Number(timestamp) : undefined,
            }
        }

        log.debug(`[verifySignature] Invalid signature for: ${identity}`)
        return {
            valid: false,
            identity,
            publicKey: publicKeyHex,
            algorithm,
            error: "Invalid signature",
        }
    } catch (error) {
        if (error instanceof PoolBusyError) {
            return {
                valid: false,
                identity,
                publicKey: null,
                algorithm: null,
                error: "Node busy, retry later",
                busy: true,
            }
        }
        log.error(`[verifySignature] Error verifying signature: ${error}`)
        return {
            valid: false,
            identity,
            publicKey: null,
            algorithm: null,
            error: `Verification error: ${error}`,
        }
    }
}

/**
 * Why a body-bound request may be one this node accepted before it last
 * started, which the replay memory, empty since then, cannot recognise.
 * The start is taken as uptime, so a clock set back does not cut the node
 * off. Sudo calls are guarded across restarts by the durable floor
 * (sudoReplayFloor); here they are only kept from being dated far ahead,
 * which would hold that floor above every honest call.
 */
function restartReplayError(ts: number, sudoSigned: boolean, now = Date.now()): string | null {
    const startedAt = processStartMs(now)
    if (ts < startedAt - RESTART_CLOCK_SLACK_MS) {
        return "Auth timestamp predates this node's start"
    }
    if (sudoSigned && ts > now + AUDIENCE_FUTURE_SLACK_MS) {
        return "Auth timestamp is ahead of this node's clock"
    }
    return null
}

/**
 * The algorithm and key an identity header names: "algorithm:publicKeyHex",
 * or the bare key hex, which is ed25519. The key is the raw hex, not
 * normalized, and is the sender the RPC route goes by.
 */
/**
 * The algorithm and key a signed identity is verified with. Anything that
 * grants a key's privileges before verification must read the key here too,
 * or a request signed by one key could claim another's.
 */
export function identityKey(identity: string): { algorithm: string; publicKeyHex: string } {
    const splits = identity.split(":")
    const prefixed = splits.length > 1 && SUPPORTED_ALGORITHMS.includes(splits[0])
    return prefixed
        ? { algorithm: splits[0], publicKeyHex: splits[1] }
        : { algorithm: "ed25519", publicKeyHex: identity }
}

/**
 * Whether the sudo key signed as `identity`, read as the RPC route reads the
 * sender it compares with that key. Only its calls raise the durable replay
 * floor.
 */
function isSudoIdentity(identity: string): boolean {
    const sudo = getSharedState.genesisSudoPubkey
    return !!sudo && identityKey(identity).publicKeyHex === sudo
}

/** Why a timestamp-bound auth header's timestamp is refused, or null if fresh. */
export function checkAuthTimestamp(timestamp?: string | null): string | null {
    if (!timestamp) {
        return "Missing timestamp header — update your SDK (auth now requires a timestamp-bound signature)"
    }
    const ts = Number(timestamp)
    if (!Number.isFinite(ts)) {
        return "Malformed timestamp header"
    }
    if (Math.abs(Date.now() - ts) > AUTH_TIMESTAMP_MAX_AGE_MS) {
        return "Auth timestamp outside acceptable window"
    }
    return null
}

/**
 * Check if a public key is in the whitelist
 *
 * @param publicKey - The public key to check (hex string)
 * @param whitelistedKeys - Array of whitelisted public keys
 * @returns true if the key is whitelisted
 */
export function isKeyWhitelisted(
    publicKey: string | null,
    whitelistedKeys: string[],
): boolean {
    if (!publicKey || whitelistedKeys.length === 0) {
        return false
    }

    // Normalize: remove any "0x" prefix and convert to lowercase for comparison
    const normalizedKey = publicKey.toLowerCase().replace(/^0x/, "")

    return whitelistedKeys.some(
        key => key.toLowerCase().replace(/^0x/, "") === normalizedKey,
    )
}
