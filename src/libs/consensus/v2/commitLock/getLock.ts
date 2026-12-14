import type { RPCResponse } from "@kynesyslabs/demosdk/types"
import fs from "node:fs"
import _ from "lodash"
import type Peer from "src/libs/peer/Peer"
import { emptyResponse } from "src/libs/network/server_rpc"
import { getSharedState } from "src/utilities/sharedState"
import log from "src/utilities/logger"
import { getBoundCommittee } from "../routines/getShard"
import {
    COMMIT_POLL_TIMEOUT_MS,
    COMMITTED_HEIGHT_RESULT,
    type CommittedReport,
    committedHeightRefusal,
    readCommittedRefusal,
} from "../routines/committedBlock"
import { getNetworkTimestamp } from "src/libs/utils/calibrateTime"
import {
    commitLockActive,
    isBlockHash,
    isRound,
    roundAheadRefusal,
} from "./domain"
import {
    commitLockPath,
    isLockInputs,
    type LockInputs,
    lockAt,
} from "./lockStore"
import { signingRecordPath } from "src/libs/identity/signingRecord"
import { proofOfLock } from "./votes"

/** A lock as one member reported it, with its proof of lock verified. */
export interface ReportedLock<P = Peer> {
    hash: string
    round: number
    pol: Record<string, string>
    inputs: LockInputs
    source: P
}

function answer(result: number, extra: unknown): RPCResponse {
    const response = _.cloneDeep(emptyResponse)
    response.result = result
    response.response = getSharedState.publicKeyHex
    response.extra = extra
    return response
}

/**
 * A committee member retrying a height asks for our lock at it. Params:
 * [height]. The answer is the lock with its proof of lock and the inputs
 * that rebuild the block, or null; at a height we already committed it is
 * the committed block, as for a proposal.
 */
/** Lock queries one member may burst, and the rate they refill at. */
export const GETLOCK_BURST = 8
export const GETLOCK_REFILL_PER_SECOND = 1

// A member asks once per round it picks a candidate in, seconds apart; the
// bucket keeps one that asks in a loop from turning each call into chain
// and disk reads. Entries are members of the current height's committee.
let budgetHeight = -1
const budgets = new Map<string, { tokens: number; at: number }>()

function spendLockQuery(sender: string, height: number): boolean {
    if (height !== budgetHeight) {
        budgetHeight = height
        budgets.clear()
    }
    const now = Date.now()
    const budget = budgets.get(sender) ?? { tokens: GETLOCK_BURST, at: now }
    budget.tokens = Math.min(
        GETLOCK_BURST,
        budget.tokens + ((now - budget.at) / 1000) * GETLOCK_REFILL_PER_SECOND,
    )
    budget.at = now
    budgets.set(sender, budget)
    if (budget.tokens < 1) return false
    budget.tokens -= 1
    return true
}

// The bound committee of a height only changes with its parent block.
let committeeMemo: { height: number; parent: string; committee: string[] } | null = null

async function boundCommitteeOf(height: number): Promise<string[]> {
    const parent = getSharedState.lastBlockHash
    if (committeeMemo?.height === height && committeeMemo.parent === parent) {
        return committeeMemo.committee
    }
    const committee = await getBoundCommittee(height - 1)
    committeeMemo = { height, parent, committee }
    return committee
}

function fileVersion(file: string): string {
    try {
        const st = fs.statSync(file)
        return `${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`
    } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "ENOENT") return "none"
        throw e
    }
}

// The lock as last read, reused while neither file it is judged from has
// changed: both are replaced by rename on every write.
let lockMemo: { key: string; lock: ReturnType<typeof lockAt> } | null = null

function servedLockAt(identityFile: string, genesisHash: string, height: number) {
    const key = [
        identityFile,
        genesisHash,
        height,
        fileVersion(commitLockPath(identityFile)),
        fileVersion(signingRecordPath(identityFile)),
    ].join("|")
    if (lockMemo?.key === key) return lockMemo.lock
    const lock = lockAt(identityFile, genesisHash, height)
    lockMemo = { key, lock }
    return lock
}

