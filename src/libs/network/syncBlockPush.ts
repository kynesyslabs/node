import type { RPCResponse } from "@kynesyslabs/demosdk/types"
import type Block from "../blockchain/block"
import { serializeBlockContent } from "@/forks"
import { getSharedState } from "@/utilities/sharedState"
import { Waiter } from "@/utilities/waiter"
import { syncLock } from "../blockchain/routines/Sync"
import { blockRowRefusal } from "../blockchain/validation/postgresStorable"
import {
    checkTimestampNotAhead,
    exceedsSignatureLimit,
    verifyBlockCertificate,
} from "../blockchain/validation/verifyBlock"
import { BroadcastManager } from "../communications/broadcastManager"
import { isMergePeerEligible } from "../consensus/mergePeerEligibility"
import { certificateMessageOf } from "../consensus/v2/commitLock/domain"
import { scheduleHeightProbe } from "../consensus/v2/routines/committedBlock"
import Hashing from "../crypto/hashing"
import { PeerManager } from "../peer"
import { peerIdentityKey } from "./peerHttpAuth"
import { BUSY } from "./routines/nodecalls/inFlightCap"

/** At most one syncNewBlock push may be in flight or queued for syncLock. */
export const MAX_SYNC_PUSHES_IN_FLIGHT = 1

let syncPushInFlight = 0
/** The hash of the block the push in flight carries. */
let syncPushInFlightHash: string | null = null

function reply(result: number, response: unknown): RPCResponse {
    return {
        result,
        response,
        require_reply: false,
        extra: null,
    }
}

/** Whether `sender` is an authenticated eligible validator for sync pushes. */
export async function isValidatorSyncCaller(sender: string): Promise<boolean> {
    if (!sender) return false
    return await isMergePeerEligible(peerIdentityKey(sender))
}

function isSyncBlockShape(block: unknown): block is Block {
    if (!block || typeof block !== "object") return false
    const b = block as Record<string, unknown>
    if (
        typeof b.number !== "number" ||
        !Number.isInteger(b.number) ||
        b.number < 0 ||
        typeof b.hash !== "string" ||
        b.hash.length === 0 ||
        !b.content ||
        typeof b.content !== "object"
    ) {
        return false
    }
    if (b.number === 0) return true
    const content = b.content as Record<string, unknown>
    if (typeof content.timestamp !== "number" || !Number.isFinite(content.timestamp)) {
        return false
    }
    const vd = b.validation_data as { signatures?: unknown } | null | undefined
    return Boolean(
        vd &&
            typeof vd === "object" &&
            vd.signatures &&
            typeof vd.signatures === "object",
    )
}

function precheckBlockHeader(block: unknown): { block: Block } | { error: string } {
    if (!isSyncBlockShape(block)) {
        return { error: "Invalid block payload" }
    }
    if (block.number > 0 && blockRowRefusal(block) !== null) {
        return { error: "Invalid block payload" }
    }
    let expectedHash: string
    try {
        expectedHash = Hashing.sha256(
            serializeBlockContent(block.content, block.number),
        )
    } catch {
        return { error: "Invalid block payload" }
    }
    if (expectedHash !== block.hash) {
        return { error: "Block hash mismatch" }
    }
    if (block.number > 0) {
        if (exceedsSignatureLimit(block) || certificateMessageOf(block) === null) {
            return { error: "Invalid block certificate" }
        }
        const ahead = checkTimestampNotAhead(block.content.timestamp)
        if (!ahead.valid) {
            return { error: ahead.reason ?? "Invalid block timestamp" }
        }
    }
    return { block }
}

/**
 * Validates and bounds an incoming `syncNewBlock` push before taking syncLock.
 */
export async function handleSyncNewBlockPush(
    sender: string,
    rawBlock: unknown,
): Promise<RPCResponse> {
    if (!(await isValidatorSyncCaller(sender))) {
        return reply(401, "syncNewBlock is limited to validators")
    }

    const header = precheckBlockHeader(rawBlock)
    if ("error" in header) {
        return reply(400, header.error)
    }
    const { block } = header

    if (block.number <= getSharedState.lastBlockNumber) {
        if (
            block.number !== getSharedState.lastBlockNumber ||
            block.hash !== getSharedState.lastBlockHash
        ) {
            void BroadcastManager.checkBlockAtKnownHeight(sender, block)
        }
        return reply(200, "Block is already processed")
    }

    const peerman = PeerManager.getInstance()
    if (!Waiter.isWaiting(Waiter.keys.SYNC_WAIT_FOR_BLOCK)) {
        if (!getSharedState.isInitialized) {
            return reply(200, {
                result: 200,
                message: "Cannot handle new block. Node is not initialized",
                syncData: peerman.ourSyncDataString,
            })
        }
        if (getSharedState.inSyncLoop) {
            return reply(200, {
                result: 200,
                message: "Cannot handle new block when in sync loop",
                syncData: peerman.ourSyncDataString,
            })
        }
        if (block.number > getSharedState.lastBlockNumber + 1) {
            scheduleHeightProbe(peerman.getPeer(sender), block.number)
            return reply(200, {
                result: 200,
                message: "Block is greater than our last block + 1, ignoring it",
                syncData: peerman.ourSyncDataString,
            })
        }
        if (
            getSharedState.lastBlockHash &&
            block.content.previousHash !== getSharedState.lastBlockHash
        ) {
            return reply(400, "Block does not extend current head")
        }
    }

    if (syncPushInFlight >= MAX_SYNC_PUSHES_IN_FLIGHT) {
        // Validators push the same block at once: a copy of the one being
        // handled needs no retry.
        if (typeof block.hash === "string" && block.hash === syncPushInFlightHash) {
            return reply(200, "Block is being processed")
        }
        return { ...BUSY }
    }
    syncPushInFlight++
    syncPushInFlightHash = typeof block.hash === "string" ? block.hash : null
    try {
        const cert = await verifyBlockCertificate(block)
        if (!cert.valid) {
            return reply(400, cert.reason ?? "Invalid block certificate")
        }
        if (block.number <= getSharedState.lastBlockNumber) {
            if (
                block.number !== getSharedState.lastBlockNumber ||
                block.hash !== getSharedState.lastBlockHash
            ) {
                void BroadcastManager.checkBlockAtKnownHeight(sender, block)
            }
            return reply(200, "Block is already processed")
        }
        const handled = await syncLock.runExclusive(() =>
            BroadcastManager.handleNewBlock(sender, block),
        )
        return reply(200, handled)
    } finally {
        syncPushInFlight--
        syncPushInFlightHash = null
    }
}
