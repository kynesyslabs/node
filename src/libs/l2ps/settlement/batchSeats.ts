// The validator and the tip reader load on first use: block judgement imports
// this module, and their import graph would otherwise load with consensus.
import type { ParsedSettlement } from "./validation"

/** The L2PS nonce each signer holds in `l2psUid` at the tip. */
/** Every node orders keys alike, whatever its locale. */
function byCodeUnits(a: string, b: string): number {
    return a < b ? -1 : a > b ? 1 : 0
}

export type TipL2PSNonces = (signers: string[], l2psUid: string) => Promise<Map<string, bigint>>

export interface UnseatableBatches {
    /** Batches a transfer of which the tip already settled, with the reason: they can never apply. */
    settled: Map<string, string>
    /** Batches that repeat a transfer of an earlier batch in the order given: at most one of them can apply. */
    repeated: Set<string>
}

export async function tipL2PSNonces(signers: string[], l2psUid: string): Promise<Map<string, bigint>> {
    const { readTipAccounts } = await import("./tipState")
    const accounts = await readTipAccounts(signers, l2psUid)
    return new Map([...accounts].map(([key, account]) => [key, account.nonce]))
}

/**
 * The settlement batches of `ordered` (canonical order) that a block must not
 * seat: those whose transfers the tip already settled, and those that repeat
 * a transfer (subnet, signer, L2PS nonce) of an earlier batch. Copies of one
 * record share every transfer, so only the first of them is seated, and once
 * it settles the others are settled ones. A batch that does not parse is left
 * to apply, which refuses it.
 */
export async function unseatableBatches(
    ordered: readonly { hash: string; content?: unknown }[],
    readNonces: TipL2PSNonces = tipL2PSNonces,
): Promise<UnseatableBatches> {
    const { parseSettlement } = await import("./validation")
    const parsed = ordered.flatMap(tx => {
        const verdict = parseSettlement(tx as never)
        return verdict.ok ? [{ hash: tx.hash, settlement: verdict.value }] : []
    })
    const signersBySubnet = new Map<string, Set<string>>()
    for (const { settlement } of parsed) {
        const signers = signersBySubnet.get(settlement.l2psUid) ?? new Set<string>()
        for (const t of settlement.transfers) signers.add(t.signer)
        signersBySubnet.set(settlement.l2psUid, signers)
    }
    const tipNonces = new Map<string, Map<string, bigint>>()
    for (const [uid, signers] of [...signersBySubnet].sort(([a], [b]) => byCodeUnits(a, b))) {
        tipNonces.set(uid, await readNonces([...signers].sort(byCodeUnits), uid))
    }

    const settled = new Map<string, string>()
    const repeated = new Set<string>()
    const seen = new Set<string>()
    for (const { hash, settlement } of parsed) {
        const nonces = tipNonces.get(settlement.l2psUid) ?? new Map<string, bigint>()
        const refusal = await settledTransferRefusal(settlement, async () => nonces)
        if (refusal) {
            settled.set(hash, refusal)
            continue
        }
        const keys = settlement.transfers.map(t => `${settlement.l2psUid}\u0000${t.signer}\u0000${t.nonce}`)
        if (keys.some(key => seen.has(key))) {
            repeated.add(hash)
            continue
        }
        for (const key of keys) seen.add(key)
    }
    return { settled, repeated }
}

/** Why `settlement` can never apply because the tip already settled one of its transfers, or null. */
export async function settledTransferRefusal(
    settlement: ParsedSettlement,
    readNonces: TipL2PSNonces = tipL2PSNonces,
): Promise<string | null> {
    const signers = [...new Set(settlement.transfers.map(t => t.signer))].sort(byCodeUnits)
    const nonces = await readNonces(signers, settlement.l2psUid)
    const done = settlement.transfers.find(t => t.nonce <= (nonces.get(t.signer) ?? 0n))
    return done
        ? `transfer nonce ${done.nonce} of ${done.signer} is already settled in subnet ${settlement.l2psUid}`
        : null
}
