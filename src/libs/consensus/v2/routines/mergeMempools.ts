import { Peer } from "@/libs/peer"
import log from "@/utilities/logger"
import { sanitizeForLog } from "@/utilities/logSafe"
import Mempool from "@/libs/blockchain/mempool"
import {
    RPCRequest,
    RPCResponse,
    Transaction,
} from "@kynesyslabs/demosdk/types"
import { getSharedState } from "@/utilities/sharedState"
import {
    capMergeReply,
    getMempoolLimits,
    splitMergeBatches,
} from "@/libs/blockchain/mempoolLimits"
import {
    MERGE_EXCHANGE_BUDGET_MS,
    MERGE_REPLY_MAX_PAGES,
} from "@/utilities/constants"
import { contributePeerlist, localPeerlistContribution } from "./peerlistMerge"
import { proofJudgedAtAdmissionOnly } from "@/libs/blockchain/validation/identityProofKind"

const PEER_CALL_TIMEOUT_MS = 10_000

function withTimeout(
    promise: Promise<RPCResponse>,
    ms: number,
    peer: Peer,
): Promise<RPCResponse> {
    let timeoutId: ReturnType<typeof setTimeout> | undefined
    const timeoutPromise = new Promise<RPCResponse>(resolve => {
        timeoutId = setTimeout(() => {
            log.error(`[withTimeout] Peer ${peer.connection.string} timed out`)

            return resolve({
                result: 504,
                response: "mergeMempools peer timeout",
                require_reply: false,
                extra: peer.identity,
            })
        }, ms)
    })

    return Promise.race([
        promise.finally(() => clearTimeout(timeoutId)),
        timeoutPromise,
    ])
}

