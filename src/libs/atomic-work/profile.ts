import { byCodeUnit } from "@/libs/atomic-work/effectBoundary"

/**
 * What a profile tells the atomic engine.
 *
 * The engine executes Works; it does not know what a Work is for. A profile
 * supplies the fixed operation shape, the roles that shape refers to, the
 * domain tags its digests are computed under, and — where its receipt embeds
 * its own commitment — which fields to project out before committing to it.
 *
 * Keeping this a registry rather than a set of imports is what lets the
 * substrate stay free of any particular profile: adding one is registration,
 * and generic atomic support alone advertises no profile at all.
 */

export interface ExpectedOperation {
    operationId: string
    kinds: string[]
    dependsOn: string[]
    requiredRoles: string[]
}

/** What a Work transaction actually does, as the node will apply it. */
export interface WorkEffects {
    /** The payload's transfers, each debited from the submitter. */
    transfers: ReadonlyArray<{ to?: unknown; amount?: unknown }>
    /** The transaction's resource-slot edits. */
    slots: ReadonlyArray<Record<string, unknown>>
    /** The account the transaction is submitted (and debited) from. */
    submitter: string
}

export interface AtomicWorkProfile {
    /** The name an intent carries, matched verbatim. */
    name: string
    /** The one operation graph an intent under this profile may have. */
    operationGraph: ExpectedOperation[]
    /** Role names, in the order signatures are expected to cover them. */
    roles: readonly string[]
    /** Domain tags this profile's digests are separated by. */
    domains: {
        workId: string
        authorization: string
        operationReceipt: string
        workReceipt: string
    }
    /**
     * Remove the fields this profile's receipt would otherwise commit to
     * circularly. Called on a clone; mutate it in place.
     */
    projectReceiptCore?(core: Record<string, unknown>): void
    /**
     * Check that every operation carries the authorizations its roles
     * require, each bound to this Work and validly signed. Throws on the
     * first failure. A profile without it cannot have its Works executed:
     * effects nobody authorized are not the profile's to commit.
     */
    verifyAuthorizations?(
        intent: Record<string, unknown>,
        authorizations: Record<string, unknown>[],
        workId: string,
        verifySignature: (input: { signer: unknown; signedBytes: string; signature: string }) => boolean,
    ): void
    /**
     * Check that the account submitting the Work may be the one its
     * transfers are debited from. Throws otherwise. Transfers always debit
     * the submitter, so a profile that names who pays must name the
     * submitter, or the wrong party would pay without a word.
     */
    assertSubmitter?(intent: Record<string, unknown>, submitter: string): void
    /**
     * Check that the transfers and slot edits a Work carries are the ones
     * its signed operations describe: same recipient, same amount, same
     * slot key and conflict digest. Throws on the first mismatch. Counting
     * effects is not enough, because the node applies whatever the effects
     * say while the receipt reports the signed operation as committed. A
     * profile whose Works move funds or claim slots must have this hook.
     */
    assertEffects?(intent: Record<string, unknown>, effects: WorkEffects): void
}

const profiles = new Map<string, AtomicWorkProfile>()

export function registerAtomicWorkProfile(profile: AtomicWorkProfile): void {
    const existing = profiles.get(profile.name)
    if (existing && existing !== profile) {
        throw new Error(`atomic work profile '${profile.name}' is already registered`)
    }
    profiles.set(profile.name, profile)
}

export function atomicWorkProfile(name: string | undefined): AtomicWorkProfile | undefined {
    return name === undefined ? undefined : profiles.get(name)
}

/** Every registered profile name, for capability advertisement. */
export function registeredAtomicWorkProfiles(): string[] {
    return [...profiles.keys()].sort(byCodeUnit)
}

/** Test seam: drop registrations so a suite cannot leak into the next. */
export function clearAtomicWorkProfilesForTesting(): void {
    profiles.clear()
}
