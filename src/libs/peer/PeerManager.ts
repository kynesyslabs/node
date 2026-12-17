/* LICENSE

© 2023 by KyneSys Labs, licensed under CC BY-NC-ND 4.0

Full license text: https://creativecommons.org/licenses/by-nc-nd/4.0/legalcode
Human readable license: https://creativecommons.org/licenses/by-nc-nd/4.0/

KyneSys Labs: https://www.kynesys.xyz/

*/

import fs from "fs"
import { mayDialGossipOf } from "../gossip/gossipDialGate"
import crypto from "node:crypto"
import Peer from "./Peer"
import log from "src/utilities/logger"
import { getSharedState } from "src/utilities/sharedState"
import { isLoopbackHost, parseNodeUrl } from "src/config"
import { canonicalIpv6 } from "src/config/nodeUrl"
import { isPublicAddress, resolvePublicAddress } from "src/utilities/outboundAddress"
import { peerLookupAll } from "./peerLookup"
import { peerHostKey, rememberPeerHostAddress } from "./peerHostAddress"
import { takeHelloBackSlot } from "./helloBackSlots"
import net from "node:net"
import { RPCResponse } from "@kynesyslabs/demosdk/types"
import type { HelloPeerRequest } from "../network/manageHelloPeer"
import {
    helloOmniAdvertMessage,
    helloResponseMessage,
    replyPeerlist,
    standbyKeepsKnownUrl,
    URL_BOUND_TO_OTHER,
} from "./helloAuth"
import { audienceKey, peerIdentityKey } from "../network/peerHttpAuth"
import { isSelfProof, noteCallerKnownAt } from "./identityLiveness"
import { signingStopState } from "../identity/signingRecord"
import { corroborateSyncData } from "./syncClaims"
import {
    hexToUint8Array,
    ucrypto,
    uint8ArrayToHex,
} from "@kynesyslabs/demosdk/encryption"
import TxValidatorPool from "../blockchain/validation/txValidatorPool"
import { Config } from "src/config"
import { PEER_LIVENESS_WINDOW_MS } from "src/utilities/constants"
import {
    OFFLINE_PEERS_MAX,
    OFFLINE_PEER_TTL_MS,
    ONLINE_NON_VALIDATOR_MAX,
    ONLINE_UNKNOWN_SET_MAX,
    PEER_TABLE_FULL,
    offlineExpired,
    offlineOverflow,
    MAX_ADDRESS_HISTORY_ENTRIES, ADDRESS_CHANGE_MAX_PER_WINDOW, ADDRESS_CHANGE_RATE_LIMITED,
    ADDRESS_CHANGE_UNVERIFIED, ADDRESS_CHANGE_WINDOW_MS,
    PEER_HOST_FULL, PEERS_PER_HOST_MAX, canonicalPeerHost, peerDestinationHost,
} from "./peerTableLimits"

export const NON_PUBLIC_PEER_URL = "Connection string does not name a public address"

export type HelloVerdict =
    | "verified"
    | "unsigned"
    | "invalid"
    /** Our nonce signed by our key at a URL known to be served by this process. */
    | "self"
    /** The peer proved its key but runs another chain (genesis block hash differs). */
    | "other-genesis"
    | "unreachable"
    | "skipped"

/**
 * Maximum unknown keys one list places at a destination host across ports.
 */
const LISTED_KEYS_PER_HOST = 2
type AddressChangeHistory = { lastOrigin: string | null; changes: { at: number; origin: string; committed: boolean }[] }

export default class PeerManager {
    private static dualStackProbe: Promise<boolean> | undefined
    private static mappedIpv4Probe: Promise<boolean> | undefined

    private static async ipv6WildcardAcceptsIpv4(): Promise<boolean> {
        const probe = (PeerManager.dualStackProbe ??= (async () => {
            let server: ReturnType<typeof Bun.serve> | undefined
            try {
                server = Bun.serve({ hostname: "::", port: 0, fetch: () => new Response("ok") })
                const response = await fetch(`http://127.0.0.1:${server.port}`, {
                    signal: AbortSignal.timeout(500),
                })
                return response.ok && await response.text() === "ok"
            } catch {
                return false
            } finally {
                server?.stop(true)
            }
        })())
        const supported = await probe
        if (!supported && PeerManager.dualStackProbe === probe) PeerManager.dualStackProbe = undefined
        return supported
    }

    private static async ipv4WildcardAcceptsMappedIpv4(): Promise<boolean> {
        const probe = (PeerManager.mappedIpv4Probe ??= (async () => {
            let server: ReturnType<typeof Bun.serve> | undefined
            try {
                server = Bun.serve({ hostname: "0.0.0.0", port: 0, fetch: () => new Response("ok") })
                const response = await fetch(`http://[::ffff:127.0.0.1]:${server.port}`, {
                    signal: AbortSignal.timeout(500),
                })
                return response.ok && await response.text() === "ok"
            } catch {
                return false
            } finally {
                server?.stop(true)
            }
        })())
        const supported = await probe
        if (!supported && PeerManager.mappedIpv4Probe === probe) PeerManager.mappedIpv4Probe = undefined
        return supported
    }

    private static instance: PeerManager
    private peerList: Record<string, Peer> // Storing all the connections, will be filtered once the request is done
    private offlinePeers: Record<string, Peer> // Storing all the offline peers to be retried later
    private seedPeers: Peer[] = [] // Bootstrap hints from the peer list file; join the table only via a verified hello
    // Anchors that refused this node after boot. The inbound hello only checks
    // the block hash, so without this they would rejoin past the genesis checks.
    private refusedAnchors = new Set<string>()
    /** When each offline entry went offline, for the table bounds. */
    private offlineSince = new Map<string, number>()
    /** Staked validator keys (audienceKey), or null until first read. */
    private validatorKeys: Set<string> | null = null
    /** Each entry's connection string and the origin parsed from it. */
    private origins = new WeakMap<Peer, { connection: string; origin: string | null; host: string | null }>()
    /** Per-key verified origin and recent address-change records. */
    private addressHistory = new Map<string, AddressChangeHistory>()

    private constructor() {
        this.peerList = {}
        this.offlinePeers = {}
    }

    get ourPeer() {
        return this.peerList[getSharedState.publicKeyHex]
    }

    get ourSyncData() {
        return this.ourPeer.sync
    }

    get ourSyncDataString() {
        const { status, block, block_hash: blockHash } = this.ourPeer.sync
        return `${status ? "1" : "0"}:${block}:${blockHash}`
    }

    static getInstance(): PeerManager {
        if (!this.instance) {
            this.instance = new PeerManager()
        }
        return this.instance
    }

