/* LICENSE

© 2026 by KyneSys Labs, licensed under CC BY-NC-ND 4.0

Full license text: https://creativecommons.org/licenses/by-nc-nd/4.0/legalcode
Human readable license: https://creativecommons.org/licenses/by-nc-nd/4.0/

KyneSys Labs: https://www.kynesys.xyz/

*/

import type { Transaction } from "@kynesyslabs/demosdk/types"
import { isForkActive } from "@/forks/forkGates"
import { forgeToHex } from "@/libs/crypto/forgeUtils"
import { getSharedState } from "@/utilities/sharedState"

const ACCOUNT = /^0x[0-9a-fA-F]{64}$/

/**
 * The account a transaction's fee is charged to, or null when it names none.
 * The confirm fee check, the fee edits apply derives and the edit check that
 * regenerates them all read it here, so they charge the same account.
 *
 * Under `feePayerBinding` it is the account whose nonce the transaction
 * spends: the account of the nonce edit the SDK builds for every transaction,
 * `from_ed25519_address` with a `0x` added when it is missing. The SDK's
 * GCRGeneration.generate adds that `0x` to every edit account it builds, and
 * the edit checks (editBinding at ingress, verifyGcrEditsMatch at apply)
 * regenerate the edits with it, so the nonce edit names exactly this string.
 * For an ed25519-signed transaction that is `from`; for a PQC-signed one it
 * is the account the amount is spent from, not the PQC key in `from`. Null
 * when it is not a 32-byte hex address: confirm and a full pool refuse the
 * transaction, and apply derives no fee edits for it, which the edit check
 * refuses.
 *
 * Before the fork it is `from`, as at every earlier height.
 *
 * The fork is read at the tip: the live tip at confirm, and at apply the tip
 * the block is applied on, the height the fee edits are derived at.
 */
export function feePayer(tx: Pick<Transaction, "content">): string | null {
    const content = tx.content
    if (!isForkActive("feePayerBinding", getSharedState.lastBlockNumber ?? 0)) {
        return typeof content.from === "string" ? content.from : forgeToHex(content.from as never)
    }
    const account = content.from_ed25519_address as unknown
    if (typeof account !== "string") return null
    const prefixed = account.startsWith("0x") ? account : "0x" + account
    return ACCOUNT.test(prefixed) ? prefixed : null
}
