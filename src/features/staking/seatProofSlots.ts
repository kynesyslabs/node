import { IsNull, Not } from "typeorm"
import { Validators } from "@/model/entities/Validators"
import log from "src/utilities/logger"
import { whenSeatProofSlotUnknown } from "./provenProofSlots"
import { readRecordedProofSlot } from "./solanaProof"

/** How long after a seat without a slot the backfill runs, so one run covers a block's seats. */
const BACKFILL_DELAY_MS = 5_000
/** Longest wait between retries while a slot stays unread, e.g. through a Solana outage. */
const MAX_RETRY_DELAY_MS = 10 * 60_000

/**
 * Fill nft_proof_slot for seats that have none, reading each proof's slot
 * from two agreeing hosts. A seat is written by every node that applies its
 * block, most of which did not judge it and so do not know the slot; the
 * proof is recent then, so history still serves it. A row whose proof
 * changed meanwhile is left alone.
 *
 * @returns How many rows got a slot
 */
export async function backfillSeatProofSlots(): Promise<number> {
    return (await backfillRun()).filled
}

/** One backfill pass: the rows it filled and those whose slot it could not read. */
async function backfillRun(): Promise<{ filled: number; unread: number }> {
    // Loaded on demand: boot imports this module before the datasource is wanted
    const { default: Datasource } = await import("@/model/datasource")
    const repo = (await Datasource.getInstance()).getDataSource().getRepository(Validators)
    const rows = await repo.find({
        where: { nft_proof_tx: Not(IsNull()), nft_proof_slot: IsNull() },
        select: { address: true, nft_proof_tx: true },
    })
    let filled = 0
    let unread = 0
    for (const row of rows) {
        const proofTx = row.nft_proof_tx as string
        const slot = await readRecordedProofSlot(proofTx, { lane: "pool" })
        if (slot.status !== "valid") {
            log.warning(`[STAKING] proof slot of seat ${row.address} not read: ${slot.reason}`)
            unread++
            continue
        }
        const result = await repo.update(
            { address: row.address, nft_proof_tx: proofTx, nft_proof_slot: IsNull() },
            { nft_proof_slot: slot.slot },
        )
        filled += result.affected ?? 0
    }
    return { filled, unread }
}

let timer: ReturnType<typeof setTimeout> | null = null
let running: Promise<unknown> | null = null
let retryDelay = BACKFILL_DELAY_MS

/**
 * The wait before the next run after one that left `unread` slots unread, or
 * null when none is left: it doubles per run that leaves any, up to the cap,
 * so a provider outage is retried until history serves the proofs again.
 */
export function nextRetryDelay(unread: number, previous: number): number | null {
    if (unread === 0) return null
    return Math.min(previous * 2, MAX_RETRY_DELAY_MS)
}

function scheduleBackfill(delay = BACKFILL_DELAY_MS): void {
    if (timer !== null) return
    timer = setTimeout(() => {
        timer = null
        if (running !== null) {
            // A seat written during a run is picked up by the next one
            void running.finally(() => scheduleBackfill())
            return
        }
        running = backfillRun()
            .then(({ unread }) => unread, e => {
                log.warning(`[STAKING] proof slot backfill failed: ${e instanceof Error ? e.message : String(e)}`)
                return 1
            })
            .then(unread => {
                running = null
                const next = nextRetryDelay(unread, retryDelay)
                retryDelay = next ?? BACKFILL_DELAY_MS
                if (next !== null) scheduleBackfill(next)
            })
    }, delay)
    timer.unref?.()
}

/** Fill the slots missing now, in the background, and again after each seat taken without one. */
export function startSeatProofSlotBackfill(): void {
    whenSeatProofSlotUnknown(scheduleBackfill)
    scheduleBackfill()
}