    // Loading the peer list from the demos_peer.json
    loadPeerList() {
        let rawPeerList = "{}"

        try {
            rawPeerList = fs.readFileSync(getSharedState.peerListFile, "utf8")
        } catch (error) {
            // INFO: Skip no file error
            if (!(error instanceof Error && error.message.includes("ENOENT"))) {
                log.error("[PEER] Error loading peer list: " + error)
                this.peerList = {}
                return
            }
        }

        let peerList: Record<string, unknown>
        try {
            peerList = JSON.parse(rawPeerList)
        } catch (error) {
            log.warning(
                "[PEER] Corrupt peer list file, treating as empty: " + error,
            )
            peerList = {}
        }

        // INFO: If this peer is not in peer list, add it
        if (!peerList[getSharedState.publicKeyHex]) {
            peerList[getSharedState.publicKeyHex] =
                getSharedState.connectionString
        }

        // Creating a peer object for each peer in the peer list, assigning the connection string and adding it to the peer list
        for (const peer in peerList) {
            const peerObject = this.createNewPeer(peer)
            // REVIEW: Handle both old format (string) and new format (object with url property)
            const peerData = peerList[peer]
            if (typeof peerData === "string") {
                // Old format: { "pubkey": "http://..." }
                peerObject.connection.string = peerData
            } else if (
                typeof peerData === "object" &&
                peerData !== null &&
                "url" in peerData
            ) {
                // New format: { "pubkey": { "url": "http://...", "capabilities": {...} } }
                // REVIEW: Validate that url is a non-empty string before assignment
                const url = peerData.url
                if (typeof url !== "string" || url.trim().length === 0) {
                    log.warning(
                        `[PEER] Invalid or empty URL for peer ${peer}: ${JSON.stringify(peerData)}`,
                    )
                    continue
                }
                peerObject.connection.string = url
            } else {
                log.warning(
                    `[PEER] Invalid peer data format for ${peer}: ${JSON.stringify(peerData)}`,
                )
                continue
            }
            if (peerObject.identity === getSharedState.publicKeyHex) {
                this.addPeer(peerObject)
                continue
            }
            if (!parseNodeUrl(peerObject.connection.string)) {
                log.warning(
                    `[PEER] Invalid seed URL for ${peer}: ${peerObject.connection.string}`,
                )
                continue
            }
            peerObject.identity = peerIdentityKey(peerObject.identity)
            this.seedPeers.push(peerObject)
        }
    }

    getSeedPeers(): Peer[] {
        return [...this.seedPeers]
    }

    // Fetching peer info from /info endpoint
    async fetchPeerInfo(peer: Peer) {
        const info = await peer.fetch("info")
    }

    createNewPeer(identity: string): Peer {
        const peer = new Peer()
        peer.identity = identity
        peer.connection.string = ""

        if (identity === getSharedState.publicKeyHex) {
            peer.status.online = true
        }

        return peer
    }

    getPeers(): Peer[] {
        return this.getActors(true, false)
    }

    getPeer(identity: string): Peer {
        return this.peerList[peerIdentityKey(identity)]
    }

    getAll(): Peer[] {
        return this.getActors(true, true)
    }

    /**
     * Peers among `eligibleIdentities` whose gossiped sync state already
     * references a block at or past `blockNumber` that is not our
     * candidate: their tip is beyond the height, or exactly at it with a
     * different hash. Peers at the height with the candidate's own hash
     * are applying the same block and do not count as conflicting.
     */
    getConflictingBlockPeers(
        blockNumber: number,
        candidateHash: string,
        eligibleIdentities: Set<string>,
    ): Peer[] {
        return this.getAll().filter(peer => {
            if (!peer.identity) {
                return false
            }
            if (!eligibleIdentities.has(peer.identity.toLowerCase())) {
                return false
            }
            if (peer.sync.block > blockNumber) {
                return true
            }
            return (
                peer.sync.block === blockNumber &&
                peer.sync.block_hash !== candidateHash
            )
        })
    }

    getOfflinePeers(): Record<string, Peer> {
        return this.offlinePeers
    }

    /** The offline peer of a key, by any spelling of it, as `getPeer`. */
    getOfflinePeer(identity: string): Peer | undefined {
        return this.offlinePeers[peerIdentityKey(identity)]
    }

    private getActors(peers: boolean, connections: boolean): Peer[] {
        const actorList: Peer[] = []
        const connectedList: Peer[] = []
        const authenticatedList: Peer[] = []

        for (const peer in this.peerList) {
            const peerInstance = this.peerList[peer]
            // Filtering
            if (peerInstance.identity != undefined) {
                authenticatedList.push(peerInstance)
            } else {
                connectedList.push(peerInstance)
            }
        }

        // Merging and returning
        if (peers) {
            actorList.push(...authenticatedList)
        }

        if (connections) {
            actorList.push(...connectedList)
        }

        return actorList
    }

    // Creating a JSON object with the peerlist and logging it
    logPeerList() {
        const jsonPeerList = {}
        for (const peer in this.peerList) {
            jsonPeerList[peer] = {
                connectionString: this.peerList[peer].connection.string,
                identity: this.peerList[peer].identity,
                isAuthenticated: this.peerList[peer].verification.status,
            }
        }
        // Flushing the log file and logging the peerlist
        log.custom("peer_list", JSON.stringify(jsonPeerList), false, true)
    }

    /** How long a peer stays online after its last contact. */
    static livenessWindowMs(): number {
        return Math.max(
            PEER_LIVENESS_WINDOW_MS,
            3 * getSharedState.getConsensusTime() * 1000,
        )
    }

    /** True when the peer is ourselves or was heard from inside the liveness window. */
    isPeerFresh(peer: Peer, now = Date.now()): boolean {
        if (peer.identity === getSharedState.publicKeyHex) {
            return true
        }
        return now - (peer.status.timestamp ?? 0) <= PeerManager.livenessWindowMs()
    }

    /** Peers heard from inside the liveness window. */
    async getOnlinePeers(): Promise<Peer[]> {
        const now = Date.now()
        return this.getPeers().filter(peer => this.isPeerFresh(peer, now))
    }

    /** Peers still listed online that have gone silent past the liveness window. */
    getQuietPeers(): Peer[] {
        const now = Date.now()
        return this.getPeers().filter(
            peer =>
                peer.identity !== getSharedState.publicKeyHex &&
                !this.isPeerFresh(peer, now),
        )
    }

