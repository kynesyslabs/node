import { In, IsNull, Not } from "typeorm"
import { Validators } from "@/model/entities/Validators"
import { seatHolderChallengeAtTip } from "@/forks/seatHolderChallengeGate"
import GCR from "@/libs/blockchain/gcr/gcr"
import Mempool from "@/libs/blockchain/mempool"
import { buildNodeSignedTx } from "@/libs/blockchain/routines/nodeSignedTx"
import { confirmTransaction } from "@/libs/blockchain/routines/validateTransaction"
import { submitValidatedTx } from "@/libs/network/txSubmission"
import { getSharedState } from "@/utilities/sharedState"
import log from "src/utilities/logger"
import { VALIDATOR_STATUS_ACTIVE, VALIDATOR_STATUS_UNSTAKING } from "./constants"
import { findChallengeEvidence, verifyCurrentOwner } from "./solanaProof"

/**
 * Every node reads, now and then, whether each seat's recorded wallet still
 * holds the seat's NFT, and files a `validatorChallenge` for a seat whose
 * NFT has left it. Ownership is read at admission only, so without this a
 * seat taken on wrong answers, or kept after its NFT was sold, stays until
 * someone notices and files a challenge by hand. The challenge is judged by
 * every node as one from anyone would be; this only saves the noticing.
 */

/** How often every seat's holding is read. */
export const SEAT_WATCH_INTERVAL_MS = 10 * 60_000

/**
 * Longest random wait before a challenge is filed, so the nodes that see
 * the same NFT gone do not all file at once: the first one's challenge is
 * in the pool by the time most others look again.
 */
export const SEAT_WATCH_FILE_JITTER_MS = 60_000

/** One watch pass: seats read, and challenges this node filed. */
export interface SeatWatchRun {
    checked: number
    filed: number
}

type SeatRow = Pick<Validators, "address" | "status" | "nft_mint" | "nft_owner" | "nft_proof_tx">

/** Read every seat's holding once and file a challenge for each seat whose NFT has left its wallet. */
export async function watchSeatsOnce(
    wait: (ms: number) => Promise<void> = ms => new Promise(resolve => setTimeout(resolve, ms)),
): Promise<SeatWatchRun> {
    const run: SeatWatchRun = { checked: 0, filed: 0 }
    // Without current-holder evidence a challenge needs the transfer's
    // signature, which this watch cannot find; a node behind the chain
    // would judge seats on a stale table.
    if (!seatHolderChallengeAtTip() || !getSharedState.syncStatus) return run
    const self = ownAddress()
    for (const seat of await seatedRows()) {
        if (seat.address === self) continue
        run.checked++
        // One seat whose reads fail waits for the next pass; the rest are still judged
        try {
            const held = await verifyCurrentOwner(seat.nft_mint as string, seat.nft_owner as string, { lane: "pool" })
            // Split or unanswered reads wait for the next pass.
            if (held.status !== "invalid") continue
            if (await fileChallenge(seat, wait)) run.filed++
        } catch (e) {
            log.warning(`[seatWatch] seat ${seat.address} not judged this pass: ${e instanceof Error ? e.message : String(e)}`)
        }
    }
    return run
}

async function seatedRows(): Promise<SeatRow[]> {
    // Loaded on demand: boot imports this module before the datasource is wanted
    const { default: Datasource } = await import("@/model/datasource")
    const repo = (await Datasource.getInstance()).getDataSource().getRepository(Validators)
    return repo.find({
        where: {
            status: In([VALIDATOR_STATUS_ACTIVE, VALIDATOR_STATUS_UNSTAKING]),
            nft_mint: Not(IsNull()),
            nft_owner: Not(IsNull()),
            nft_proof_tx: Not(IsNull()),
        },
        select: { address: true, status: true, nft_mint: true, nft_owner: true, nft_proof_tx: true },
    })
}

function ownAddress(): string | null {
    const publicKey = getSharedState.keypair?.publicKey
    if (!(publicKey instanceof Uint8Array)) return null
    return "0x" + Buffer.from(publicKey).toString("hex")
}

/** File a challenge against `seat` unless the seat changed or one is already pending. */
async function fileChallenge(seat: SeatRow, wait: (ms: number) => Promise<void>): Promise<boolean> {
    const address = (seat.address as string).toLowerCase()
    const evidenceTx = await findChallengeEvidence(seat.nft_mint as string)
    if (evidenceTx === null) {
        log.warning(`[STAKING] seat ${address}: NFT ${seat.nft_mint} left its wallet, but no host names its holder`)
        return false
    }
    await wait(Math.floor(Math.random() * SEAT_WATCH_FILE_JITTER_MS))
    const now = await GCR.getGCRValidatorStatus(address)
    const unchanged =
        now !== null &&
        (now.status === VALIDATOR_STATUS_ACTIVE || now.status === VALIDATOR_STATUS_UNSTAKING) &&
        now.nft_proof_tx === seat.nft_proof_tx
    if (!unchanged || (await Mempool.hasPendingChallenge(address))) return false
    const tx = await buildNodeSignedTx({
        type: "validatorChallenge",
        to: address,
        payload: () => ({ validator: address, evidenceTx, proofTx: seat.nft_proof_tx }),
    })
    const validity = await confirmTransaction(tx as never, tx.content.from as string)
    if (!validity.data.valid) {
        log.warning(`[STAKING] challenge against seat ${address} not filed: ${validity.data.message}`)
        return false
    }
    const submitted = await submitValidatedTx(validity)
    if (!submitted.ok) {
        log.warning(`[STAKING] challenge against seat ${address} refused by the pool: ${submitted.error}`)
        return false
    }
    log.info(`[STAKING] challenge ${tx.hash} filed against seat ${address}: NFT ${seat.nft_mint} left ${seat.nft_owner}`)
    return true
}

let timer: ReturnType<typeof setTimeout> | null = null

function schedule(delay: number): void {
    timer = setTimeout(() => {
        void watchSeatsOnce()
            .then(
                run => {
                    if (run.filed > 0) log.info(`[STAKING] seat watch read ${run.checked} seat(s), filed ${run.filed} challenge(s)`)
                },
                e => log.warning(`[STAKING] seat watch failed: ${e instanceof Error ? e.message : String(e)}`),
            )
            .finally(() => schedule(SEAT_WATCH_INTERVAL_MS))
    }, delay)
    timer.unref?.()
}

/** Start the watch; the first pass comes at a random point of the first interval, so nodes do not read together. */
export function startSeatWatch(): void {
    if (timer !== null) return
    schedule(Math.floor(Math.random() * SEAT_WATCH_INTERVAL_MS))
}
