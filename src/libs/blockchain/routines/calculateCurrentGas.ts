import { getSharedState } from "src/utilities/sharedState"

import Chain from "../chain"
import GCR from "../gcr/gcr"

/**
 * Split fee breakdown returned by {@link calculateFeeBreakdown}.
 *
 * DEM-665: post-fork the fee-distribution logic in
 * `gcr_routines/feeDistribution.ts` reads each component separately so it
 * can route the burn / treasury / rpc-operator shares per the genesis
 * distribution rules (50/50, 25/75, 25/50/25 by default; governable from
 * day 1 via NetworkParameters in P13).
 *
 * `additional_fee` is reserved for future dApp-paid fees — the SDK type
 * already carries it but the post-fork distribution sets it to 0 until a
 * concrete dApp fee path lands.
 */
export interface FeeBreakdown {
    /** Network share — paid by sender; routed burn% / treasury%. */
    network_fee: number
    /** RPC operator share — paid by sender; routed 100% to rpc_address. */
    rpc_fee: number
    /** dApp-paid extras share — reserved; routed burn% / treasury%. */
    additional_fee: number
    /** Sum of all components — what a sender's balance is checked against. */
    total: number
}

/**
 * Future congestion-pricing seam.
 *
 * Returns 1 today — total tx cost is purely the flat fee. The legacy
 * implementation read `GCR.getGCRLastBlockBaseGas()` and the inter-block
 * timestamp drift to scale gas above the flat fee when blocks ran slow.
 * Wired through here so re-enabling it later is a one-function change.
 */
async function dynamicSurgeMultiplier(): Promise<number> {
    // Reference reads, kept so the surrounding wiring (lastBlockNumber +
    // base gas) doesn't break at runtime if a downstream consumer still
    // expects them. Replace with the real `1 + (drift / blockTime)` math
    // once we re-enable surge pricing.
    void Chain
    void GCR
    return 1
}

/**
 * Calculate per-component fees for a transaction.
 *
 * Reads the flat component prices from shared state (mirrored by
 * `loadNetworkParameters` from the active NetworkUpgrade row or env-resolved
 * defaults, see `src/utilities/sharedState.ts`):
 *   - `networkFee`: the network component, in DEM per transaction
 *   - `rpcFee`: the RPC-operator component, in DEM per transaction
 *   - `additionalFee`: 0 today, reserved for a dApp-paid component
 *
 * Each is multiplied by the surge factor, which is 1 while surge pricing is
 * off; the payload's size does not enter. Under `gasFeeSeparation` this is
 * the whole fee of a native send (1 + 1 = 2 DEM at the genesis values). The
 * deprecated `burnFee` scalar is not charged: the burned share comes out of
 * the network fee through the distribution percentages.
 */
export async function calculateFeeBreakdown(
    payload: unknown,
): Promise<FeeBreakdown> {
    const surge = await dynamicSurgeMultiplier()

    // Flat-fee era: the payload's size does not multiply in, so the payload
    // is not walked; sizing an arbitrary client object costs time on every
    // fee quote. When surge pricing comes back, size it here.
    const network_fee = getSharedState.networkFee * surge
    const rpc_fee = getSharedState.rpcFee * surge
    // DEM-665 (PR #817 Greptile P1): read additional_fee from shared
    // state so governance changes via NetworkParameters actually take
    // effect on the collection path. Defaults to 0 (matches the
    // hardcoded fallback); raising it via a governance proposal that
    // passes safetyBounds will start charging it on the next tx.
    const additional_fee = getSharedState.additionalFee * surge

    return {
        network_fee,
        rpc_fee,
        additional_fee,
        total: network_fee + rpc_fee + additional_fee,
    }
}

/**
 * The pre-fork lump-sum fee: networkFee + rpcFee + burnFee, times the surge
 * factor (1 while surge pricing is off). It is flat per transaction; the
 * payload's size does not enter.
 *
 * Only chains that have not activated `gasFeeSeparation` charge this total.
 * Under the fork a native send pays {@link calculateFeeBreakdown} (network
 * and RPC components, no burn line), so it is kept here for pre-fork callers
 * (`determineGasForOperation`, `txToGCROperation`) and for replaying blocks
 * applied before the fork.
 */
async function calculateComposedGas(): Promise<number> {
    const flatFee =
        getSharedState.networkFee +
        getSharedState.rpcFee +
        getSharedState.burnFee
    const surge = await dynamicSurgeMultiplier()
    return flatFee * surge
}

/**
 * Legacy total-fee entry point.
 *
 * @deprecated DEM-665: post-fork callers use
 * {@link calculateFeeBreakdown} so the per-component shares are visible
 * to the fee-distribution edit generator. This default export remains for
 * pre-fork compatibility with `determineGasForOperation`,
 * `txToGCROperation`, and the dead-code `defineGas` path — it returns
 * the legacy three-scalar sum (networkFee + rpcFee + burnFee, scaled by
 * surge), not the new breakdown total. Once burnFee is removed (P8/P13)
 * this function can simply forward to `calculateFeeBreakdown(payload).total`.
 */
export default async function calculateCurrentGas(
    payload: unknown,
): Promise<number> {
    // Flat-fee era: the payload's size does not affect the cost, so the
    // payload is not walked (see calculateFeeBreakdown).
    return calculateComposedGas()
}
