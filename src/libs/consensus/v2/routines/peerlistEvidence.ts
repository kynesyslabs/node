import { uint8ArrayToHex } from "@kynesyslabs/demosdk/encryption"
import { isForkActive } from "@/forks/forkGates"
import Hashing from "@/libs/crypto/hashing"
import TxValidatorPool from "@/libs/blockchain/validation/txValidatorPool"
import { verifiedSignersOf } from "@/libs/blockchain/validation/verifyBlock"
import { assertSigningAllowed } from "src/libs/identity/signingRecord"
import Chain from "src/libs/blockchain/chain"
import GCR from "src/libs/blockchain/gcr/gcr"
import type { Validators } from "src/model/entities/Validators"
import { getSharedState } from "src/utilities/sharedState"
import log from "src/utilities/logger"
import { peerlistFloorThreshold, quorumThreshold } from "../quorum"
import { compareIdentities } from "./poolRules"

/**
 * Under `committeeEvidence` (docs/design/committee-evidence.md) each member
 * signs one report of the staked identities it saw at the round's parent
 * block, the secretary releases the merged list with the reports it was
 * tallied from, and every member checks the list against exactly those
 * reports. A member's own view never enters the check, so one release gets
 * one verdict across the committee.
 */

export const PEERLIST_REPORT_DOMAIN = "demos-peerlist"

const MAX_IDENTITY_LENGTH = 20_000
const MAX_BLOCK_HASH_LENGTH = 256
// Hex of the largest signature a supported algorithm makes, with room.
const MAX_SIGNATURE_LENGTH = 20_000
const HEX_IDENTITY = /^(0x)?[0-9a-f]+$/
const HEX_SIGNATURE = /^(0x)?[0-9a-fA-F]+$/

export interface PeerlistReport {
    member: string
    blockRef: number
    parentHash: string
    /** Staked identities seen at the parent block: lowercase, sorted, unique. */
    peers: string[]
    signature: string
}

/** What a phase 3 greenlight carries under `committeeEvidence`. */
export interface PeerlistRelease {
    peers: string[]
    reports: PeerlistReport[]
}

/** Whether `committeeEvidence` binds the round at `blockRef` (on tip blockRef - 1). */
export function committeeEvidenceActive(blockRef: number): boolean {
    return isForkActive("committeeEvidence", blockRef - 1)
}

/** The message a member's report signs. */
export function peerlistReportMessage(
    blockRef: number,
    parentHash: string,
    peers: readonly string[],
): string {
    return `${PEERLIST_REPORT_DOMAIN}:${blockRef}:${parentHash}:${Hashing.sha256(peers.join(","))}`
}

/** A well-formed report with at most `maxPeers` peers, else null. */
export function reportShape(value: unknown, maxPeers: number): PeerlistReport | null {
    if (!value || typeof value !== "object" || Array.isArray(value)) return null
    const { member, blockRef, parentHash, peers, signature } = value as Record<string, unknown>
    if (typeof member !== "string" || member.length === 0 || member.length > MAX_IDENTITY_LENGTH) return null
    if (!HEX_IDENTITY.test(member)) return null
    if (typeof blockRef !== "number" || !Number.isInteger(blockRef) || blockRef < 1) return null
    if (typeof parentHash !== "string" || parentHash.length === 0 || parentHash.length > MAX_BLOCK_HASH_LENGTH) {
        return null
    }
    if (typeof signature !== "string" || signature.length > MAX_SIGNATURE_LENGTH || !HEX_SIGNATURE.test(signature)) {
        return null
    }
    if (!Array.isArray(peers) || peers.length > maxPeers) return null
    for (const [i, peer] of peers.entries()) {
        if (typeof peer !== "string" || peer.length === 0 || peer.length > MAX_IDENTITY_LENGTH) return null
        if (!HEX_IDENTITY.test(peer)) return null
        if (i > 0 && compareIdentities(peers[i - 1], peer) >= 0) return null
    }
    return { member, blockRef, parentHash, peers: [...peers], signature }
}

/** Whether `report` carries a valid signature by its member. */
export async function reportSigned(report: PeerlistReport): Promise<boolean> {
    const message = peerlistReportMessage(report.blockRef, report.parentHash, report.peers)
    const signers = await verifiedSignersOf(
        message,
        { [report.member]: report.signature },
        new Set([report.member]),
        true,
    )
    return signers.has(report.member.toLowerCase())
}

