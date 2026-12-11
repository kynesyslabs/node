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

/**
 * Admission saw Nomis report a different score for this wallet than a signed
 * read carried: drop the wallet's cached reads so the next read is current.
 */
export function forgetNomisScore(chain: string, wallet: string): void {
    nomisScoreGate().forget(nomisWalletKeys(chain, wallet))
}

/** As forgetNomisScore, for an Ethos wallet (keyed by the wallet alone). */
export function forgetEthosScore(wallet: string): void {
    ethosScoreGate().forget(key => key === wallet)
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