    /**
     * A signed update can refresh sync data. Only a reply signed over our
     * nonce at the dialed URL can move a key or replace another binding.
     */
    addPeer(
        peer: Peer,
        urlSignedByOwner = false,
        urlServedByOwner = false,
    ): [boolean, string] {
        // One entry per key: every spelling of it updates the same one
        peer.identity = peerIdentityKey(peer.identity)
        if (this.isRefusedAnchor(peer.identity)) {
            return [false, "Anchor refused this node; kept out until restart"]
        }
        if (peer.identity === "placeholder") {
            log.warning(
                "[PEERMANAGER] No identity detected: refusing to add peer",
                true,
            )
            log.info(
                "[PEERMANAGER] Peer: " + JSON.stringify(peer, null, 2),
                false,
            )
            return [false, "No identity detected!"]
        }

        const parsedUrl = parseNodeUrl(peer.connection.string)
        if (!parsedUrl) {
            log.warning(
                "[PEERMANAGER] Invalid connection string URL, rejecting peer: " +
                    peer.connection.string,
            )
            return [
                false,
                "Invalid connection string: " + peer.connection.string,
            ]
        }
        peer.connection.string = parsedUrl.origin

        if (
            peer.identity !== getSharedState.publicKeyHex &&
            PeerManager.urlPointsAtUs(parsedUrl)
        ) {
            log.warning(
                "[PEERMANAGER] Invalid connection string: " +
                    peer.connection.string,
            )
            log.error("[PEERMANAGER] Peer not added: " + peer.identity)
            return [
                false,
                "Invalid connection string: " + peer.connection.string,
            ]
        }
        if (
            peer.identity !== getSharedState.publicKeyHex &&
            PeerManager.urlNamesNonPublicAddress(parsedUrl)
        ) {
            log.warning(`[PEERMANAGER] ${NON_PUBLIC_PEER_URL}: ${peer.connection.string}`)
            return [false, NON_PUBLIC_PEER_URL]
        }

        const sameUrlOtherKey = this.findPeersByUrl(
            parsedUrl.origin,
            peer.identity,
        )
        const policyError = this.checkAddressPolicy(
            peer.identity, parsedUrl, urlServedByOwner, true, sameUrlOtherKey,
            new Set(sameUrlOtherKey.map(p => peerIdentityKey(p.identity))),
        )
        if (policyError) {
            log.warning(`[PEERMANAGER] ${policyError}: ${peer.identity} @ ${peer.connection.string}`)
            return [false, policyError]
        }
        if (sameUrlOtherKey.length > 0) {
            for (const stale of sameUrlOtherKey) {
                log.warning(
                    `[PEERMANAGER] ${peer.connection.string} now verified for ${peer.identity}: evicting stale binding ${stale.identity}`,
                )
                this.removeOnlinePeer(stale.identity)
                this.removeOfflinePeer(stale.identity)
            }
        }

        // A reported timestamp ahead of our clock would keep a peer fresh
        // without it ever being probed.
        if (typeof peer.status?.timestamp === "number") {
            peer.status.timestamp = Math.min(peer.status.timestamp, Date.now())
        }

        // REVIEW check for duplicates
        const identity = peer.identity
        let action = "added"
        const previousOrigin = this.knownOriginFor(identity)
        const existingPeer = this.peerList[identity]

        if (existingPeer) {
            action = "updated"

            const { block, status, block_hash: blockHash } = existingPeer.sync
            const { timestamp, ready, online } = existingPeer.status

            // INFO: When overwriting an existing peer, info update properties
            // if the new peer has data && data is more recent. At equal
            // height a differing non-empty hash also wins: sync reports have
            // been validated against our chain by the time they get here.
            // An owner-signed update carries sync data its receiver already
            // checked against our chain, so it may also lower the height: a
            // peer that restarted or rolled back must not stay pinned to a
            // value it can no longer back.
            const ownerReportsKnownSync =
                urlSignedByOwner && Number.isInteger(peer.sync.block)
            if (
                ownerReportsKnownSync ||
                peer.sync.block > block ||
                (peer.sync.block == block &&
                    (peer.sync.status !== status ||
                        (Boolean(peer.sync.block_hash) &&
                            peer.sync.block_hash !== blockHash)))
            ) {
                existingPeer.sync.block = peer.sync.block
                existingPeer.sync.block_hash = peer.sync.block_hash
                existingPeer.sync.status = peer.sync.status
            }

            if (peer.status.timestamp > timestamp) {
                existingPeer.status.timestamp = peer.status.timestamp
                existingPeer.status.ready = peer.status.ready
                existingPeer.status.online = peer.status.online
            }

            if (
                urlServedByOwner &&
                peer.connection.string !== existingPeer.connection.string
            ) {
                existingPeer.connection.string = peer.connection.string
            }
        } else {
            if (!this.hasRoomFor(identity)) {
                log.debug(`[PEERMANAGER] ${PEER_TABLE_FULL}: not adding ${identity}`)
                return [false, PEER_TABLE_FULL]
            }
            log.info("[PEERMANAGER] Adding new peer: " + peer.identity, true)
            this.peerList[identity] = peer
        }
        this.recordAddressChange(identity, parsedUrl.origin, true, previousOrigin)

        return [true, ""]
    }

    /**
     * Updates the sync data for our peer in the peerlist
     */
    updateOurPeerSyncData() {
        const identity = getSharedState.publicKeyHex
        const peer = this.peerList[identity]

        if (!peer) {
            return
        }

        peer.sync.status = getSharedState.syncStatus
        peer.sync.block = getSharedState.lastBlockNumber
        peer.sync.block_hash = getSharedState.lastBlockHash
    }

    updatePeerLastSeen(pubkey: string) {
        if (pubkey && !pubkey.startsWith("0x")) {
            pubkey = "0x" + pubkey
        }
        pubkey = peerIdentityKey(pubkey)

        const peer = this.peerList[pubkey]

        if (!peer) {
            // An offline peer talking to us again is a hint, not proof: it
            // only rejoins the table through a verified hello reply.
            const offline = this.offlinePeers[pubkey]
            if (offline && !PeerManager.verifying.has(pubkey)) {
                log.info(
                    `[PEERMANAGER] Offline peer ${pubkey} contacted us: verifying with a hello`,
                )
                void PeerManager.sayHelloToPeer(
                    new Peer(offline.connection.string, pubkey),
                ).catch(error =>
                    log.debug(
                        `[PEERMANAGER] Verification hello to ${pubkey} failed: ${
                            error instanceof Error ? error.message : String(error)
                        }`,
                    ),
                )
            }
            return
        }

        peer.status.online = true
        peer.status.timestamp = Date.now()
    }

    addOfflinePeer(peerInstance: Peer) {
        const url = parseNodeUrl(peerInstance.connection.string)
        if (!url) {
            log.warning(
                "[PEERMANAGER] Invalid connection string URL, not tracking offline peer: " +
                    peerInstance.connection.string,
            )
            return
        }
        peerInstance.identity = peerIdentityKey(peerInstance.identity)
        const prior = this.knownOriginFor(peerInstance.identity)
        if (prior && prior !== url.origin) return
        if (!this.canAddPeer(peerInstance)[0]) return
        this.offlinePeers[peerInstance.identity] = peerInstance
        if (!this.offlineSince.has(peerInstance.identity)) {
            this.offlineSince.set(peerInstance.identity, Date.now())
        }
        for (const identity of offlineOverflow(this.offlineSince, OFFLINE_PEERS_MAX, id => this.isKnownValidator(id))) {
            this.removeOfflinePeer(identity)
        }
    }

