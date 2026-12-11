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

/** Drops both gates; tests start each case from empty ones. */
export function resetScoreFetchGates(): void {
    nomis = null
    ethos = null
}
