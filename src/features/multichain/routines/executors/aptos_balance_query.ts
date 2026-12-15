import type { IOperation } from "@kynesyslabs/demosdk/types"
import { ReadAbiBudget, XM_CONTRACT_READ_TIMEOUT_MS } from "../readAbiBudget"
import { handleAptosContractReadRest } from "./aptos_contract_read"

const ADDRESS = /^0x[0-9a-fA-F]{1,64}$/
const STRUCT = /^0x[0-9a-fA-F]{1,64}::[A-Za-z_]\w{0,254}::[A-Za-z_]\w{0,254}/
const PRIMITIVE = /^(?:bool|u8|u16|u32|u64|u128|u256|address|signer)/
/** Bounds on a coin type: LP and wrapped coins carry type arguments of their own. */
const COIN_TYPE_MAX_CHARS = 1024
const COIN_TYPE_MAX_DEPTH = 4
const COIN_TYPE_MAX_ARGS = 8

/** Where the type tag at `at` ends, or -1. Struct tags may carry type arguments, nested to `depth`. */
function typeTagEnd(s: string, at: number, depth: number, structOnly: boolean): number {
    const rest = s.slice(at)
    if (!structOnly) {
        if (rest.startsWith("vector<")) {
            if (depth >= COIN_TYPE_MAX_DEPTH) return -1
            const end = typeTagEnd(s, at + 7, depth + 1, false)
            return end !== -1 && s[end] === ">" ? end + 1 : -1
        }
        const primitive = PRIMITIVE.exec(rest)
        if (primitive && !/\w/.test(s[at + primitive[0].length] ?? "")) return at + primitive[0].length
    }
    const struct = STRUCT.exec(rest)
    if (!struct) return -1
    let end = at + struct[0].length
    if (s[end] !== "<") return end
    if (depth >= COIN_TYPE_MAX_DEPTH) return -1
    for (let args = 1; ; args++) {
        if (args > COIN_TYPE_MAX_ARGS) return -1
        end = typeTagEnd(s, s[end + 1] === " " ? end + 2 : end + 1, depth + 1, false)
        if (end === -1) return -1
        if (s[end] === ">") return end + 1
        if (s[end] !== ",") return -1
    }
}

/** Whether `coinType` is a Move struct tag, its type arguments within the bounds above. */
function isCoinType(coinType: string): boolean {
    return coinType.length <= COIN_TYPE_MAX_CHARS && typeTagEnd(coinType, 0, 0, true) === coinType.length
}

export default async function handleAptosBalanceQuery(
    operation: IOperation,
    budget = new ReadAbiBudget(),
    timeoutMs = XM_CONTRACT_READ_TIMEOUT_MS,
) {
    const { address, coinType } = operation.task?.params ?? {}
    if (typeof address !== "string" || !ADDRESS.test(address) ||
        typeof coinType !== "string" || !isCoinType(coinType)) {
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
