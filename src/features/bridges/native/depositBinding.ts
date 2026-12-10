/**
 * Pure checks that bind a native bridge operation to what its deposit proves
 * and to this node's configuration. A deposit is only trusted when its logs
 * come from the token and tank this node has configured, the operation was
 * compiled by a key this node trusts, and the amounts cannot be rewritten
 * into a second, equivalent operation.
 */

const DEPOSIT_TX_HASH = /^0x[0-9a-fA-F]{64}$/
const WHOLE_UNITS = /^[1-9]\d*$/
const DECIMAL_DIGITS = /^\d+$/

export interface BridgeBindingContext {
    /** The token contract configured on the source chain, or null. */
    configuredToken: string | null
    /** The tank contract configured on the source chain, or null. */
    configuredTank: string | null
    /** The token's decimals configured on the source chain, or null. */
    sourceDecimals: bigint | null
    /** The token's decimals configured on the destination chain, or null. */
    destinationDecimals: bigint | null
    /** Normalized public keys allowed to compile bridge operations. */
    trustedCompilerKeys: ReadonlySet<string>
    /** The sender of the transaction that carries the operation. */
    submitter: string
}

export function normalizeKey(key: unknown): string {
    if (typeof key !== "string") return ""
    return key.trim().toLowerCase().replace(/^0x/, "")
}

function sameAddress(a: unknown, b: unknown): boolean {
    return (
        typeof a === "string" &&
        typeof b === "string" &&
        a.length > 0 &&
        a.toLowerCase() === b.toLowerCase()
    )
}

function depositAmount(value: unknown): bigint | null {
    if (typeof value === "bigint") return value
    if (typeof value === "string" && DECIMAL_DIGITS.test(value)) {
        return BigInt(value)
    }
    return null
}

export function isDepositTxHash(value: unknown): value is string {
    return typeof value === "string" && DEPOSIT_TX_HASH.test(value)
}

/**
 * The key a deposit is spent under. The source chain is left out on purpose:
 * one deposit hash backs at most one payout, whatever chain label a later
 * operation puts on it.
 */
export function depositKey(depositTxHash: string): string {
    return depositTxHash.toLowerCase()
}

/**
 * Why `compiled` may not back a payout under `ctx`, or null when it is bound.
 * It refuses before any receipt is read, so a look-alike contract never gets
 * its logs examined.
 */
export function bridgeBindingRefusal(
    compiled: any,
    depositTxHash: unknown,
    ctx: BridgeBindingContext,
): string | null {
    const operation = compiled?.content?.operation
    const tankData = compiled?.content?.tankData
    if (!operation || !tankData) {
        return "the compiled operation carries no operation or tank data"
    }
    if (!isDepositTxHash(depositTxHash)) {
        return "the deposit transaction hash is not a 32-byte hex hash"
    }
    if (
        !ctx.configuredToken ||
        !sameAddress(operation.token?.address, ctx.configuredToken)
    ) {
        return `token address ${operation.token?.address} is not the ${operation.token?.name} contract configured on ${operation.from?.chain}`
    }
    if (
        !ctx.configuredTank ||
        !sameAddress(tankData.tankAddress, ctx.configuredTank)
    ) {
        return `tank address ${tankData.tankAddress} is not the tank configured on ${operation.from?.chain}`
    }
    const signer = normalizeKey(compiled.rpcPublicKey)
    if (!signer || !ctx.trustedCompilerKeys.has(signer)) {
        return "the compiled operation was not signed by a trusted bridge compiler"
    }
    const submitter = normalizeKey(ctx.submitter)
    if (!submitter || normalizeKey(operation.address) !== submitter) {
        return "the operation's address is not the sender of its transaction"
    }
    const amount = operation.token?.amount
    if (typeof amount !== "string" || !WHOLE_UNITS.test(amount)) {
        return "the token amount must be a whole number of units without sign, leading zeros or decimals"
    }
    if (ctx.sourceDecimals === null) {
        return `no ${operation.token?.name} decimals are configured on ${operation.from?.chain}`
    }
    if (ctx.destinationDecimals === null) {
        return `no ${operation.token?.name} decimals are configured on ${operation.to?.chain}`
    }
    // Each side is scaled by its own token's decimals, so a deposit on an
    // 18-decimal token pays the same value on a 6-decimal one
    const deposit = depositAmount(tankData.amountToDeposit)
    if (deposit === null || deposit !== BigInt(amount) * 10n ** ctx.sourceDecimals) {
        return "the amount to deposit is not the operation's token amount in the source token's units"
    }
    const pay = depositAmount(tankData.amountToPay)
    if (pay === null || pay !== BigInt(amount) * 10n ** ctx.destinationDecimals) {
        return "the amount to pay is not the operation's token amount in the destination token's units"
    }
    return null
}

/**
 * Splits bridge transactions, in their given order, into the first one per
 * deposit and the rest: a later one reusing a deposit, or one without a
 * deposit hash.
 */
export function firstPerDeposit<T>(
    txs: readonly T[],
    depositOf: (tx: T) => unknown,
): { first: T[]; refused: T[] } {
    const seen = new Set<string>()
    const first: T[] = []
    const refused: T[] = []
    for (const tx of txs) {
        const hash = depositOf(tx)
        if (!isDepositTxHash(hash)) {
            refused.push(tx)
            continue
        }
        const key = depositKey(hash)
        if (seen.has(key)) {
            refused.push(tx)
            continue
        }
        seen.add(key)
        first.push(tx)
    }
    return { first, refused }
}