/** Signs our report of `peers` (already at the parent and staked there). */
export async function signReport(
    blockRef: number,
    parentHash: string,
    peers: string[],
): Promise<PeerlistReport> {
    const message = peerlistReportMessage(blockRef, parentHash, peers)
    assertSigningAllowed(getSharedState.identityFile)
    // Every member needs its report before its first merge request.
    const signed = await TxValidatorPool.getInstance().sign(
        getSharedState.signingAlgorithm,
        new TextEncoder().encode(message),
        "consensus",
    )
    assertSigningAllowed(getSharedState.identityFile)
    return {
        member: getSharedState.publicKeyHex.toLowerCase(),
        blockRef,
        parentHash,
        peers,
        signature: uint8ArrayToHex(signed.signature),
    }
}

/**
 * The staked set at the round's parent height; null on a network without
 * one. Throws when the read fails: a failed read is not "no staked set".
 */
export async function stakedAtParent(blockRef: number): Promise<Set<string> | null> {
    const validators: Validators[] = await GCR.getGCRValidatorsAtBlockOrThrow(blockRef - 1)
    if (validators.length === 0) return null
    return new Set(validators.map(v => v.address).filter((a): a is string => a !== null))
}

export async function parentHashOf(blockRef: number): Promise<string | null> {
    const parent = await Chain.getBlockByNumber(blockRef - 1)
    return parent?.hash ?? null
}

/** Votes an identity needs from `committeeSize` voters: the bar the round's peerlist uses. */
export function reportBar(blockRef: number, committeeSize: number): number {
    const quorum = quorumThreshold(getSharedState.shardSize)
    return isForkActive("peerlistFloor", blockRef) ? peerlistFloorThreshold(committeeSize, quorum) : quorum
}

/** Identities named by at least `bar` of `reports`, staked, sorted. */
export function tallyReports(
    reports: readonly PeerlistReport[],
    bar: number,
    staked: Set<string> | null,
): string[] {
    const votes = new Map<string, number>()
    for (const report of reports) {
        for (const peer of report.peers) votes.set(peer, (votes.get(peer) ?? 0) + 1)
    }
    return [...votes]
        .filter(([id, n]) => n >= bar && (!staked || staked.has(id)))
        .map(([id]) => id)
        .sort(compareIdentities)
}

/**
 * The list `release` carries when it is the tally of its reports: at least a
 * quorum of `shardSize`, each from a distinct member of `committee`, for this
 * round and our parent block, naming staked identities only and signed.
 * Null otherwise, with the reason logged.
 */
export async function validateRelease(
    blockRef: number,
    release: unknown,
    committee: readonly string[],
): Promise<string[] | null> {
    const refuse = (why: string) => {
        log.error(`[peerlistEvidence] refused the peerlist release for block ${blockRef}: ${why}`)
        return null
    }
    if (!release || typeof release !== "object" || Array.isArray(release)) return refuse("not a release")
    const { peers, reports } = release as Record<string, unknown>
    const members = new Set(committee.map(m => m.toLowerCase()))
    if (!Array.isArray(peers) || !Array.isArray(reports)) return refuse("malformed")
    if (reports.length > members.size) return refuse("more reports than members")

    let parentHash: string | null, staked: Set<string> | null
    try {
        ;[parentHash, staked] = await Promise.all([parentHashOf(blockRef), stakedAtParent(blockRef)])
    } catch (error) {
        return refuse(`the chain could not be read here: ${error}`)
    }
    if (parentHash === null) return refuse("parent block unknown here")
    const maxPeers = Math.max(1000, staked?.size ?? 0)
    const quorum = quorumThreshold(getSharedState.shardSize)

    const checked: PeerlistReport[] = []
    const seen = new Set<string>()
    for (const raw of reports) {
        const report = reportShape(raw, maxPeers)
        if (!report) return refuse("a malformed report")
        const member = report.member.toLowerCase()
        if (!members.has(member)) return refuse(`a report by ${member}, not a committee member`)
        if (seen.has(member)) return refuse(`two reports by ${member}`)
        seen.add(member)
        if (report.blockRef !== blockRef || report.parentHash !== parentHash) {
            return refuse(`${member}'s report is for another round or parent`)
        }
        if (staked && report.peers.some(p => !staked.has(p))) return refuse(`${member}'s report names an unstaked id`)
        checked.push(report)
    }
    if (checked.length < quorum) return refuse(`${checked.length} reports, ${quorum} needed`)

    const signed = await Promise.all(checked.map(reportSigned))
    const unsigned = checked.filter((_, i) => !signed[i]).map(r => r.member)
    if (unsigned.length > 0) return refuse(`unsigned report(s) by ${unsigned.join(", ")}`)

    const expected = tallyReports(checked, reportBar(blockRef, members.size), staked)
    if (peers.length !== expected.length || peers.some((p, i) => p !== expected[i])) {
        return refuse("the list is not the tally of its reports")
    }
    return expected
}
