import { Connection } from "@solana/web3.js"

/** `spyOn` of bun:test or jest. */
type SpyOn = (
    target: Connection,
    method: "getMultipleParsedAccounts" | "getParsedTokenAccountsByOwner",
) => { mockImplementation(fn: never): { mockRestore(): void } }

/**
 * Make every endpoint report no associated account for a wallet and refuse
 * the by-owner index, so an owner read goes on to getTokenLargestAccounts,
 * which the calling test answers. Returns what undoes it.
 */
export function leaveOwnerReadToLargestAccounts(spyOn: unknown): () => void {
    const spy = spyOn as SpyOn
    const spies = [
        spy(Connection.prototype, "getMultipleParsedAccounts").mockImplementation(
            (async () => ({ context: { slot: 7 }, value: [null, null] })) as never,
        ),
        spy(Connection.prototype, "getParsedTokenAccountsByOwner").mockImplementation((async () => {
            throw new Error("not served")
        }) as never),
    ]
    return () => spies.forEach(s => s.mockRestore())
}