    /**
     * Records which keys are staked validators: they are never refused or
     * evicted. Online keys of others past their room, which a table filled
     * before the set was known can hold, are dropped newest first. An empty
     * set is ignored: it says the chain is not loaded yet, not that no key is
     * a validator, and taking it would turn every key into an outsider.
     */
    setValidatorKeys(keys: Iterable<string>): void {
        const next = new Set([...keys].map(audienceKey))
        if (next.size === 0) return
        this.validatorKeys = next
        const others = Object.keys(this.peerList).filter(
            key => key !== getSharedState.publicKeyHex && !this.isKnownValidator(key),
        )
        for (const key of others.slice(ONLINE_NON_VALIDATOR_MAX)) this.removeOnlinePeer(key)
        // Reapply the host limit when keys lose their validator exemption.
        const hosts = new Map<string, Set<string>>()
        for (const table of [this.peerList, this.offlinePeers]) {
            for (const [key, peer] of Object.entries(table)) {
                if (key === getSharedState.publicKeyHex || this.isKnownValidator(key)) continue
                const name = this.destinationOf(peer).host
                if (!name) continue
                const host = peerHostKey(name)
                const keys = hosts.get(host) ?? new Set<string>()
                if (!keys.has(key) && keys.size >= PEERS_PER_HOST_MAX) {
                    if (table === this.peerList) this.removeOnlinePeer(key)
                    else this.removeOfflinePeer(key)
                    continue
                }
                keys.add(key)
                hosts.set(host, keys)
            }
        }
    }

    /**
     * Rereads the staked validators; a failed or empty read keeps the last
     * set, so an unreadable table, or a chain not loaded yet, never turns
     * every key into an outsider. `height` defaults to the node's tip.
     */
    async refreshValidatorKeys(height?: number): Promise<void> {
        try {
            const { default: GCR } = await import("src/libs/blockchain/gcr/gcr")
            const validators = await GCR.getGCRValidatorsAtBlockOrThrow(
                height ?? getSharedState.lastBlockNumber ?? 0,
            )
            this.setValidatorKeys(validators.map(v => v.address).filter(Boolean))
        } catch (e) {
            log.warning(
                `[PEERMANAGER] cannot read the validator set for the peer table bounds: ${
                    e instanceof Error ? e.message : String(e)
                }`,
            )
        }
    }

    isKnownValidator(identity: string): boolean {
        return this.validatorKeys?.has(audienceKey(identity)) ?? false
    }

    /**
     * Whether a key not yet online may join. Until the validator set has been
     * read any key may, up to ONLINE_UNKNOWN_SET_MAX, so a booting node still
     * finds its validators but free keys cannot grow the table without bound.
     */
    hasRoomFor(identity: string): boolean {
        if (identity === getSharedState.publicKeyHex) return true
        if (this.validatorKeys === null) {
            let online = 0
            for (const key of Object.keys(this.peerList)) if (key !== getSharedState.publicKeyHex) online++
            return online < ONLINE_UNKNOWN_SET_MAX
        }
        if (this.isKnownValidator(identity)) return true
        let others = 0
        for (const key of Object.keys(this.peerList)) {
            if (!this.isKnownValidator(key) && key !== getSharedState.publicKeyHex) others++
        }
        return others < ONLINE_NON_VALIDATOR_MAX
    }

    /** Drops the offline entries of other keys that stayed offline too long. */
    expireOfflinePeers(now = Date.now()): number {
        const expired = offlineExpired(this.offlineSince, now, OFFLINE_PEER_TTL_MS, id => this.isKnownValidator(id))
        for (const identity of expired) this.removeOfflinePeer(identity)
        return expired.length
    }

    /** Drops an anchor from the local peer list that refused this node, and keeps it out until restart. */
    refuseAnchor(identity: string) {
        this.refusedAnchors.add(identity.toLowerCase())
        this.removeOnlinePeer(identity)
        this.removeOfflinePeer(identity)
    }

    isRefusedAnchor(identity: string | undefined): boolean {
        return !!identity && this.refusedAnchors.has(identity.toLowerCase())
    }

    removeOnlinePeer(identity: string) {
        delete this.peerList[peerIdentityKey(identity)]
    }

    removeOfflinePeer(identity: string) {
        const key = peerIdentityKey(identity)
        delete this.offlinePeers[key]
        this.offlineSince.delete(key)
    }

    /**
     * Learns the addresses of peers we do not know yet and verifies each with
     * a hello. A list is only a pointer: for a peer we already track, its
     * sync and status are never taken from the list, because any sender could
     * write them. They come from that peer's own verified hello or from
     * corroborated gossip. A peer in the offline list and a staked validator
     * get their hello at the address this node holds for them, as
     * `listedPeersToGreet` places it. The list in the reply to such a hello
     * is not followed, as for a peer reached through a reply's list: a peer
     * list starts one hello for each key it names, one level deep.
     * Non-validator entries check peer table room and take a hello-back slot
     * that is released when the hello finishes.
     */
    async setPeers(peerlist: Peer[]): Promise<void> {
        const listed = await PeerManager.listedPeersToGreet(
            peerlist.map(peer => ({
                url: peer.connection.string,
                publicKey: peer.identity,
            })),
        )
        const started = new Set<string>()
        for (const { url, publicKey } of listed) {
            const peer = new Peer(url, peerIdentityKey(publicKey))
            if (this.peerList[peer.identity] || started.has(peer.identity)) {
                continue
            }
            if (
                peer.identity === getSharedState.publicKeyHex ||
                PeerManager.verifying.has(peer.identity)
            ) {
                continue
            }
            const [acceptable] = this.canAddPeer(peer)
            if (!acceptable) {
                continue
            }
            if (!this.hasRoomFor(peer.identity)) {
                continue
            }
            const parsedUrl = parseNodeUrl(peer.connection.string)
            if (!parsedUrl) {
                continue
            }
            const release = takeHelloBackSlot(
                parsedUrl,
                this.isKnownValidator(peer.identity),
            )
            if (!release) {
                continue
            }
            started.add(peer.identity)
            // An async function: a throw arrives as this rejection
            void PeerManager.sayHelloToPeer(peer, false, false)
                .catch(error =>
                    log.debug(
                        `[PEERMANAGER] Verification hello to ${peer.identity} failed: ${
                            error instanceof Error ? error.message : String(error)
                        }`,
                    ),
                )
                .finally(release)
        }
    }

    /**
     * Static checks a candidate must pass before we spend a handshake on it:
     * valid URL, not pointing at us, not colliding with a verified binding.
     * `urlMayBeHeldOffline` leaves a binding in the offline list to the
     * handshake: a reply proven at the address is what moves a URL from one
     * identity to another. A binding to a peer that is online stands either
     * way: that peer answers there, and a hello for another key is not for it.
     */
    canAddPeer(peer: Peer, urlMayBeHeldOffline = false): [boolean, string] {
        if (this.isRefusedAnchor(peer.identity)) {
            return [false, "Anchor refused this node; kept out until restart"]
        }
        const parsedUrl = parseNodeUrl(peer.connection.string)
        if (!parsedUrl) {
            return [false, "Invalid connection string: " + peer.connection.string]
        }
        if (
            peer.identity !== getSharedState.publicKeyHex &&
            PeerManager.urlPointsAtUs(parsedUrl)
        ) {
            return [false, "Connection string points at us"]
        }
        if (
            peer.identity !== getSharedState.publicKeyHex &&
            PeerManager.urlNamesNonPublicAddress(parsedUrl)
        ) {
            return [false, NON_PUBLIC_PEER_URL]
        }
        const bindings = urlMayBeHeldOffline
            ? [this.peerList]
            : [this.peerList, this.offlinePeers]
        const identity = peerIdentityKey(peer.identity)
        const sameUrlAll = this.findPeersByUrl(parsedUrl.origin, identity)
        const sameUrlBlocking = urlMayBeHeldOffline ? this.findPeersByUrl(parsedUrl.origin, identity, bindings) : sameUrlAll
        const policyError = this.checkAddressPolicy(
            identity, parsedUrl, false, false, sameUrlBlocking,
            new Set(sameUrlAll.map(p => peerIdentityKey(p.identity))),
        )
        return policyError ? [false, policyError] : [true, ""]
    }

