import _ from "lodash"
import log from "src/utilities/logger"
import { SyncData } from "../peer/Peer"
import { Waiter } from "@/utilities/waiter"
import { PeerManager, Peer } from "../peer"
import { emptyResponse } from "./server_rpc"
import { getSharedState } from "src/utilities/sharedState"
import {
    hexToUint8Array,
    ucrypto,
    uint8ArrayToHex,
} from "@kynesyslabs/demosdk/encryption"
import { RPCResponse, SigningAlgorithm } from "@kynesyslabs/demosdk/types"
import TxValidatorPool from "../blockchain/validation/txValidatorPool"
import {
    HELLO_PEERLIST_SAMPLE_SIZE,
    helloOmniAdvertMessage,
    helloResponseMessage,
    standbyKeepsKnownUrl,
    URL_BOUND_TO_OTHER,
} from "../peer/helloAuth"
import GossipManager from "../gossip/GossipManager"
import { parseNodeUrl } from "src/config"
import { reportTwin } from "../peer/identityLiveness"
import { corroborateSyncData } from "../peer/syncClaims"
import { signingStopState } from "../identity/signingRecord"
import { peerIdentityKey } from "./peerHttpAuth"
import { takeHelloBackSlot } from "../peer/helloBackSlots"
import { ADDRESS_CHANGE_RATE_LIMITED, PEER_TABLE_FULL } from "../peer/peerTableLimits"

export interface HelloPeerRequest {
    url: string
    publicKey: string
    signature: {
        type: SigningAlgorithm
        data: string
    }
    syncData: SyncData
    nonce?: string
    /** Hash of the caller's block 0. Absent from nodes that predate the check. */
    genesisHash?: string
    /** The caller has stopped signing: it must not take over its key's URL. */
    standby?: boolean
}

/**
 * Proof that the node answering this hello holds our key and serves the
 * URL we advertise. Bound to the caller's nonce so it cannot be replayed.
 */
async function signHelloResponse(nonce: string, standby = false) {
    const url = getSharedState.exposedUrl
    const signed = await TxValidatorPool.getInstance().sign(
        getSharedState.signingAlgorithm,
        helloResponseMessage(nonce, url, standby),
    )
    return {
        identity: getSharedState.publicKeyHex,
        url,
        signature: {
            type: getSharedState.signingAlgorithm,
            data: uint8ArrayToHex(signed.signature),
        },
    }
}

/**
 * Our Omni port, signed over the caller's nonce and our URL: a port
 * rewritten on the way would otherwise send the caller's peer calls to
 * another service on our host.
 */
async function signedOmniAdvert(nonce: string | undefined) {
    const advert = getSharedState.omniAdvert
    if (!advert || !nonce) {
        return {}
    }
    const signed = await TxValidatorPool.getInstance().sign(
        getSharedState.signingAlgorithm,
        helloOmniAdvertMessage(nonce, getSharedState.exposedUrl, advert.port),
    )
    return {
        omni: {
            port: advert.port,
            signature: {
                type: getSharedState.signingAlgorithm,
                data: uint8ArrayToHex(signed.signature),
            },
        },
    }
}

const signingStopped = () =>
    signingStopState(getSharedState.identityFile).stopped

/**
 * The signed part of our reply. Signing can stop while the signatures are
 * made; a reply signed as an active node after that would let a caller move
 * our key's URL to this copy, which refuses to vote. A stop is not undone
 * while we run, so one re-sign as standby is enough.
 */
async function signedHelloProof(nonce: string | undefined) {
    const standby = signingStopped()
    const proof = {
        ...(standby ? { standby: true } : {}),
        ...(nonce ? await signHelloResponse(nonce, standby) : {}),
        ...(await signedOmniAdvert(nonce)),
    }
    if (!standby && signingStopped()) {
        return signedHelloProof(nonce)
    }
    return proof
}

function gossipAdvert() {
    const multiaddr = GossipManager.isEnabled()
        ? GossipManager.getInstance().getListenAddr()
        : null
    if (!multiaddr) {
        return {}
    }
    return {
        gossip: { peerId: GossipManager.getInstance().getPeerId(), multiaddr },
    }
}

/** Starts a slotted verification hello for `identity` at `url`; returns false when no slot is free. */
function startAddressVerification(peerManager: PeerManager, identity: string, url: URL): boolean {
    if (PeerManager.verifying.has(identity)) return true
    const release = takeHelloBackSlot(url, peerManager.isKnownValidator(identity))
    if (!release) return false
    peerManager.recordAddressChange?.(identity, url.origin, false)
    void PeerManager.sayHelloToPeer(new Peer(url.origin, identity), true)
        .catch(error => log.warning(`[Hello Peer Listener] Verifying ${identity} @ ${url.origin} failed: ${error instanceof Error ? error.message : String(error)}`))
        .finally(release)
    return true
}

