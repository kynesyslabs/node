/**
 * Binding the balance edits a Work applies to the transfers it declares.
 *
 * The envelope check binds the payload's transfers to the signed intent; the
 * balance routine applies the edits. Edit regeneration compares the two only
 * after normalising amounts, which treats `1000` and `"1000"` alike, and at
 * apply only while `nonceEnforcement` is active. So the apply path checks the
 * pair itself: right after the attempt, one debit of the sender and one
 * credit of the recipient per transfer, each with the transfer's amount.
 */

type Edit = { type: string } & Record<string, unknown>

export interface DeclaredTransfer {
    to?: unknown
    amount?: unknown
}

function sameAmount(applied: unknown, declared: string): boolean {
    if (typeof applied === "string") return applied === declared
    if (typeof applied === "bigint") return applied.toString() === declared
    return false
}

function isBalance(edit: Edit | undefined, operation: "add" | "remove", account: string, amount: string): boolean {
    return (
        edit?.type === "balance" &&
        edit.operation === operation &&
        edit.isRollback !== true &&
        typeof edit.account === "string" &&
        edit.account.toLowerCase() === account.toLowerCase() &&
        sameAmount(edit.amount, amount)
    )
}

/**
 * Throws unless `edits` (in signed, forward order) carry each transfer as a
 * debit of `sender` followed by a credit of its recipient, directly after the
 * Work's attempt. The recipient is matched exactly: balances are keyed by the
 * string as written.
 */
export function assertTransfersApplied(
    edits: ReadonlyArray<Edit>,
    transfers: ReadonlyArray<DeclaredTransfer>,
    sender: string,
): void {
    const at = edits.findIndex(e => e.type === "work-attempt")
    if (at < 0) throw new Error("a Work transaction must carry its attempt")
    transfers.forEach((t, i) => {
        if (typeof t?.to !== "string" || typeof t.amount !== "string") {
            throw new Error(`transfer ${i} is not a recipient and an amount string`)
        }
        const debit = edits[at + 1 + 2 * i]
        const credit = edits[at + 2 + 2 * i]
        if (!isBalance(debit, "remove", sender, t.amount)) {
            throw new Error(`transfer ${i} is not applied as a debit of the sender for its amount`)
        }
        if (!isBalance(credit, "add", t.to, t.amount) || credit.account !== t.to) {
            throw new Error(`transfer ${i} is not applied as a credit of its recipient for its amount`)
        }
    })
}