    /** Clears per-key address-change history; for test isolation. */
    resetAddressChanges(): void { this.addressHistory.clear() }

    /** Records an initiated verification dial or committed address update for `identity`. */
    recordAddressChange(identity: string, targetOrigin: string, committed: boolean, priorOrigin?: string | null, now = Date.now()): void {
        const key = peerIdentityKey(identity)
        if (key === getSharedState.publicKeyHex) return
        const prior = priorOrigin === undefined ? this.knownOriginFor(key) : priorOrigin
        if (!prior || prior === targetOrigin) return
        const history: AddressChangeHistory = this.addressHistory.get(key) ?? { lastOrigin: prior, changes: [] }
        history.changes = history.changes.filter(r => now - r.at < ADDRESS_CHANGE_WINDOW_MS)
        if (committed) {
            const pending = history.changes.find(r => !r.committed && r.origin === targetOrigin)
            if (pending) pending.committed = true
            else history.changes.push({ at: now, origin: targetOrigin, committed: true })
            history.lastOrigin = targetOrigin
        } else history.changes.push({ at: now, origin: targetOrigin, committed: false })
        this.addressHistory.set(key, history)
    }

    private knownOriginFor(key: string): string | null {
        const stored = this.peerList[key] ?? this.offlinePeers[key]
        return (stored ? this.destinationOf(stored).origin : null) ?? this.addressHistory.get(key)?.lastOrigin ?? null
    }

    private countHostPeers(targetHost: string, excludeIdentity: string, ignore?: ReadonlySet<string>): number {
        const excluded = peerIdentityKey(excludeIdentity)
        const target = peerHostKey(targetHost)
        const counted = new Set<string>()
        for (const list of [this.peerList, this.offlinePeers]) {
            for (const p of Object.values(list)) {
                const k = peerIdentityKey(p.identity)
                if (k === excluded || k === getSharedState.publicKeyHex || this.isKnownValidator(k) || ignore?.has(k)) continue
                const host = this.destinationOf(p).host
                if (host !== null && peerHostKey(host) === target) counted.add(k)
            }
        }
        return counted.size
    }

    /** Enforces per-key address-change rate limits, per-host peer bounds, and verification. */
    private checkAddressPolicy(
        identity: string, parsedUrl: URL, urlServedByOwner: boolean, isCommit: boolean,
        sameUrlBlocking: Peer[], ignoreForHost: ReadonlySet<string>,
    ): string | null {
        if (identity === getSharedState.publicKeyHex) {
            return sameUrlBlocking.length && !urlServedByOwner ? URL_BOUND_TO_OTHER + parsedUrl.origin : null
        }
        const stored = this.peerList[identity] ?? this.offlinePeers[identity]
        const storedParsed = stored ? parseNodeUrl(stored.connection.string) : null
        const storedOrigin = storedParsed?.origin ?? null
        const priorOrigin = storedOrigin ?? this.addressHistory.get(identity)?.lastOrigin ?? null
        if (priorOrigin && priorOrigin !== parsedUrl.origin) {
            const history = this.addressHistory.get(identity)
            const now = Date.now()
            if (!history && this.addressHistory.size >= MAX_ADDRESS_HISTORY_ENTRIES) {
                for (const [key, entry] of this.addressHistory) {
                    if (entry.changes.every(r => now - r.at >= ADDRESS_CHANGE_WINDOW_MS)) {
                        this.addressHistory.delete(key)
                    }
                }
                if (this.addressHistory.size >= MAX_ADDRESS_HISTORY_ENTRIES) return ADDRESS_CHANGE_RATE_LIMITED
            }
            if (history) {
                history.changes = history.changes.filter(r => now - r.at < ADDRESS_CHANGE_WINDOW_MS)
                const matchedPending = isCommit && history.changes.some(r => !r.committed && r.origin === parsedUrl.origin)
                if (!matchedPending && history.changes.length >= ADDRESS_CHANGE_MAX_PER_WINDOW) return ADDRESS_CHANGE_RATE_LIMITED
            }
        }
        const targetHost = peerDestinationHost(parsedUrl)
        const sameHostAsStored = storedParsed !== null && peerHostKey(peerDestinationHost(storedParsed)) === peerHostKey(targetHost)
        if (!sameHostAsStored && !this.isKnownValidator(identity) && this.countHostPeers(targetHost, identity, ignoreForHost) >= PEERS_PER_HOST_MAX) {
            return PEER_HOST_FULL
        }
        if (sameUrlBlocking.length > 0 && !urlServedByOwner) return URL_BOUND_TO_OTHER + parsedUrl.origin
        if (isCommit && priorOrigin && priorOrigin !== parsedUrl.origin && !urlServedByOwner) return ADDRESS_CHANGE_UNVERIFIED
        return null
    }

    private findPeersByUrl(
        origin: string,
        exceptIdentity: string,
        lists = [this.peerList, this.offlinePeers],
    ): Peer[] {
        const matches: Peer[] = []
        for (const list of lists) {
            for (const candidate of Object.values(list)) {
                if (candidate.identity === exceptIdentity) continue
                if (this.destinationOf(candidate).origin === origin) matches.push(candidate)
            }
        }
        return matches
    }

    /** Parse each stored connection once for binding and host checks. */
    private destinationOf(peer: Peer) {
        const connection = peer.connection.string
        const cached = this.origins.get(peer)
        if (cached && cached.connection === connection) return cached
        const url = parseNodeUrl(connection)
        const destination = {
            connection,
            origin: url?.origin ?? null,
            host: url ? peerDestinationHost(url) : null,
        }
        this.origins.set(peer, destination)
        return destination
    }

    /**
     * Under prod, a peer URL naming a private, loopback, link-local or other
     * non-public IP: any caller could make the node send requests into its
     * own network by announcing one. Names are resolved at the hello.
     */
    static urlNamesNonPublicAddress(url: URL): boolean {
        if (!getSharedState.prod) return false
        const host = url.hostname.replace(/^\[(.*)\]$/, "$1")
        return net.isIP(host) !== 0 && !isPublicAddress(host)
    }

    /** Under prod, whether every address the URL's host resolves to is public. */
    static async urlReachesPublicAddress(connection: string): Promise<boolean> {
        if (!getSharedState.prod) return true
        const url = parseNodeUrl(connection)
        if (!url) return false
        try {
            const address = await resolvePublicAddress(url.hostname, peerLookupAll)
            rememberPeerHostAddress(peerDestinationHost(url), canonicalPeerHost(address))
            return true
        } catch {
            return false
        }
    }

