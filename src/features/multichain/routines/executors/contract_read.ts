import type { IOperation } from "@kynesyslabs/demosdk/types"
import { Interface, type FunctionFragment, type ParamType } from "ethers"
import { EVM } from "@kynesyslabs/demosdk/xm-localsdk"
import { configuredEvmUrl } from "./rpcUrl"
import { handleAptosContractReadRest } from "./aptos_contract_read"
import log from "@/utilities/logger"
import { logField } from "../errorKind"
import { readReplyRefusal } from "./abiDecodeCost"

type EvmReadCall =
    | { ok: true; fragment: FunctionFragment; args: unknown[] }
    | { ok: false; error: string }

function readArgs(raw: unknown): unknown[] | null {
    if (raw === undefined || raw === null || raw === "") return []
    let value = raw
    if (typeof raw === "string") {
        try {
            value = JSON.parse(raw)
        } catch {
            return null
        }
    }
    if (Array.isArray(value)) return value
    if (value !== null && typeof value === "object") return Object.values(value)
    return null
}

/**
 * Most 32-byte words a read's inputs or outputs may take in their static
 * layout, and how deep their arrays and tuples may nest. The caller writes the
 * ABI, and a fixed-size array type alone (uint256[10000000]) makes ethers
 * build one decoder per element, on this thread, before any byte is read.
 * 1,024 words is the largest static reply that decodes within
 * MAX_READ_DECODE_COST.
 */
export const MAX_READ_ABI_WORDS = 1024
export const MAX_READ_ABI_DEPTH = 8

/**
 * Words `type` takes in its static layout, counting each zero-size component
 * as one word. A dynamic array counts its offset and one element (its length
 * comes from the reply, which must then hold the elements). Infinity past
 * the depth.
 */
function abiWords(type: ParamType, depth = 0): number {
    if (depth > MAX_READ_ABI_DEPTH) return Infinity
    if (type.isArray()) {
        const child = abiWords(type.arrayChildren, depth + 1)
        return type.arrayLength < 0
            ? 1 + child
            : Math.max(1, type.arrayLength) * child
    }
    if (type.isTuple()) {
        // An empty tuple counts as a word: ethers still builds a decoder for it
        let words = 0
        for (const component of type.components) {
            words += abiWords(component, depth + 1)
            if (words > MAX_READ_ABI_WORDS) return words
        }
        return Math.max(1, words)
    }
    return 1
}

function abiListWords(types: readonly ParamType[]): number {
    let words = 0
    for (const type of types) {
        words += abiWords(type)
        if (words > MAX_READ_ABI_WORDS) return words
    }
    return words
}

/**
 * The view or pure ABI function a read names and its arguments, or why the
 * read is refused. The caller supplies the ABI, so the method is looked up in
 * it rather than on the contract object, whose own members (connect, runner,
 * getAddress, ...) would otherwise answer to the same name.
 */
export function evmReadCall(params: unknown): EvmReadCall {
    if (params === null || typeof params !== "object") {
        return { ok: false, error: "Missing contract read params" }
    }
    const p = params as Record<string, unknown>
    if (!p.address) return { ok: false, error: "Missing contract address" }
    if (!p.abi) return { ok: false, error: "Missing contract ABI" }
    if (typeof p.method !== "string" || p.method === "") {
        return { ok: false, error: "Missing contract method" }
    }

    let fragment: FunctionFragment | null
    try {
        fragment = new Interface(p.abi as string).getFunction(p.method)
    } catch (e) {
        return {
            ok: false,
            error: `Invalid contract ABI or ambiguous method: ${
                e instanceof Error ? e.message : String(e)
            }`,
        }
    }
    if (!fragment) {
        return { ok: false, error: `Method ${p.method} is not in the ABI` }
    }
    if (!fragment.constant) {
        return {
            ok: false,
            error: `Method ${p.method} is not a view or pure function`,
        }
    }

    if (
        abiListWords(fragment.inputs) > MAX_READ_ABI_WORDS ||
        abiListWords(fragment.outputs) > MAX_READ_ABI_WORDS
    ) {
        return {
            ok: false,
            error: `Method ${p.method} declares inputs or outputs over ${MAX_READ_ABI_WORDS} words or nested over ${MAX_READ_ABI_DEPTH} levels`,
        }
    }

    const args = readArgs(p.params)
    if (!args) {
        return {
            ok: false,
            error: "Invalid contract method params: expected a JSON list or object",
        }
    }
    return { ok: true, fragment, args }
}

/**
 * An EVM read uses only the node's configured RPC for the chain, on a
 * connection of its own: the SDK's per-chain instance, which pay and
 * contract_write broadcast through, is never created or replaced here.
 */
async function handleEvmContractRead(operation: IOperation, chainID: number) {
    const call = evmReadCall(operation.task?.params)
    if (call.ok === false) return { result: "error", error: call.error }

    const providerUrl = configuredEvmUrl(operation.chain, operation.subchain)
    if (!providerUrl) {
        return {
            result: "error",
            error: `RPC URL not found for ${operation.chain}.${operation.subchain}`,
        }
    }
    const params = operation.task.params
    const evmInstance = new EVM(providerUrl, chainID)
    try {
        await evmInstance.connect()
        const contractInstance = await evmInstance.getContractInstance(
            params.address,
            params.abi,
        )
        const method = contractInstance.getFunction(call.fragment.format())
        const raw: string = await evmInstance.provider.call(
            await method.populateTransaction(...call.args),
        )
        // An address with no code answers 0x; nothing is there to decode
        if (raw === "0x" && call.fragment.outputs.length > 0) {
            return {
                result: "error",
                error: "The call returned no data (is there a contract at this address?)",
            }
        }
        // The reply comes from a contract the caller chose, and is decoded on
        // this thread: its size and its decode cost are bounded first.
        const refusal = readReplyRefusal(call.fragment.outputs, raw)
        if (refusal) return { result: "error", error: refusal }
        const decoded = contractInstance.interface.decodeFunctionResult(
            call.fragment,
            raw,
        )
        // As the ethers contract call answers: one output alone, else all of them
        const result = decoded.length === 1 ? decoded[0] : decoded
        log.debug("result from EVM read call received")
        return {
            result: result,
            status: true,
        }
    } finally {
        evmInstance.provider?.destroy?.()
    }
}

/** Reads a contract on an EVM chain or on Aptos. */
export default async function handleContractRead(
    operation: IOperation,
    chainID: number,
) {
    log.debug(
        `[XM Method] Read contract on ${logField(operation.chain)}.${logField(operation.subchain)}`,
    )
    if (operation.is_evm) {
        return await handleEvmContractRead(operation, chainID)
    }
    if (operation.chain === "aptos") {
        return await handleAptosContractReadRest(operation)
    }
    return {
        result: "error",
        error: `Not implemented yet: contract_read on ${operation.chain} chain`,
    }
}
