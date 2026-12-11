import { isForkActive } from "@/forks/forkGates"
import { calculateFeeBreakdown } from "@/libs/blockchain/routines/calculateCurrentGas"

/**
 * The `transaction_fee` a node-built transaction ships for block `height`:
 * the network's fee, in OS decimal strings once `osDenomination` applies
 * (the only form `canonicalTxAmounts` admits), else in DEM. The rpc share
 * goes where a client transaction's does at this stage (rpc_address null).
 */
export async function shippedNetworkFee(height: number): Promise<{
    network_fee: number | string
    rpc_fee: number | string
    additional_fee: number | string
    rpc_address: null
}> {
    const fee = await calculateFeeBreakdown(null)
    const os = isForkActive("osDenomination", height)
    const ship = (dem: number) => (os ? (BigInt(dem) * 1_000_000_000n).toString() : dem)
    return {
        network_fee: ship(fee.network_fee),
        rpc_fee: ship(fee.rpc_fee),
        additional_fee: ship(fee.additional_fee),
        rpc_address: null,
    }
}
