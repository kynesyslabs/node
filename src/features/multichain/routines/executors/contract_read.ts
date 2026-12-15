import { parseBoundedJson } from "src/libs/network/boundedJson"
import axios, { AxiosError } from "axios"
import { MAX_READ_ABI_FRAGMENTS, READ_HTTP_OPTIONS, ReadAbiBudget, ReadAbiBudgetError, XM_CONTRACT_READ_TIMEOUT_MS, plainReplyBytes, withTimeout } from "../readAbiBudget"
import type { IOperation } from "@kynesyslabs/demosdk/types"
import { FetchRequest, FunctionFragment, Interface, JsonRpcProvider, Network, type FetchCancelSignal, type FetchGetUrlFunc, type ParamType } from "ethers"
import { EVM } from "@kynesyslabs/demosdk/xm-localsdk"
import { configuredEvmUrl } from "./rpcUrl"
import { handleAptosContractReadRest } from "./aptos_contract_read"
import log from "@/utilities/logger"
import errorKind, { boundErrorMessage, logField } from "../errorKind"
import { readReplyRefusal } from "./abiDecodeCost"
import { isReplyTooLarge } from "src/libs/peer/peerReplyLimit"

export const EVM_READ_MAX_HTTP_BYTES = 256 * 1024

type EvmReadCall =
    | { ok: true; fragment: FunctionFragment; args: unknown[] }
    | { ok: false; error: string }

const MAX_ARGUMENT_BYTES = 16 * 1024
const MAX_ARGUMENT_WIDTH = 256

