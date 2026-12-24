/**
 * Slots for running height probes. Each probe fetches and verifies whole
 * blocks, and the peers that trigger them cost nothing to add, so probes are
 * bounded node-wide, and peers outside the validator set share a few slots,
 * one per address, so they cannot crowd out the validators' probes.
 * Validators are not bound per address: several may run on one host.
 */

/** Probes running at once on this node. */
export const HEIGHT_PROBES_MAX = 4
/** Of those, probes of peers outside the validator set. */
export const HEIGHT_PROBES_UNSTAKED_MAX = 2
/** Probes of peers outside the validator set at one address (an IPv6 /64 counts as one). */
export const HEIGHT_PROBES_UNSTAKED_PER_ADDRESS = 1

export interface ProbeSlot {
    release(): void
}

let running = 0
let unstaked = 0
const unstakedAt = new Map<string, number>()

/** A slot for a probe of a peer at `address`, or null when none is free. */
export function takeProbeSlot(address: string, staked: boolean): ProbeSlot | null {
    if (running >= HEIGHT_PROBES_MAX) return null
    if (!staked) {
        if (unstaked >= HEIGHT_PROBES_UNSTAKED_MAX) return null
        if ((unstakedAt.get(address) ?? 0) >= HEIGHT_PROBES_UNSTAKED_PER_ADDRESS) return null
        unstaked++
        unstakedAt.set(address, (unstakedAt.get(address) ?? 0) + 1)
    }
    running++
    let released = false
    return {
        release() {
            if (released) return
            released = true
            running--
            if (staked) return
            unstaked--
            const left = (unstakedAt.get(address) ?? 1) - 1
            if (left > 0) unstakedAt.set(address, left)
            else unstakedAt.delete(address)
        },
    }
}

export function resetProbeSlots(): void {
    running = 0
    unstaked = 0
    unstakedAt.clear()
}
