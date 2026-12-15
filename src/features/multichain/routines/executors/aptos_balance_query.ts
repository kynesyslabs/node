import type { IOperation } from "@kynesyslabs/demosdk/types"
import { ReadAbiBudget, XM_CONTRACT_READ_TIMEOUT_MS } from "../readAbiBudget"
import { handleAptosContractReadRest } from "./aptos_contract_read"

const ADDRESS = /^0x[0-9a-fA-F]{1,64}$/
const COIN = /^0x[0-9a-fA-F]{1,64}::[A-Za-z_][A-Za-z_0-9]{0,254}::[A-Za-z_][A-Za-z_0-9]{0,254}$/

export default async function handleAptosBalanceQuery(
    operation: IOperation,
    budget = new ReadAbiBudget(),
    timeoutMs = XM_CONTRACT_READ_TIMEOUT_MS,
) {
    const { address, coinType } = operation.task?.params ?? {}
    if (typeof address !== "string" || !ADDRESS.test(address) ||
        typeof coinType !== "string" || !COIN.test(coinType)) {
        return { result: "error", error: "Invalid Aptos balance parameters" }
    }

    const reply = await handleAptosContractReadRest({
        ...operation,
        task: {
            type: "contract_read",
            signedPayloads: [],
            params: {
                moduleAddress: "0x1",
                moduleName: "coin",
                functionName: "balance",
                args: [address],
                typeArguments: [coinType],
            },
        },
    }, budget, timeoutMs)

    const values = reply.result
    if (reply.status !== "success" || !Array.isArray(values) || values.length !== 1 ||
        typeof values[0] !== "string" || !/^\d{1,20}$/.test(values[0]) ||
        BigInt(values[0]) > 0xffffffffffffffffn) {
        return { result: "error", error: "Aptos balance query failed" }
    }
    return { result: values[0], status: true }
}
