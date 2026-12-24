import Chain from "src/libs/blockchain/chain"
import Block from "src/libs/blockchain/block"
import { Peer } from "src/libs/peer"
import { Config } from "src/config"
import { debugAssertionsEnabled } from "src/libs/debug/nonceTrace"
import { getSharedState } from "src/utilities/sharedState"
import log from "src/utilities/logger"
import { getNetworkTimestamp } from "src/libs/utils/calibrateTime"
import { SECRETARY_ROTATION_GRACE_SECONDS } from "../../routines/consensusTime"
import getCommonValidatorSeed from "./getCommonValidatorSeed"
import {
    drawLiveShard,
    getBoundCommittee,
    getEligiblePool,
    pinShardIdentities,
    pinnedShardIdentities,
} from "./getShard"
import { isForkActive } from "@/forks/forkGates"
import { countMissedSignature } from "@/features/metrics/consensusMetrics"
import { isRound } from "../commitLock/messages"
import { precommitBook } from "../commitLock/votes"

const FRESHNESS_WINDOWS = 2

export async function recordSyncedBlock(block: Block): Promise<void> {
    try {
        // 0 turns the stall response off; the missed-signature metric stays on.
        const threshold = Config.getInstance().core.stallDetectionBlocks
        const stallResponseOn = !!threshold && threshold > 0
        if (getSharedState.fastSyncCount === 0 || block.number === 0) {
            return
        }

        const ourKey = getSharedState.publicKeyHex
        const signatures = block.validation_data?.signatures ?? {}
        // A precommit of ours that arrived after the quorum is not in the
        // stored copy yet.
        const round = block.validation_data?.round
        const precommitted =
            isRound(round) &&
            precommitBook.precommitsFor(block.number, round, block.hash)[ourKey] !== undefined
        if (signatures[ourKey] || precommitted) {
            getSharedState.consecutiveMissedShardBlocks = 0
            return
        }

        const blockTimestamp = block.content?.timestamp
        const freshnessWindow =
            FRESHNESS_WINDOWS *
            (getSharedState.getConsensusTime() +
                SECRETARY_ROTATION_GRACE_SECONDS)
        if (
            typeof blockTimestamp !== "number" ||
            getNetworkTimestamp() - blockTimestamp > freshnessWindow
        ) {
            return
        }

        if (!(await wasSelectedForBlock(block, ourKey))) {
            return
        }

        const missed = ++getSharedState.consecutiveMissedShardBlocks
        countMissedSignature()
        log.error(
            `[STALL DETECTION] Drawn into the shard for block ${block.number} but our signature is missing` +
                (stallResponseOn ? ` (${missed}/${threshold})` : ` (${missed} in a row)`),
        )

        if (stallResponseOn && missed >= threshold) {
            log.error(
                `[STALL DETECTION] Missed ${missed} consecutive shard selections, last at block ${block.number}: ` +
                    "the node appears stalled",
            )
            if (debugAssertionsEnabled()) {
                log.error("[STALL DETECTION] exiting for log investigation")
                process.exit(0)
            }
        }
    } catch (error) {
        log.error(
            `[STALL DETECTION] Detection failed for block ${block.number}: ${
                error instanceof Error ? error.message : String(error)
            }`,
        )
    }
}

/* Detection-grade reconstruction of the forging shard: the draw's liveness
   filter is the forger's online view, which is not observable after the fact
   (see verifyBlock), so the block's committed peerlist stands in for it. */
async function wasSelectedForBlock(
    block: Block,
    ourKey: string,
): Promise<boolean> {
    const prevBlock = await Chain.getBlockByNumber(block.number - 1)
    if (!prevBlock) {
        return false
    }

    // Under committeeBinding the forging committee is chain data, so no
    // reconstruction is needed: membership is exact.
    if (isForkActive("committeeBinding", block.number)) {
        return (await getBoundCommittee(block.number - 1)).includes(ourKey)
    }

    const committed = new Set<string>()
    const rawPeerlist = block.content?.peerlist as unknown as unknown[]
    if (Array.isArray(rawPeerlist)) {
        for (const entry of rawPeerlist) {
            if (typeof entry === "string" && entry.length > 0) {
                committed.add(entry.toLowerCase())
            }
        }
    }
    if (!committed.has(ourKey)) {
        return false
    }

    const pool = await getEligiblePool(block.number - 1)
    const candidates = pool.filter(id => committed.has(id))
    if (!candidates.includes(ourKey)) {
        return false
    }

    const { commonValidatorSeed } = await getCommonValidatorSeed(prevBlock)

    const shard = drawLiveShard(
        commonValidatorSeed,
        pool,
        id => committed.has(id),
        getSharedState.shardSize,
    ).map(id => new Peer("", id))

    pinShardIdentities(
        shard,
        candidates.map(id => new Peer("", id)),
        pinnedShardIdentities(block.number),
    )

    return shard.some(member => member.identity === ourKey)
}
