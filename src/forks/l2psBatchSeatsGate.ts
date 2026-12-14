import { isForkActive } from "./forkGates"

/**
 * Whether block `height` charges a settlement batch the L1 fee it ships and
 * seats only batches that can settle. Judged by the block's own height, at
 * forging, list validation and apply alike.
 */
export function l2psBatchSeatsActive(height: number): boolean {
    return isForkActive("l2psBatchSeats", height)
}