function readArgs(raw: unknown, budget: ReadAbiBudget): unknown[] | null {
    if (raw === undefined || raw === null || raw === "") return []
    const maxDepth = MAX_READ_ABI_DEPTH + 2
    const charge = (text: string) => {
        budget.chargeBytes(text)
        if (Buffer.byteLength(text) > MAX_ARGUMENT_BYTES) budget.exhaust("Read arguments too large")
        return text
    }
    const value = typeof raw === "string"
        ? parseBoundedJson(charge(raw), { maxDepth, maxContainers: 256 })
        : raw
    if (value === null || typeof value !== "object") return null

    let containers = 0
    function visit(item: unknown, depth: number): void {
        if (item === null || typeof item !== "object") return
        if (depth > maxDepth || ++containers > 256) budget.exhaust("Read arguments too complex")
        const children = Array.isArray(item) ? item : Object.values(item)
        if (children.length > MAX_ARGUMENT_WIDTH || children.length > budget.argumentElements) {
            budget.exhaust("Too many read arguments")
        }
        budget.argumentElements -= children.length
        for (const child of children) visit(child, depth + 1)
    }
    visit(value, 1)
    if (typeof raw !== "string") charge(JSON.stringify(value))
    return Array.isArray(value) ? value : Object.values(value)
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

const MAX_FRAGMENT_BYTES = 4096

function checkDepth(depth: number): void {
    if (depth > MAX_READ_ABI_DEPTH) {
        throw new Error(`ABI nested over ${MAX_READ_ABI_DEPTH} levels`)
    }
}

// Count list starts, separators and array dimensions across overloads.
// Even shallow, byte-bounded lists can otherwise contain thousands of types.
function textStructure(text: string, depth = 0, isFunction = false): number {
    const stack: string[] = []
    let count = 0
    let dimensions = 0
    for (const char of text) {
        if (char === "(" || char === "[") {
            stack.push(char)
            // Input and return lists count toward structure, but only their types nest.
            const outerList = isFunction && stack[0] === "(" ? 1 : 0
            checkDepth(depth + stack.length - outerList)
            if (char === "[") checkDepth(depth + ++dimensions)
            count++
        } else if (char === ")" || char === "]") {
            if (stack.pop() !== (char === ")" ? "(" : "[")) {
                throw new Error("Unbalanced ABI fragment")
            }
        } else if (char === ",") {
            count++
        }
        if (char === "," || char === "(" || char === ")") dimensions = 0
    }
    if (stack.length) throw new Error("Unbalanced ABI fragment")
    return count
}

function parameterStructure(params: unknown, depth = 0): number {
    if (!Array.isArray(params)) return 0
    checkDepth(depth)
    let count = params.length
    for (const param of params) {
        if (typeof param === "string") {
            count += textStructure(param, depth)
        } else if (param && typeof param === "object") {
            if (typeof param.type === "string") {
                count += textStructure(param.type, depth)
            }
            count += parameterStructure(param.components, depth + 1)
        }
    }
    return count
}

// Count the entire supplied ABI before selecting the requested overloads.
function boundedReadFunction(
    abi: unknown,
    method: string,
    budget: ReadAbiBudget,
): FunctionFragment | null {
    if (!budget.fragments) budget.exhaust("No ABI fragments left in transaction")
    const entries = typeof abi === "string" ? JSON.parse(budget.chargeBytes(abi)) : abi
    if (!Array.isArray(entries)) throw new Error("Expected an ABI array")
    if (entries.length > budget.fragments) {
        budget.exhaust(`ABI exceeds ${MAX_READ_ABI_FRAGMENTS} fragments per transaction`)
    }
    if (typeof abi !== "string") budget.chargeBytes(JSON.stringify(entries))
    budget.fragments -= entries.length

    const selector = /^0x[0-9a-fA-F]{8}$/.test(method)
    const name = method.split("(", 1)[0].trim().replace(/^function\s+/, "")
    const matches = []
    for (const entry of entries) {
        if (typeof entry !== "string" && entry?.type !== "function") continue
        const candidate = typeof entry === "string"
            ? /^\s*function\s+([a-zA-Z_$][\w$]*)\s*\(/.exec(entry)?.[1]
            : entry.name
        if (!candidate || (!selector && candidate !== name)) continue
        const text = typeof entry === "string" ? entry : JSON.stringify(entry)
        if (Buffer.byteLength(text) > MAX_FRAGMENT_BYTES) {
            throw new Error(`ABI fragment exceeds ${MAX_FRAGMENT_BYTES} bytes`)
        }
        const cost = typeof entry === "string"
            ? textStructure(entry, 0, true)
            : parameterStructure(entry.inputs) + parameterStructure(entry.outputs)
        budget.chargeStructure(cost)
        if (selector) {
            let fragment: FunctionFragment
            try {
                fragment = FunctionFragment.from(entry)
            } catch {
                // Interface also skips malformed entries.
                continue
            }
            if (fragment.selector === method.toLowerCase()) return fragment
        } else {
            matches.push(entry)
        }
    }
    if (!matches.length) return null
    // ethers also parses the lookup key when it is a full signature.
    if (method.includes("(")) {
        if (Buffer.byteLength(method) > MAX_FRAGMENT_BYTES) {
            throw new Error(`ABI method exceeds ${MAX_FRAGMENT_BYTES} bytes`)
        }
        budget.chargeBytes(method)
        budget.chargeStructure(textStructure(method, 0, true))
    }
    return new Interface(matches).getFunction(method)
}

/**
 * The view or pure ABI function a read names and its arguments, or why the
 * read is refused. The caller supplies the ABI, so the method is looked up in
 * it rather than on the contract object, whose own members (connect, runner,
 * getAddress, ...) would otherwise answer to the same name.
 */
export function evmReadCall(params: unknown, budget = new ReadAbiBudget()): EvmReadCall {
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
        fragment = boundedReadFunction(p.abi, p.method, budget)
    } catch (e) {
        if (e instanceof ReadAbiBudgetError) return { ok: false, error: e.message }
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

    let args: unknown[] | null
    try {
        args = readArgs(p.params, budget)
    } catch (e) {
        if (e instanceof ReadAbiBudgetError) return { ok: false, error: e.message }
        args = null
    }
    if (!args) {
        return {
            ok: false,
            error: "Invalid contract method params: expected a JSON list or object",
        }
    }
    return { ok: true, fragment, args }
}

/**
 * The only fetcher of an EVM read's provider. It follows no redirect; every reply
 * it receives, whatever its HTTP status, is charged to the transaction's reply
 * budget before ethers parses it; every request still open when the read ends is aborted.
 */
function boundedGetUrl(maxBytes: number, timeoutMs: number, budget: ReadAbiBudget, done: AbortSignal): FetchGetUrlFunc {
    return async (req: FetchRequest, signal?: FetchCancelSignal) => {
        if (signal?.cancelled || done.aborted) throw Object.assign(new Error("request cancelled"), { code: "CANCELLED" })
        const { protocol } = new URL(req.url)
        if (protocol !== "http:" && protocol !== "https:") {
            throw Object.assign(new Error(`Unsupported EVM RPC protocol: ${protocol}`), { code: "UNSUPPORTED_OPERATION" })
        }
        const limitMs = Math.min(req.timeout || timeoutMs, timeoutMs)
        const ac = new AbortController()
        let timedOut = false
        const timer = setTimeout(() => { timedOut = true; ac.abort() }, limitMs)
        signal?.addListener(() => ac.abort())
        done.addEventListener("abort", () => ac.abort(), { once: true })
        try {
            const res = await axios.request({
                url: req.url, method: req.method,
                headers: { ...req.headers, "accept-encoding": "identity" },
                data: req.body ? Buffer.from(req.body) : undefined,
                timeout: limitMs, signal: ac.signal,
                maxContentLength: maxBytes, maxBodyLength: EVM_READ_MAX_HTTP_BYTES,
                ...READ_HTTP_OPTIONS, validateStatus: () => true,
            })
            const body = plainReplyBytes(new Uint8Array(res.data), res.headers as Record<string, unknown>, maxBytes, "EVM RPC", budget)
            const headers: Record<string, string> = {}
            for (const [k, v] of Object.entries(res.headers)) headers[k.toLowerCase()] = Array.isArray(v) ? v.join(", ") : String(v ?? "")
            return { statusCode: res.status, statusMessage: res.statusText, headers, body }
        } catch (err) {
            if (timedOut || (err instanceof AxiosError && err.code === "ECONNABORTED")) {
                throw Object.assign(new Error("EVM contract read timed out"), { code: "TIMEOUT" })
            }
            if (isReplyTooLarge(err) || (err as { code?: unknown } | null)?.code === "REPLY_TOO_LARGE") {
                budget.deductReplyBytes(Infinity)
                throw Object.assign(new Error(`EVM RPC reply exceeds ${maxBytes} bytes`), { code: "REPLY_TOO_LARGE" })
            }
            throw err
        } finally {
            clearTimeout(timer)
        }
    }
}

export function createBoundedEvmProvider(url: string, chainID: number, maxHttpBytes: number, timeoutMs: number, budget: ReadAbiBudget, done: AbortSignal): JsonRpcProvider {
    const fetchReq = new FetchRequest(url)
    fetchReq.timeout = timeoutMs
    fetchReq.allowGzip = false
    fetchReq.retryFunc = async () => false
    fetchReq.getUrlFunc = boundedGetUrl(maxHttpBytes, timeoutMs, budget, done)
    // A fixed network with no plugins, so no ENS name resolves through it, and
    // no CCIP-read (EIP-3668), whose fetches would not use the fetcher above
    const network = new Network(`xm-read-${chainID}`, chainID)
    const provider = new JsonRpcProvider(fetchReq, network, { staticNetwork: network })
    provider.disableCcipRead = true
    return provider
}

/**
 * An EVM read uses only the node's configured RPC for the chain, on a
 * connection of its own: the SDK's per-chain instance, which pay and
 * contract_write broadcast through, is never created or replaced here.
 */
async function handleEvmContractRead(
    operation: IOperation,
    chainID: number,
    budget: ReadAbiBudget,
    timeoutMs = XM_CONTRACT_READ_TIMEOUT_MS,
) {
    const providerUrl = configuredEvmUrl(operation.chain, operation.subchain)
    if (!providerUrl) {
        return {
            result: "error",
            error: `RPC URL not found for ${operation.chain}.${operation.subchain}`,
        }
    }

    const call = evmReadCall(operation.task?.params, budget)
    if (call.ok === false) return { result: "error", error: call.error }
    // One value per input: an extra one would reach ethers as call overrides
    if (call.args.length !== call.fragment.inputs.length) return { result: "error", error: `Expected ${call.fragment.inputs.length} contract method params` }
    if (budget.replyBytes <= 0) {
        return { result: "error", error: "XM transaction ABI budget exhausted: No reply budget left in transaction" }
    }

    const params = operation.task.params
    const maxHttpBytes = Math.min(EVM_READ_MAX_HTTP_BYTES, budget.replyBytes)
    const evmInstance = new EVM("", chainID)
    evmInstance.rpc_url = providerUrl
    const done = new AbortController()
    const boundedProvider = createBoundedEvmProvider(providerUrl, chainID, maxHttpBytes, timeoutMs, budget, done.signal)
    evmInstance.provider = boundedProvider
    try {
        const connected = await withTimeout(evmInstance.connect(), timeoutMs, "EVM contract read timed out")
        if (connected === false) return { result: "error", error: "Failed to connect to EVM RPC" }
        const contractInstance = await evmInstance.getContractInstance(
            params.address,
            typeof call.fragment.gas === "bigint"
                ? JSON.stringify([call.fragment.format("full")])
                : `[${call.fragment.format("json")}]`,
        )
        const method = contractInstance.getFunction(call.fragment.format())
        const raw: string = await withTimeout(
            method.populateTransaction(...call.args).then(tx => evmInstance.provider.call(tx)),
            timeoutMs,
            "EVM contract read timed out",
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
        const refusal = readReplyRefusal(call.fragment.outputs, raw, budget)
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
    } catch (e) {
        if (e instanceof ReadAbiBudgetError) return { result: "error", error: e.message }
        log.error(`EVM contract read error: ${errorKind(e)}`)
        return { result: "error", error: boundErrorMessage(e) }
    } finally {
        done.abort()
        evmInstance.provider?.destroy?.()
        if (evmInstance.provider !== boundedProvider) boundedProvider.destroy()
    }
}

/** Reads a contract on an EVM chain or on Aptos. */
export default async function handleContractRead(
    operation: IOperation,
    chainID: number,
    budget = new ReadAbiBudget(),
    timeoutMs = XM_CONTRACT_READ_TIMEOUT_MS,
) {
    log.debug(
        `[XM Method] Read contract on ${logField(operation.chain)}.${logField(operation.subchain)}`,
    )
    if (operation.is_evm) {
        return await handleEvmContractRead(operation, chainID, budget, timeoutMs)
    }
    if (operation.chain === "aptos") {
        return await handleAptosContractReadRest(operation, budget, timeoutMs)
    }
    return {
        result: "error",
        error: `Not implemented yet: contract_read on ${operation.chain} chain`,
    }
}
