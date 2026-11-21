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
 * can. A provider qualifies only while block application verifies, by
 * itself, every link it can store for that provider, so the linked identity
 * a commitment is bound to was proven to this chain, not only stated by its
 * sender:
 *
 * - telegram, web2 path: apply checks the bot's and the user's signatures,
 *   and under `telegramSenderBinding` that the attestation names the sender;
 * - github, discord, twitter, web2 path: apply checks only that the proof
 *   matches the hash sent with it, so they qualify only under
 *   `keylessWeb2Identity`, which closes that path for them;
 * - TLSNotary path (all four): apply verifies the notarized presentation
 *   under `tlsnVerified`; before it, `tlsnProofEnforcement` refuses the
 *   unverified claim.
 *
 * Domain links and any other name never qualify. The rule reads the forks,
 * not how each stored link was made: a link stored before these forks
 * applied counts as it is.
 */
export function zkEnrollmentProviderRefusal(
    provider: string,
    height = getSharedState.lastBlockNumber ?? 0,
): string | null {
    const active = (name: ForkName) => isForkActive(name, height)
    const tlsnChecked = active("tlsnVerified") || active("tlsnProofEnforcement")
    const checked =
        provider === "telegram"
            ? tlsnChecked && active("telegramSenderBinding")
            : KEYED_WEB2_CONTEXTS.has(provider) && tlsnChecked && active("keylessWeb2Identity")
    if (checked) return null
    return (
        `${provider} links are not verified when a block applies them on this network, ` +
        "so they cannot back an identity commitment"
    )
}