export async function mergeMempools(
    mempool: Transaction[],
    shard: Peer[],
    blockRef: number,
) {
    const now = Date.now()
    // Our own seat transactions are judged again in the background: Solana
    // must not hold up the exchange. What it refuses leaves the pool at the
    // start of a later round (see Mempool.startSeatRejudge).
    void Mempool.startSeatRejudge()
    // INFO: if shard only contains us, skip network requests
    shard = shard.filter(peer => peer.identity !== getSharedState.publicKeyHex)
    // INFO: committee members we cannot resolve locally have no connection
    // string; they stay in the shard for quorum purposes but cannot be called
    const unreachable = shard.filter(peer => !peer.connection.string)
    if (unreachable.length > 0) {
        log.warning(
            `[mergeMempools] ${unreachable.length} committee member(s) not in the local peer table, skipping calls to them`,
        )
    }
    shard = shard.filter(peer => peer.connection.string)
    if (shard.length === 0) {
        return
    }

    // A pool can be larger than one request is allowed to be (see
    // splitMergeBatches), and the receiver refuses an oversized request
    // before merging anything, so the pool goes out in bounded requests.
    const batches = splitMergeBatches(mempool)
    const peerlist = await localPeerlistContribution(blockRef)
    const buildRequest = (txs: Transaction[], after?: string, have?: string[]): RPCRequest => ({
        method: "mempool",
        params: [
            {
                txs,
                peerlist,
                blockRef,
                ...(after === undefined ? {} : { after }),
                ...(have === undefined ? {} : { have }),
            },
        ],
    })
    // A pool that fits one request goes out as its hashes: the peer answers
    // with the txs we lack and the hashes it wants, and only those are sent
    // in full. The identity txs this member vouches for always go in full
    // and in pool order (see noteOffers).
    const have =
        batches.length === 1 && mempool.length > 0
            ? mempool.map(tx => tx.hash)
            : undefined
    const vouched = have ? mempool.filter(proofJudgedAtAdmissionOnly) : []

    // One peer's requests go out in order and stop at the first failure or
    // at the exchange deadline; the peers are reached in parallel.
    const exchange = async (
        peer: Peer,
    ): Promise<PromiseSettledResult<RPCResponse>[]> => {
        log.only(
            `[mergeMempools] Merging mempool with ${peer.connection.string} in ${batches.length} request(s)`,
        )
        const deadline = Date.now() + MERGE_EXCHANGE_BUDGET_MS
        const outcomes: PromiseSettledResult<RPCResponse>[] = []
        const call = async (request: RPCRequest) => {
            const budget = Math.min(PEER_CALL_TIMEOUT_MS, deadline - Date.now())
            if (budget <= 0) {
                log.warning(
                    `[mergeMempools] exchange with ${peer.connection.string} out of time; the rest merges next round`,
                )
                return null
            }
            const sentAt = Date.now()
            const [outcome] = await Promise.allSettled([
                withTimeout(
                    // One attempt with the whole budget: a receiver still
                    // validating a batch would otherwise be sent it again,
                    // and a retry started after withTimeout gave up would
                    // run on in the background with its reply discarded.
                    peer.longCall(request, true, {
                        retries: 1,
                        timeoutMs: budget,
                    }),
                    budget,
                    peer,
                ),
            ])
            outcomes.push(outcome)
            const sent = (request.params[0] as { txs: unknown[] }).txs.length
            log.info(
                `[mergeMempools] ${peer.connection.string} answered request ${outcomes.length} in ${Date.now() - sentAt}ms (${sent} txs sent, ${outcome.status === "fulfilled" ? outcome.value.result : "rejected"})`,
            )
            return outcome.status === "fulfilled" &&
                outcome.value.result === 200
                ? outcome.value
                : null
        }
        let last: RPCResponse | null = null
        let held = have
        if (have) {
            last = await call(buildRequest(vouched, undefined, have))
            if (!last) return outcomes
            const reply = last.response as { txs?: unknown; want?: unknown }
            if (Array.isArray(reply?.want)) {
                const want = new Set(reply.want)
                const wanted = mempool.filter(tx => want.has(tx.hash) && !vouched.includes(tx))
                if (wanted.length > 0) {
                    // What the first reply carried is not sent back again
                    const got = (Array.isArray(reply.txs) ? reply.txs : [])
                        .map(tx => (tx as { hash?: unknown })?.hash)
                        .filter((hash): hash is string => typeof hash === "string")
                    // The peer refuses a hash list longer than its pool cap
                    held = [...have, ...got].slice(0, getMempoolLimits().maxTxs)
                    last = await call(buildRequest(wanted, undefined, held))
                    if (!last) return outcomes
                }
            } else {
                // A peer that does not answer with the hashes it wants gets the pool in full
                held = undefined
                last = await call(buildRequest(batches[0]))
                if (!last) return outcomes
            }
        } else {
            for (const batch of batches) {
                last = await call(buildRequest(batch))
                if (!last) return outcomes
            }
        }
        // A pool larger than one reply holds txs other members merged into
        // it after its own requests went out; ask for the rest.
        // Pages run in hash order, so a page that does not move past the
        // last one has nothing new.
        let previous: string | null = null
        for (let page = 1; page < MERGE_REPLY_MAX_PAGES && last; page++) {
            const reply = last.response as { txs?: unknown; more?: unknown }
            const txs = Array.isArray(reply?.txs) ? reply.txs : []
            const after = (txs[txs.length - 1] as { hash?: unknown })?.hash
            if (reply?.more !== true || typeof after !== "string") break
            if (previous !== null && after <= previous) break
            previous = after
            last = await call(buildRequest([], after, held))
        }
        return outcomes
    }

    const perPeer = await Promise.all(shard.map(exchange))
    const settled = perPeer.flatMap((outcomes, i) =>
        outcomes.map(outcome => ({ peer: shard[i], outcome })),
    )

    // INFO: collect txs from successful responses, deduped by hash,
    // so we make a single Mempool.receive call instead of one per peer.
    const merged = new Map<string, Transaction>()
    const sources = new Map<string, string>()
    for (const { peer, outcome: result } of settled) {
        if (result.status === "rejected") {
            log.error(
                `[mergeMempools] longCall rejected for ${peer.connection.string}: ${result.reason}`,
            )
            continue
        }

        const response = result.value
        const payload = response.response as {
            txs: Transaction[]
            peerlist: unknown
        }

        if (response.result !== 200) {
            log.error(
                `[mergeMempools] Non-200 from ${peer.connection.string}: ${response.result} ${sanitizeForLog(JSON.stringify(response.response ?? null), 256)}`,
            )
            continue
        }

        // The peerlist contribution feeds the secretary's merge only, so it
        // is recorded independently of what happens to the transactions.
        await contributePeerlist(blockRef, peer.identity, payload?.peerlist)

        const rawTxs = payload?.txs
        if (!Array.isArray(rawTxs)) {
            log.error(
                `[mergeMempools] Non-array tx payload from ${peer.connection.string}, skipping`,
            )
            continue
        }

        // An honest peer's reply already fits one request (capMergeReply on
        // its side); a longer one only bounds the work it can push onto the
        // round.
        const txs = capMergeReply(rawTxs)
        if (txs.length < rawTxs.length) {
            log.warning(
                `[mergeMempools] Peer ${peer.connection.string} returned ${rawTxs.length} txs; ` +
                    `taking the first ${txs.length} for this round`,
            )
        }

        log.only(
            `[mergeMempools] Received ${txs.length} transactions from ${peer.connection.string}`,
        )

        for (const tx of txs) {
            if (tx && typeof tx.hash === "string" && tx.hash.length > 0 && !merged.has(tx.hash)) {
                merged.set(tx.hash, tx)
                sources.set(tx.hash, peer.identity)
            }
        }
    }

    if (merged.size === 0) {
        return
    }

    log.only(
        `[mergeMempools] Forwarding ${merged.size} unique txs to Mempool.receive`,
    )
    await Mempool.receive(Array.from(merged.values()), false, { replySources: sources })

    const end = Date.now()
    log.only(
        `[mergeMempools] Time taken: ${(end - now) / 1000}s with ${shard.length} peers`,
    )
}