    // REVIEW This method should be tested and finalized with the new peer structure
    static urlPointsAtUs(url: URL): boolean {
        if (getSharedState.prod && isLoopbackHost(url.hostname)) {
            return true
        }

        try {
            const ours = new URL(getSharedState.exposedUrl)
            return url.hostname === ours.hostname && url.port === ours.port
        } catch (_e) {
            return false
        }
    }

    /** Only an exact bind or a loopback address covered by a wildcard is ours. */
    static async urlIsOurAddress(url: URL): Promise<boolean> {
        const effectivePort = url.port || (url.protocol === "https:" ? "443" : url.protocol === "http:" ? "80" : "")
        if (effectivePort !== String(getSharedState.serverPort)) return false
        const host = url.hostname.replace(/^\[(.*)\]$/, "$1").toLowerCase()
        const rawBind = Config.getInstance().server.rpcBind.replace(/^\[(.*)\]$/, "$1").toLowerCase()
        const bind = canonicalIpv6(rawBind)
        if (host === bind && bind !== "0.0.0.0" && bind !== "::") return true
        const ipv4Loopback = /^127(?:\.\d{1,3}){3}$/.test(host) && isLoopbackHost(host)
        const mappedHex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(host)
        const mappedIpv4 = mappedHex
            ? [Number.parseInt(mappedHex[1], 16), Number.parseInt(mappedHex[2], 16)]
                .flatMap(part => [part >> 8, part & 255]).join(".")
            : host.startsWith("::ffff:") ? host.slice("::ffff:".length) : ""
        const mappedLoopback = isLoopbackHost(mappedIpv4) && /^127(?:\.\d{1,3}){3}$/.test(mappedIpv4)
        if (bind === "0.0.0.0") {
            return ipv4Loopback || (mappedLoopback && await PeerManager.ipv4WildcardAcceptsMappedIpv4())
        }
        if (bind === "::") {
            return host === "::1" || ((ipv4Loopback || mappedLoopback) && await PeerManager.ipv6WildcardAcceptsIpv4())
        }
        return false
    }

    /** Identities with a hello in flight; breaks hello/hello-back cycles. */
    static verifying = new Set<string>()

    /**
     * Says hello to `peer` and, when `followReplyList` is set, to the peers
     * its reply names that are not online, each where `listedPeersToGreet`
     * places it. Those are greeted with `followReplyList` off, so one call
     * starts one level of further hellos: the list of a peer reached through
     * a reply's list is not followed.
     */
    static async sayHelloToPeer(
        peer: Peer,
        waitForDiscovery = false,
        followReplyList = true,
    ): Promise<HelloVerdict> {
        peer.identity = peerIdentityKey(peer.identity)
        if (
            PeerManager.verifying.has(peer.identity) ||
            PeerManager.getInstance().isRefusedAnchor(peer.identity)
        ) {
            return "skipped"
        }

        PeerManager.verifying.add(peer.identity)
        try {
            return await PeerManager.sayHelloToPeerUnguarded(
                peer,
                waitForDiscovery,
                followReplyList,
            )
        } finally {
            PeerManager.verifying.delete(peer.identity)
        }
    }

    /** Our signed hello request with a fresh nonce. */
    static async buildHelloRequest(): Promise<{
        request: HelloPeerRequest
        nonce: string
    }> {
        const nonce = crypto.randomBytes(32).toString("hex")
        const connectionString = getSharedState.exposedUrl
        const signedConnectionString = await TxValidatorPool.getInstance().sign(
            getSharedState.signingAlgorithm,
            new TextEncoder().encode(connectionString),
        )
        const request: HelloPeerRequest = {
            url: connectionString,
            publicKey: getSharedState.publicKeyHex,
            signature: {
                type: getSharedState.signingAlgorithm,
                data: uint8ArrayToHex(signedConnectionString.signature),
            },
            syncData: {
                block: getSharedState.lastBlockNumber,
                block_hash: getSharedState.lastBlockHash,
                status: getSharedState.syncStatus,
            },
            nonce,
            ...(getSharedState.genesisBlockHash
                ? { genesisHash: getSharedState.genesisBlockHash }
                : {}),
            ...(signingStopState(getSharedState.identityFile).stopped
                ? { standby: true }
                : {}),
        }
        return { request, nonce }
    }

    private static async sayHelloToPeerUnguarded(
        peer: Peer,
        waitForDiscovery = false,
        followReplyList = true,
    ): Promise<HelloVerdict> {
        if (!(await PeerManager.urlReachesPublicAddress(peer.connection.string))) {
            log.info(`[PEERMANAGER] Not saying hello to ${peer.identity}: ${NON_PUBLIC_PEER_URL}`)
            return "unreachable"
        }
        const { request: helloRequest, nonce } =
            await PeerManager.buildHelloRequest()

        const response = await peer.longCall(
            {
                method: "hello_peer",
                params: [helloRequest],
            },
            true,
            {
                sleepTime: 250,
                retries: 1,
                maxResponseBytes: 1024 * 1024,
                // 409 must reach the callback: it is the peer saying we are on another network
                allowedCodes: [409, 500, 504],
            },
        )

        const { peers: newPeersUnfiltered, verdict } =
            await PeerManager.helloPeerCallback(response, peer, nonce)

        if (!followReplyList || newPeersUnfiltered.length === 0) {
            return verdict
        }

        // INFO: Say hello to the peers the reply names, without following their lists
        const newPeers = await PeerManager.listedPeersToGreet(newPeersUnfiltered)

        // Each greeting holds an outbound socket the reply's sender chose, so
        // it takes a hello-back slot like any other hello to a stranger; one
        // without a free slot waits for the next list that names it.
        const peerManager = PeerManager.getInstance()
        const promise = newPeers.map(async listed => {
            const url = parseNodeUrl(listed.url)
            const release = url && takeHelloBackSlot(url, peerManager.isKnownValidator(peerIdentityKey(listed.publicKey)))
            if (!release) return "skipped" as HelloVerdict
            try {
                return await PeerManager.sayHelloToPeer(new Peer(listed.url, listed.publicKey), false, false)
            } catch (error) {
                // Not awaited without waitForDiscovery: a throw here must not
                // reach the process as an unhandled rejection.
                log.debug(`[PeerManager] Greeting ${listed.url} failed: ${error instanceof Error ? error.message : String(error)}`)
                return "skipped" as HelloVerdict
            } finally {
                release()
            }
        })

        if (waitForDiscovery) {
            await Promise.all(promise)
        }
        return verdict
    }

