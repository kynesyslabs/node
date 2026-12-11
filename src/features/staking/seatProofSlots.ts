import { IsNull, Not } from "typeorm"
import { Validators } from "@/model/entities/Validators"
import log from "src/utilities/logger"
import { whenSeatProofSlotUnknown } from "./provenProofSlots"
import { readRecordedProofSlot } from "./solanaProof"

/** How long after a seat without a slot the backfill runs, so one run covers a block's seats. */
const BACKFILL_DELAY_MS = 5_000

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
    // Loaded on demand: boot imports this module before the datasource is wanted
    const { default: Datasource } = await import("@/model/datasource")
    const repo = (await Datasource.getInstance()).getDataSource().getRepository(Validators)
    const rows = await repo.find({
        where: { nft_proof_tx: Not(IsNull()), nft_proof_slot: IsNull() },
        select: { address: true, nft_proof_tx: true },
    })
    let filled = 0
    for (const row of rows) {
        const proofTx = row.nft_proof_tx as string
        const slot = await readRecordedProofSlot(proofTx, { lane: "pool" })
        if (slot.status !== "valid") {
            log.warning(`[STAKING] proof slot of seat ${row.address} not read: ${slot.reason}`)
            continue
        }
        const result = await repo.update(
            { address: row.address, nft_proof_tx: proofTx, nft_proof_slot: IsNull() },
            { nft_proof_slot: slot.slot },
        )
        filled += result.affected ?? 0
    }
    return filled
}

let timer: ReturnType<typeof setTimeout> | null = null
let running: Promise<unknown> | null = null

function scheduleBackfill(): void {
    if (timer !== null) return
    timer = setTimeout(() => {
        timer = null
        if (running !== null) {
            // A seat written during a run is picked up by the next one
            void running.finally(scheduleBackfill)
            return
        }
        running = backfillSeatProofSlots()
            .catch(e => log.warning(`[STAKING] proof slot backfill failed: ${e instanceof Error ? e.message : String(e)}`))
            .finally(() => {
                running = null
            })
    }, BACKFILL_DELAY_MS)
    timer.unref?.()
}

/** Fill the slots missing now, in the background, and again after each seat taken without one. */
export function startSeatProofSlotBackfill(): void {
    whenSeatProofSlotUnknown(scheduleBackfill)
    scheduleBackfill()
}