/**
 * Why a stranger gets no hello-back now, or the release of the slot its
 * hello-back takes: the table must have room for its key, and the hello-backs
 * in flight to strangers are bounded (helloBackSlots).
 */
function helloBackRefusal(peerManager: PeerManager, peer: Peer): string | (() => void) {
    if (!peerManager.hasRoomFor(peer.identity)) return PEER_TABLE_FULL
    const url = parseNodeUrl(peer.connection.string)
    if (!url) return "Invalid connection string: " + peer.connection.string
    return (
        takeHelloBackSlot(url, peerManager.isKnownValidator(peer.identity)) ??
        "Too many peers being verified; say hello again later"
    )
}

// Hello Peer takes the request of an already authenticated client and treat the client as a peer
// ! More robust checks should be done in the hello peer routine to avod adding invalid peers that may block the network
export async function manageHelloPeer(
    content: HelloPeerRequest,
    sender: string,
): Promise<RPCResponse> {
    // Prepare the response
    const response: RPCResponse = _.cloneDeep(emptyResponse)

    const peerObject = new Peer()
    // One key is one peer, however the hello spells it.
    peerObject.identity = peerIdentityKey(content.publicKey)
    peerObject.connection.string = content.url

    if (sender.toLowerCase() !== content.publicKey.toLowerCase()) {
        log.error(
            `[Hello Peer Listener] Sender ${sender} does not match the announced identity ${content.publicKey}`,
        )
        response.result = 401
        response.response = false
        response.extra = {
            msg: "sender does not match the announced identity",
        }
        return response
    }

    // Check if the authentication info is valid based on the sender info from the headers
    const signatureValid = await TxValidatorPool.getInstance().verify({
        algorithm: content.signature.type,
        message: new TextEncoder().encode(content.url),
        signature: hexToUint8Array(content.signature.data as string),
        publicKey: hexToUint8Array(sender),
    })

    if (!signatureValid) {
        log.error(
            "[Hello Peer Listener] Invalid authentication info for: " +
                peerObject.identity +
                " @ " +
                peerObject.connection.string,
        )
        response.result = 401
        response.response = false
        response.extra = {
            msg: "invalid authentication info",
        }
        return response
    }

    if (
        peerObject.identity.toLowerCase() ===
        getSharedState.publicKeyHex.toLowerCase()
    ) {
        const theirs = parseNodeUrl(content.url)?.origin
        const ours = parseNodeUrl(getSharedState.exposedUrl)?.origin
        if (theirs && theirs !== ours) reportTwin("hello", theirs)
        response.result = 200
        response.response = true
        response.extra = {
            msg: "Peer is us: skipping",
            ...(content.nonce ? await signHelloResponse(content.nonce) : {}),
        }
        return response
    }

    const peerManager = PeerManager.getInstance()

    // The caller must be on our network. Until our own block 0 is loaded
    // there is nothing to compare against, so it is told to come back.
    const ourGenesis = getSharedState.genesisBlockHash
    if (!ourGenesis) {
        response.result = 503
        response.response = false
        response.extra = { msg: "genesis not loaded yet, retry later" }
        return response
    }
    if (typeof content.genesisHash !== "string") {
        log.warning(
            `[Hello Peer Listener] ${peerObject.identity} @ ${content.url} sent no genesis hash (old node?): not adding it until it upgrades`,
        )
        response.result = 426
        response.response = false
        response.extra = { msg: "hello carries no genesis hash: upgrade required" }
        return response
    }
    if (content.genesisHash !== ourGenesis) {
        log.warning(
            `[Hello Peer Listener] ${peerObject.identity} @ ${content.url} is on another network (genesis ${content.genesisHash}, ours ${ourGenesis}): refusing`,
        )
        peerManager.removeOnlinePeer(peerObject.identity)
        peerManager.removeOfflinePeer(peerObject.identity)
        response.result = 409
        response.response = false
        response.extra = {
            msg: "genesis mismatch",
            genesisHash: ourGenesis,
        }
        return response
    }

    // Add the peer as authenticated
    peerObject.verification.status = true

    // ! TODO Add info checking
    peerObject.status.ready = true
    peerObject.status.online = true
    peerObject.status.timestamp = Date.now()

    const known = peerManager.getPeer(peerObject.identity)

    // Only a known caller's claim is probed, and at the address we already
    // hold for it: the URL in this hello is the caller's word, not yet shown
    // to reach it, and probing it would let a peer point our requests
    // anywhere. A stranger is probed by our hello back once that reaches it.
    peerObject.sync = await corroborateSyncData(content.syncData, known)

    // Where we last saw the caller online, if that is somewhere else.
    const knownOrigin = known
        ? parseNodeUrl(known.connection.string)?.origin
        : null
    const callerKnownAt =
        known?.status.online &&
        knownOrigin &&
        knownOrigin !== parseNodeUrl(content.url)?.origin
            ? known.connection.string
            : undefined

    // A copy that stopped signing leaves the entry with the copy that signs,
    // also while that copy is listed offline: taking its place there would
    // route the key's consensus calls to a node that refuses every vote.
    const listed = known ?? peerManager.getOfflinePeer(peerObject.identity)
    const standbyElsewhere = standbyKeepsKnownUrl(
        listed?.connection.string,
        content.url,
        content.standby,
    )

    const rejectPeer = (msg: string, result = 400): RPCResponse => {
        response.result = result
        response.response = false
        response.extra = { msg: "Peer not added to peerlist: " + msg }
        return response
    }

    if (known) {
        if (!standbyElsewhere) {
            const claimedUrl = parseNodeUrl(content.url)
            if (knownOrigin && claimedUrl && knownOrigin === claimedUrl.origin) {
                const [isAddedToPeerlist, message] = peerManager.addPeer(peerObject, true)
                if (!isAddedToPeerlist) return rejectPeer(message)
            } else {
                const [acceptable, message] = peerManager.canAddPeer(peerObject)
                if (!acceptable) {
                    if (claimedUrl && message.startsWith(URL_BOUND_TO_OTHER)) {
                        startAddressVerification(peerManager, peerObject.identity, claimedUrl)
                    }
                    return rejectPeer(message, message === ADDRESS_CHANGE_RATE_LIMITED ? 429 : 400)
                }
                if (claimedUrl && !startAddressVerification(peerManager, peerObject.identity, claimedUrl)) {
                    return rejectPeer("Too many peers being verified; say hello again later")
                }
                peerObject.connection.string = known.connection.string
                peerManager.addPeer(peerObject, true)
            }
        }
    } else if (!standbyElsewhere) {
        // Stranger: the caller proved it holds the key, not that the URL
        // reaches it. Hello back and let the verified reply add it.
        const [acceptable, message] = peerManager.canAddPeer(peerObject)
        if (!acceptable) {
            response.result = message === ADDRESS_CHANGE_RATE_LIMITED ? 429 : 400
            response.response = false
            response.extra = {
                msg: "Peer not added to peerlist: " + message,
            }
            return response
        }

        if (!PeerManager.verifying.has(peerObject.identity)) {
            const refusal = helloBackRefusal(peerManager, peerObject)
            if (typeof refusal === "string") {
                response.result = 400
                response.response = false
                response.extra = { msg: "Peer not added to peerlist: " + refusal }
                return response
            }
            const claimedOrigin = parseNodeUrl(peerObject.connection.string)?.origin
            if (claimedOrigin) peerManager.recordAddressChange?.(peerObject.identity, claimedOrigin, false)
            log.info(
                `[Hello Peer Listener] New peer ${peerObject.identity} @ ${peerObject.connection.string}: verifying with a hello back`,
            )
            // The slot is held until the peers the reply names have been
            // greeted too.
            void PeerManager.sayHelloToPeer(peerObject, true)
                .catch(error =>
                    log.warning(
                        `[Hello Peer Listener] Hello back to ${peerObject.identity} failed: ${
                            error instanceof Error ? error.message : String(error)
                        }`,
                    ),
                )
                .finally(refusal)
        }
    }

    // INFO: Return a list of all our connected peers

    response.result = 200
    response.response = true
    response.extra = {
        msg: "Peer connected",
        ...(callerKnownAt ? { callerKnownAt } : {}),
        ...(await signedHelloProof(content.nonce)),
        ...gossipAdvert(),
        syncData: peerManager.ourSyncData,
        genesisHash: ourGenesis,
        peerlist: peerManager
            .getPeers()
            .filter(
                peer =>
                    peer.identity !== getSharedState.publicKeyHex &&
                    peer.identity !== peerObject.identity,
            )
            .sort(() => Math.random() - 0.5)
            .slice(0, HELLO_PEERLIST_SAMPLE_SIZE)
            .map(peer => ({
                url: peer.connection.string,
                publicKey: peer.identity,
            })),
    }

    if (Waiter.isWaiting(Waiter.keys.STARTUP_HELLO_PEER)) {
        Waiter.resolve(Waiter.keys.STARTUP_HELLO_PEER, response)
    }

    return response
}