    /**
     * Where the peers a list names get their hello: one entry for each key
     * that is not online. A key this node knows by other means is reached at
     * the address this node holds for it, never at the listed one: a peer in
     * the offline list at its stored address, a staked validator at the
     * `connection_url` committed with its stake, and a staked validator
     * without one not at all. A held address that points at this node is
     * left out, as `setPeers` leaves it out. A key this node does not know
     * is reached at the listed address when that address passes
     * `canAddPeer`, and is left out otherwise. One list places at most
     * LISTED_KEYS_PER_HOST such keys at one host; held addresses do
     * not count towards that. The address of a peer that is online is left
     * out: that peer answers there, and a hello for another key is not for
     * it. An address held for a peer in the offline list passes here, and
     * `setPeers` goes on to refuse it: from a reply's list, a node that
     * changed its key is found at its old address once the old key no
     * longer answers there, and its proven reply there is what replaces
     * the old entry. Keys compare as a request names its recipient, so a key
     * written another way is the same key. No entry is followed while the
     * validator table cannot be read: which keys are staked is then an
     * unknown, not a network without validators.
     */
    private static async listedPeersToGreet(
        listed: { url: string; publicKey: string }[],
    ): Promise<{ url: string; publicKey: string }[]> {
        const peerManager = PeerManager.getInstance()
        const online = new Set(
            Object.keys(peerManager.peerList).map(audienceKey),
        )
        const notOnline = listed.filter(
            ({ publicKey }) => !online.has(audienceKey(publicKey)),
        )
        if (notOnline.length === 0) {
            return []
        }

        const held = new Map<string, { url: string; publicKey: string }>()
        try {
            const { default: GCR } = await import("src/libs/blockchain/gcr/gcr")
            const validators = await GCR.getGCRValidatorsAtBlockOrThrow(
                getSharedState.lastBlockNumber ?? 0,
            )
            peerManager.setValidatorKeys(validators.map(v => v.address).filter(Boolean))
            for (const { address, connection_url: url } of validators) {
                if (address) {
                    held.set(audienceKey(address), {
                        url: url ?? "",
                        publicKey: address,
                    })
                }
            }
        } catch (e) {
            log.warning(
                `[PEERMANAGER] cannot read the validator set (${
                    e instanceof Error ? e.message : String(e)
                }): not following a peer list`,
            )
            return []
        }
        for (const peer of Object.values(peerManager.offlinePeers)) {
            held.set(audienceKey(peer.identity), {
                url: peer.connection.string,
                publicKey: peer.identity,
            })
        }

        const greeted: { url: string; publicKey: string }[] = []
        const withoutAddress = new Set<string>()
        const listedAt = new Map<string, number>()
        for (const entry of notOnline) {
            const known = held.get(audienceKey(entry.publicKey))
            if (!known) {
                const [acceptable] = peerManager.canAddPeer(
                    new Peer(entry.url, entry.publicKey),
                    true,
                )
                // Counted by host: other ports of one host are the same
                // machine to dial
                const parsed = parseNodeUrl(entry.url)
                const host = parsed && peerDestinationHost(parsed)
                if (!acceptable || !host) {
                    continue
                }
                const listedThere = listedAt.get(host) ?? 0
                if (listedThere < LISTED_KEYS_PER_HOST &&
                    listedThere + peerManager.countHostPeers(host, entry.publicKey) < PEERS_PER_HOST_MAX) {
                    listedAt.set(host, listedThere + 1)
                    greeted.push(entry)
                }
                continue
            }
            const heldUrl = parseNodeUrl(known.url)
            if (!heldUrl) {
                withoutAddress.add(known.publicKey)
            } else if (!PeerManager.urlPointsAtUs(heldUrl)) {
                greeted.push(known)
            }
        }
        if (withoutAddress.size > 0) {
            const keys = [...withoutAddress].join(", ")
            log.warning(
                `[PEERMANAGER] a peer list names ${withoutAddress.size} staked validator(s) the validator table holds no connection_url for (${keys}): not reached through the list. Add them to the peer list file to reach them`,
            )
        }
        return greeted
    }

    // Callback for the hello peer
    static async helloPeerCallback(
        response: RPCResponse,
        peer: Peer,
        nonce: string,
    ): Promise<{
        peers: { url: string; publicKey: string }[]
        verdict: HelloVerdict
    }> {
        const peerman = PeerManager.getInstance()
        const dialedOrigin = parseNodeUrl(peer.connection.string)?.origin
        const probingDifferentAddress = () => {
            const tracked = peerman.getPeer(peer.identity) ?? peerman.getOfflinePeer(peer.identity)
            return tracked && parseNodeUrl(tracked.connection.string)?.origin !== dialedOrigin
        }
        const dropIfStoredAddress = () => {
            if (probingDifferentAddress()) return
            peerman.removeOnlinePeer(peer.identity)
            peerman.removeOfflinePeer(peer.identity)
        }
        if (response.result === 200) {
            if (response.extra?.callerKnownAt !== undefined) {
                noteCallerKnownAt(response.extra.callerKnownAt)
            }
            if (
                typeof response.extra?.msg === "string" &&
                response.extra.msg.startsWith("Peer is us")
            ) {
                // A signed reply outside the proven listener refuses the anchor,
                // but it cannot establish that another process is signing.
                const self = await isSelfProof(
                    response.extra,
                    nonce,
                    getSharedState.exposedUrl,
                    input => TxValidatorPool.getInstance().verify(
                        input as Parameters<TxValidatorPool["verify"]>[0],
                    ),
                ).catch(() => false)
                const dialedUrl = parseNodeUrl(peer.connection.string)
                const ownAddress = self && dialedUrl && await PeerManager.urlIsOurAddress(dialedUrl)
                if (self && !ownAddress && peerman.getSeedPeers().some(seed => seed.connection.string === peer.connection.string)) {
                    log.error(`[PEERMANAGER] ${peer.connection.string} answered with this node's signed identity (this node reached through another address, a copy of this node, or a relay); remove that peer-list entry`)
                } else {
                    log.warning(`[PEERMANAGER] ${peer.connection.string} ${self ? "answered as ourselves" : `answered "Peer is us" without a valid proof for our URL ${getSharedState.exposedUrl}`}: rejecting reply for ${peer.identity}`)
                }
                dropIfStoredAddress()
                return { peers: [], verdict: ownAddress ? "self" : "invalid" }
            }

            const verdict = await PeerManager.verifyHelloResponse(
                response,
                peer,
                nonce,
            )
            if (verdict === "invalid") {
                log.warning(
                    `[PEERMANAGER] ${peer.connection.string} did not prove ${peer.identity}: rejecting reply`,
                )
                dropIfStoredAddress()
                return { peers: [], verdict }
            }
            if (verdict === "unsigned" && (probingDifferentAddress() || !peerman.getPeer(peer.identity))) {
                log.warning(
                    `[PEERMANAGER] ${peer.connection.string} answered without a signed hello (old node?): not adding ${peer.identity} until it upgrades or hellos us itself`,
                )
                return { peers: [], verdict }
            }

            const theirGenesis = response.extra.genesisHash
            const ourGenesis = getSharedState.genesisBlockHash
            if (typeof theirGenesis !== "string") {
                if (probingDifferentAddress() || !peerman.getPeer(peer.identity)) {
                    log.warning(
                        `[PEERMANAGER] ${peer.connection.string} answered without a genesis hash (old node?): not adding ${peer.identity} until it upgrades`,
                    )
                    return { peers: [], verdict }
                }
            } else if (ourGenesis && theirGenesis !== ourGenesis) {
                log.warning(
                    `[PEERMANAGER] ${peer.connection.string} is on another network (genesis ${theirGenesis}, ours ${ourGenesis}): rejecting reply for ${peer.identity}`,
                )
                dropIfStoredAddress()
                return { peers: [], verdict: "other-genesis" }
            }

            peer.sync = await corroborateSyncData(
                response.extra.syncData,
                peer,
            )

            PeerManager.dialAdvertisedGossip(peer.identity, response.extra.gossip)

            const knownUrl = (
                peerman.getPeer(peer.identity) ??
                peerman.getOfflinePeer(peer.identity)
            )?.connection.string
            if (
                standbyKeepsKnownUrl(
                    knownUrl,
                    peer.connection.string,
                    response.extra.standby,
                )
            ) {
                log.info(
                    `[PEERMANAGER] ${peer.identity} @ ${peer.connection.string} has stopped signing: keeping its URL ${knownUrl}`,
                )
                return { peers: replyPeerlist(response.extra.peerlist), verdict }
            }
            const [added] = peerman.addPeer(peer, verdict === "verified", verdict === "verified")
            // A peer we did not add gets no say in whom we greet next.
            if (!added) return { peers: [], verdict }
            peerman.removeOfflinePeer(peer.identity)
            if (verdict === "verified") {
                await PeerManager.noteOmniAdvert(peer, response.extra, nonce)
            }

            return { peers: replyPeerlist(response.extra.peerlist), verdict }
        } else if (response.result === 409) {
            log.warning(
                `[PEERMANAGER] ${peer.connection.string} refused our hello: ${peer.identity} is on another network (genesis ${response.extra?.genesisHash ?? "unknown"}): rejecting reply`,
            )
            dropIfStoredAddress()
            return { peers: [], verdict: "other-genesis" }
        } else if (response.extra?.inconclusive !== true) {
            // A timeout on a budget a failed Omni connect cut short is no
            // sign the peer is down; it is retried at the next hello.
            PeerManager.markPeerOffline(peer)
        }

        return { peers: [], verdict: "unreachable" }
    }

