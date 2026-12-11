import type { NomisWalletScorePayload } from "./tools/nomis"
import type { EthosScorePayload } from "./tools/ethos"
import { ProviderFetchGate } from "./providerFetchGate"

let nomis: ProviderFetchGate<NomisWalletScorePayload> | null = null
let ethos: ProviderFetchGate<EthosScorePayload> | null = null

/** The node's gate in front of Nomis score lookups (this node's API key). */
export function nomisScoreGate(): ProviderFetchGate<NomisWalletScorePayload> {
    nomis ??= new ProviderFetchGate()
    return nomis
}

/** The node's gate in front of Ethos score lookups. */
export function ethosScoreGate(): ProviderFetchGate<EthosScorePayload> {
    ethos ??= new ProviderFetchGate()
    return ethos
}

/**
 * The cache key of a Nomis score read: everything the request to Nomis
 * carries, with the chain and wallet first so a wallet's reads share a prefix.
 */
export function nomisScoreKey(
    chain: string | undefined,
    wallet: string,
    opts: { scoreType?: number; nonce?: number; deadline?: number },
): string {
    return JSON.stringify([
        chain || "evm",
        wallet,
        opts.scoreType ?? null,
        opts.nonce ?? null,
        opts.deadline ?? null,
    ])
}

/** Matches the Nomis cache keys of `wallet` on `chain`, whatever the read's options. */
export function nomisWalletKeys(chain: string, wallet: string): (key: string) => boolean {
    const prefix = JSON.stringify([chain || "evm", wallet]).slice(0, -1) + ","
    return key => key.startsWith(prefix)
}

/** Drops both gates; tests start each case from empty ones. */
export function resetScoreFetchGates(): void {
    nomis = null
    ethos = null
}
