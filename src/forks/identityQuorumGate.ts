import { isForkActive } from "./forkGates"

/** Whether the round that forges block `height` runs under `identityQuorum`. */
export function identityQuorumActive(height: number): boolean {
    return isForkActive("identityQuorum", height)
}
