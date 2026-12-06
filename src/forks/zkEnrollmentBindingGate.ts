import { getSharedState } from "@/utilities/sharedState"
import type { ForkName } from "./forkConfig"
import { isForkActive } from "./forkGates"
import { KEYED_WEB2_CONTEXTS } from "./keylessWeb2IdentityGate"

/**
 * Whether `zkEnrollmentBinding` binds. Judged at the tip at admission and at
 * apply alike, as the other identity forks are, so a commitment admitted
 * against the tip is judged by the same rule when the block on that tip
 * applies it.
 */
export function zkEnrollmentBindingActive(height = getSharedState.lastBlockNumber ?? 0): boolean {
    return isForkActive("zkEnrollmentBinding", height)
}

/**
 * Why a commitment cannot name `provider` under the fork, or null when it
 * can. Each provider needs its forks active at `height`:
 *
 * - telegram qualifies under `telegramSenderBinding` and `tlsnVerified` (or
 *   `tlsnProofEnforcement`);
 * - github, discord and twitter qualify under `keylessWeb2Identity` and
 *   `tlsnVerified` (or `tlsnProofEnforcement`).
 *
 * Domain links and any other name never qualify. Every provider also needs
 * `editBinding`, and `l2psSettlement` or `l2psGate`. The rule reads the
 * forks, not how each stored link was made: a link stored before these forks
 * applied counts as it is, except a link whose id came over at genesis, which
 * the enrolment check judges (zkEnrollmentFor).
 */
export function zkEnrollmentProviderRefusal(
    provider: string,
    height = getSharedState.lastBlockNumber ?? 0,
): string | null {
    const active = (name: ForkName) => isForkActive(name, height)
    if (!active("editBinding") || !(active("l2psSettlement") || active("l2psGate"))) {
        return "Identity commitment enrolment needs account binding"
    }
    const tlsnChecked = active("tlsnVerified") || active("tlsnProofEnforcement")
    const checked =
        provider === "telegram"
            ? tlsnChecked && active("telegramSenderBinding")
            : KEYED_WEB2_CONTEXTS.has(provider) && tlsnChecked && active("keylessWeb2Identity")
    if (checked) return null
    return `${provider} identities cannot back an identity commitment on this network`
}