    private static dialAdvertisedGossip(identity: string, gossip: unknown): void {
        const multiaddr = (gossip as { multiaddr?: unknown } | undefined)
            ?.multiaddr
        if (typeof multiaddr !== "string") {
            return
        }
        void (async () => {
            if (!(await mayDialGossipOf(identity))) return
            const { default: gossipManager } = await import("../gossip/GossipManager")
            if (gossipManager.isEnabled()) {
                gossipManager.getInstance().dial([multiaddr])
            }
        })().catch(error =>
            log.warning(`[PEERMANAGER] gossip dial-back to ${identity} skipped: ${error}`),
        )
    }

    /**
     * Only a verified reply may move a peer's calls to another port of its
     * host. Nodes that predate the advert send none and stay on HTTP.
     */
    static async noteOmniAdvert(
        peer: Peer,
        extra: Record<string, any>,
        nonce: string,
    ): Promise<void> {
        const port = await PeerManager.signedOmniPort(peer, extra, nonce)
        if (port === null) {
            getSharedState.forgetPeerOmni(peer.identity)
            return
        }
        getSharedState.markPeerOmniCapable(
            peer.identity,
            peer.connection.string,
            port,
        )
    }

    /**
     * The advertised port, if the peer signed it over our nonce and its URL.
     * The hello signature does not cover it, so a port rewritten on the way
     * would otherwise point our calls at another service on that host.
     */
    private static async signedOmniPort(
        peer: Peer,
        extra: Record<string, any>,
        nonce: string,
    ): Promise<number | null> {
        const { port, signature } = extra.omni ?? {}
        if (
            typeof port !== "number" ||
            typeof extra.url !== "string" ||
            typeof signature?.type !== "string" ||
            typeof signature.data !== "string"
        ) {
            return null
        }
        try {
            const valid = await TxValidatorPool.getInstance().verify({
                algorithm: signature.type,
                message: helloOmniAdvertMessage(nonce, extra.url, port),
                signature: hexToUint8Array(signature.data),
                publicKey: hexToUint8Array(peer.identity),
            })
            return valid ? port : null
        } catch {
            return null
        }
    }

    /**
     * "verified": the reply is signed by the key we dialed for, over our
     * nonce, the URL we dialed and its standby flag. "unsigned": a
     * pre-upgrade node.
     * "invalid": someone else answered, a key or signature that does not
     * decode, or a bad signature.
     */
    static async verifyHelloResponse(
        response: RPCResponse,
        peer: Peer,
        nonce: string,
    ): Promise<"verified" | "unsigned" | "invalid"> {
        const extra = response.extra ?? {}
        const { identity, url, signature } = extra
        if (!identity && !signature) {
            return "unsigned"
        }
        if (
            typeof identity !== "string" ||
            typeof url !== "string" ||
            !signature?.type ||
            typeof signature.data !== "string"
        ) {
            return "invalid"
        }
        if (peerIdentityKey(identity) !== peerIdentityKey(peer.identity)) {
            log.warning(
                `[PEERMANAGER] ${peer.connection.string} answered as ${identity}, expected ${peer.identity}`,
            )
            return "invalid"
        }
        const dialed = parseNodeUrl(peer.connection.string)
        const claimed = parseNodeUrl(url)
        if (!dialed || !claimed || dialed.origin !== claimed.origin) {
            log.warning(
                `[PEERMANAGER] ${peer.identity} signed URL ${url} but we dialed ${peer.connection.string}`,
            )
            return "invalid"
        }
        let signatureBytes: Uint8Array
        let publicKey: Uint8Array
        try {
            signatureBytes = hexToUint8Array(signature.data)
            publicKey = hexToUint8Array(identity)
        } catch {
            log.warning(
                `[PEERMANAGER] ${peer.connection.string} answered with a key or signature that does not decode`,
            )
            return "invalid"
        }
        const valid = await TxValidatorPool.getInstance().verify({
            algorithm: signature.type,
            message: helloResponseMessage(nonce, url, extra.standby === true),
            signature: signatureBytes,
            publicKey,
        })
        return valid ? "verified" : "invalid"
    }

    static markPeerOffline(peer: Peer) {
        const identity = peerIdentityKey(peer.identity)
        // INFO: Local peer should always be accessible
        if (identity === getSharedState.publicKeyHex) {
            return
        }

        const peerman = PeerManager.getInstance()
        const tracked =
            peerman.peerList[identity] ?? peerman.offlinePeers[identity]
        if (!tracked) {
            log.debug(
                `[PEERMANAGER] ${peer.identity} @ ${peer.connection.string} failed before it was ever verified: not tracking it`,
            )
            return
        }
        const dialedOrigin = parseNodeUrl(peer.connection.string)?.origin
        const trackedOrigin = parseNodeUrl(tracked.connection.string)?.origin
        if (dialedOrigin && trackedOrigin && dialedOrigin !== trackedOrigin) return

        tracked.status.online = false
        tracked.status.timestamp = Date.now()

        peerman.addOfflinePeer(tracked)
        peerman.removeOnlinePeer(tracked.identity)
    }
}