export async function manageGetLock(
    sender: string,
    params: unknown[],
): Promise<RPCResponse> {
    const height = params?.[0]
    if (typeof height !== "number" || !Number.isSafeInteger(height) || height < 1) {
        return answer(400, "Malformed lock request")
    }
    const committed = await committedHeightRefusal(height)
    if (committed) return committed
    if (height !== getSharedState.lastBlockNumber + 1) {
        return answer(409, {
            message: "Not at this height",
            height: getSharedState.lastBlockNumber + 1,
        })
    }
    if (!commitLockActive(height)) {
        return answer(400, "commitLock is not active at this height")
    }

    let committee: string[]
    try {
        committee = await boundCommitteeOf(height)
    } catch (e) {
        log.error(
            `[commitLock] Could not resolve the bound committee of ${height}: ${e instanceof Error ? e.message : String(e)}`,
        )
        return answer(500, "Could not resolve the bound committee")
    }
    if (!committee.includes(sender)) {
        return answer(401, "Validator is not in the bound committee")
    }
    if (!spendLockQuery(sender, height)) {
        return answer(429, "Too many lock queries")
    }

    const genesisHash = getSharedState.genesisBlockHash
    if (!genesisHash) return answer(500, "Genesis block hash is not loaded")
    let lock
    try {
        lock = servedLockAt(getSharedState.identityFile, genesisHash, height)
    } catch (e) {
        log.error(
            `[commitLock] Cannot read our commit lock for ${sender}: ${e instanceof Error ? e.message : String(e)}`,
        )
        return answer(500, "Commit lock unreadable")
    }
    return answer(200, {
        lock: lock
            ? {
                  height: lock.height,
                  hash: lock.hash,
                  round: lock.round,
                  pol: lock.pol,
                  inputs: lock.inputs,
              }
            : null,
    })
}

/**
 * Check one getLock answer. Only a lock whose proof of lock verifies
 * against the committee is kept: a member cannot steer our candidate with
 * a lock it made up.
 */
export async function readLockReply<P extends { identity: string }>(
    response: RPCResponse,
    height: number,
    committee: string[],
    source: P,
    now: number = getNetworkTimestamp(),
): Promise<ReportedLock<P> | null> {
    if (response?.result !== 200) return null
    const lock = (response.extra as { lock?: unknown } | null)?.lock as {
        height?: unknown
        hash?: unknown
        round?: unknown
        pol?: unknown
        inputs?: unknown
    } | null
    if (!lock) return null
    if (
        lock.height !== height ||
        !isBlockHash(lock.hash) ||
        !isRound(lock.round) ||
        !isLockInputs(lock.inputs)
    ) {
        log.warning(
            `[commitLock] ${source.identity} reported a malformed lock at height ${height}`,
        )
        return null
    }
    // A lock from a round we would not precommit in ranks above every
    // honest round, so it is not a candidate to follow.
    const ahead = roundAheadRefusal(lock.round, now)
    if (ahead) {
        log.warning(
            `[commitLock] ${source.identity} reported a lock on ${lock.hash} we ignore: ${ahead}`,
        )
        return null
    }
    const pol = await proofOfLock(
        height,
        lock.round,
        lock.hash,
        lock.pol,
        committee,
    )
    if (!pol) {
        log.warning(
            `[commitLock] ${source.identity} reported a lock on ${lock.hash} in round ${lock.round} without a valid proof of lock`,
        )
        return null
    }
    return {
        hash: lock.hash,
        round: lock.round,
        pol,
        inputs: lock.inputs,
        source,
    }
}

function withTimeout<T>(work: Promise<T>, ms: number, what: string): Promise<T> {
    let timer: ReturnType<typeof setTimeout>
    const timeout = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
            () => reject(new Error(`${what} timed out after ${ms}ms`)),
            ms,
        )
    })
    return Promise.race([work, timeout]).finally(() => clearTimeout(timer))
}

/**
 * Ask every other committee member for its lock at `height`, in parallel and
 * each bounded, since this sits in front of the retry's candidate.
 */
export async function fetchLocks(
    height: number,
    committee: string[],
    peers: Peer[],
    timeoutMs = COMMIT_POLL_TIMEOUT_MS,
): Promise<{ locks: ReportedLock[]; committed: CommittedReport[] }> {
    const locks: ReportedLock[] = []
    const committed: CommittedReport[] = []
    await Promise.all(
        peers.map(async peer => {
            let response: RPCResponse
            try {
                response = await withTimeout(
                    peer.call(
                        {
                            method: "consensus_routine",
                            params: [{ method: "getLock", params: [height] }],
                        },
                        true,
                    ),
                    timeoutMs,
                    `getLock(${height}) from ${peer.identity}`,
                )
            } catch (e) {
                log.debug(
                    `[commitLock] ${e instanceof Error ? e.message : String(e)}`,
                )
                return
            }
            if (response?.result === COMMITTED_HEIGHT_RESULT) {
                const hash = readCommittedRefusal(response, height)
                if (hash !== null) committed.push({ peer, hash })
                return
            }
            const lock = await readLockReply(response, height, committee, peer)
            if (lock) locks.push(lock)
        }),
    )
    log.info(
        `[commitLock] Locks at height ${height}: ${locks.map(l => `${l.source.identity}=${l.hash}@${l.round}`).join(", ") || "none"}` +
            (committed.length > 0 ? `; ${committed.length} member(s) report it committed` : ""),
    )
    return { locks, committed }
}
