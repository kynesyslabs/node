/**
 * Token decimals per chain. A bridged amount is a whole number of token units;
 * each chain's raw amount is that number scaled by its own token's decimals,
 * so a route between tokens of different decimals moves the same value.
 */

const WHOLE_UNITS = /^[1-9]\d*$/
// Above this a decimals entry is a typo, not a token
const MAX_DECIMALS = 36

/** A decimals entry from configuration, or null when it is missing or not a sane count. */
export function decimalsFromConfig(value: unknown): bigint | null {
    return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= MAX_DECIMALS
        ? BigInt(value)
        : null
}

/**
 * The raw amount `amount` whole units are on a token with `decimals`. Only the
 * canonical spelling is accepted: "0100", " 100" or "0x64" would name the same
 * deposit under another bridge ID.
 */
export function rawAmount(amount: unknown, decimals: bigint): bigint {
    if (typeof amount !== "string" || !WHOLE_UNITS.test(amount)) {
        throw new Error("The token amount must be a whole number of units without sign, leading zeros or decimals")
    }
    return BigInt(amount) * 10n ** decimals
}

/** Why a tank on `chainKey` may not start with these decimals, or null. */
export function decimalsMismatch(chainKey: string, configured: bigint | null, onChain: bigint): string | null {
    if (configured === null) return `no token decimals configured for ${chainKey}`
    if (configured !== onChain) {
        return `the token on ${chainKey} has ${onChain} decimals, but ${configured} are configured`
    }
    return null
}
