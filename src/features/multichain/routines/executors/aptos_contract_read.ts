import type { IOperation } from "@kynesyslabs/demosdk/types"
import { chainProviders } from "sdk/localsdk/multichain/configs/chainProviders"
import { Network } from "@aptos-labs/ts-sdk"
import axios, { AxiosError } from "axios"
import log from "@/utilities/logger"
import errorKind, { boundErrorMessage, MAX_XM_ERROR_CHARS } from "../errorKind"
import { READ_HTTP_OPTIONS, ReadAbiBudget, ReadAbiBudgetError, XM_CONTRACT_READ_TIMEOUT_MS, plainReplyBytes } from "../readAbiBudget"
import { MAX_READ_REPLY_BYTES } from "./abiDecodeCost"
import { parseBoundedJson } from "src/libs/network/boundedJson"
import { isReplyTooLarge } from "src/libs/peer/peerReplyLimit"

export const MAX_APTOS_REPLY_BYTES = MAX_READ_REPLY_BYTES
export const MAX_APTOS_REQUEST_BYTES = 64 * 1024
export const MAX_APTOS_REPLY_DEPTH = 16
export const MAX_APTOS_REPLY_CONTAINERS = 1024
export const MAX_APTOS_REPLY_ELEMENTS = 4096

// NOTE args may parse to a non-array (e.g. "null"): a log line must not throw
const count = (value: unknown) => (Array.isArray(value) ? value.length : 0)

function configuredAptosUrl(subchain: unknown): string | undefined {
    if (typeof subchain !== "string" || !Object.hasOwn(chainProviders.aptos, subchain)) return undefined
    const url = (chainProviders.aptos as Record<string, unknown>)[subchain]
    return typeof url === "string" && url !== "" ? url : undefined
}

function chargeAptosRequestBudget(params: Record<string, unknown>, budget: ReadAbiBudget): string | null {
    const names = ["moduleAddress", "moduleName", "functionName"] as const
    for (const k of names) if (typeof params[k] !== "string" || !params[k]) return `Missing ${k}`
    if (!budget.fragments) budget.exhaust("No ABI fragments left in transaction")
    if (budget.replyBytes <= 0) budget.exhaust("No reply budget left in transaction")
    budget.fragments -= 1
    for (const k of names) budget.chargeBytes(params[k] as string)
    for (const f of [params.args, params.typeArguments]) if (f != null) budget.chargeBytes(typeof f === "string" ? f : JSON.stringify(f))
    return null
}

function measureDecoded(
    value: unknown, maxBytes: number, maxElements = MAX_APTOS_REPLY_ELEMENTS, maxDepth = MAX_APTOS_REPLY_DEPTH,
): { ok: true; bytes: number } | { ok: false; reason: string; bytes: number } {
    let bytes = 0, elements = 0
    const active = new Set<object>()
    const walk = (node: unknown, depth: number): string | null => {
        if (++elements > maxElements) return `Aptos reply exceeds ${maxElements} elements`
        if (node == null || typeof node !== "object") {
            bytes += typeof node === "string" ? Buffer.byteLength(node) + 2 : typeof node === "bigint" ? node.toString().length : String(node).length
            return bytes > maxBytes ? `Aptos reply exceeds ${maxBytes} bytes` : null
        }
        if (depth >= maxDepth) return `Aptos reply nested over ${maxDepth} levels`
        if (active.has(node)) return "Aptos reply contains a circular reference"
        active.add(node)
        try {
            if ((bytes += 2) > maxBytes) return `Aptos reply exceeds ${maxBytes} bytes`
            const isArr = Array.isArray(node), list = isArr ? node : Object.entries(node)
            for (let i = 0; i < list.length; i++) {
                const child = isArr ? list[i] : (list[i] as [string, unknown])[1]
                bytes += (isArr ? 0 : Buffer.byteLength((list[i] as [string, unknown])[0]) + 4) + (i > 0 ? 1 : 0)
                if (bytes > maxBytes) return `Aptos reply exceeds ${maxBytes} bytes`
                const err = walk(child, depth + 1)
                if (err) return err
            }
            return null
        } finally { active.delete(node) }
    }
    const reason = walk(value, 0)
    return reason ? { ok: false, reason, bytes } : { ok: true, bytes }
}

const asBytes = (d: unknown): Uint8Array | null =>
    Buffer.isBuffer(d) || d instanceof Uint8Array ? d : d instanceof ArrayBuffer ? new Uint8Array(d) : null

function decodeAptosReply(
    rawData: unknown, headers: Record<string, unknown> | undefined, replyLimit: number, budget: ReadAbiBudget,
): { ok: true; value: unknown } | { ok: false; error: string } {
    let wireBytes = 0, charged = 0, decoded: unknown = rawData
    const limits = { maxDepth: MAX_APTOS_REPLY_DEPTH, maxContainers: MAX_APTOS_REPLY_CONTAINERS }
    try {
        const bytes = asBytes(rawData)
        if (bytes !== null) {
            const plain = plainReplyBytes(bytes, headers, replyLimit, "Aptos view", budget)
            wireBytes = charged = Math.max(bytes.byteLength, plain.byteLength)
            decoded = parseBoundedJson(new TextDecoder().decode(plain), limits)
        } else if (typeof rawData === "string") {
            wireBytes = Buffer.byteLength(rawData)
            if (wireBytes > replyLimit) { budget.deductReplyBytes(wireBytes); return { ok: false, error: `Aptos view reply exceeds ${replyLimit} bytes` } }
            decoded = parseBoundedJson(rawData, limits)
        }
    } catch (e) { budget.deductReplyBytes(Math.max(wireBytes, replyLimit + 1) - charged); return { ok: false, error: boundErrorMessage(e) } }
    const m = measureDecoded(decoded, replyLimit)
    if (m.ok === false) { budget.deductReplyBytes(Math.max(wireBytes, m.bytes) - charged); return { ok: false, error: m.reason } }
    budget.chargeReplyBytes(Math.max(wireBytes, m.bytes) - charged)
    return { ok: true, value: decoded }
}

function boundAptosErrorData(data: unknown, headers: Record<string, unknown> | undefined, budget: ReadAbiBudget): unknown {
    if (data == null) return undefined
    const bytes = asBytes(data)
    if (bytes !== null) {
        let plain: Uint8Array
        try { plain = plainReplyBytes(bytes, headers, MAX_APTOS_REPLY_BYTES, "Aptos view", budget) }
        catch (e) { budget.deductReplyBytes(Math.max(bytes.byteLength, MAX_APTOS_REPLY_BYTES + 1)); return boundErrorMessage(e) }
        if (plain.byteLength > MAX_XM_ERROR_CHARS) return boundErrorMessage(new TextDecoder().decode(plain.subarray(0, MAX_XM_ERROR_CHARS * 4)))
        const text = new TextDecoder().decode(plain)
        try { const p = parseBoundedJson(text, { maxDepth: 8, maxContainers: 64 }); if (measureDecoded(p, MAX_XM_ERROR_CHARS, 64, 8).ok) return p } catch { /* non-JSON */ }
        return boundErrorMessage(text)
    }
    if (typeof data === "object") {
        const c = measureDecoded(data, MAX_XM_ERROR_CHARS, 64, 8)
        budget.deductReplyBytes(c.bytes)
        return c.ok ? data : "Aptos contract read error reply exceeded size limit"
    }
    if (typeof data === "string") budget.deductReplyBytes(data.length)
    return boundErrorMessage(data)
}

/**
 * This function is used to read from a smart contract using the Aptos REST API
 * @param operation - The operation object
 * @returns The result of the read operation
 */
export async function handleAptosContractReadRest(
    operation: IOperation,
    budget = new ReadAbiBudget(),
    timeoutMs = XM_CONTRACT_READ_TIMEOUT_MS,
) {
    log.debug("[XM Method] Aptos Contract Read")
    let timedOut = false
    let replyLimit = MAX_APTOS_REPLY_BYTES

    try {
        const providerUrl = configuredAptosUrl(operation.subchain)
        if (!providerUrl) {
            return {
                result: "error",
                error: `Unsupported Aptos network: ${operation.subchain}`,
            }
        }

        // NOTE Params, call arguments, results and full errors are not logged
        const params = operation.task?.params
        if (!params || typeof params !== "object") return { result: "error", error: "Missing contract read params" }

        // Validate required parameters for Aptos contract reads
        if (!params.moduleAddress) {
            log.debug("Missing moduleAddress")
            return {
                result: "error",
                error: "Missing moduleAddress",
            }
        }

        if (!params.moduleName) {
            log.debug("Missing moduleName")
            return {
                result: "error",
                error: "Missing moduleName",
            }
        }

        if (!params.functionName) {
            log.debug("Missing functionName")
            return {
                result: "error",
                error: "Missing functionName",
            }
        }

        const paramErr = chargeAptosRequestBudget(params as Record<string, unknown>, budget)
        if (paramErr) return { result: "error", error: paramErr }

        let functionArgs = []
        if (params.args) {
            try {
                functionArgs = Array.isArray(params.args)
                    ? params.args
                    : parseBoundedJson(params.args)
            } catch (error) {
                log.debug("Invalid function arguments format")
                return {
                    result: "error",
                    error: "Invalid function arguments format. Expected array or JSON string.",
                }
            }
        }

        let typeArguments = []
        if (params.typeArguments) {
            try {
                typeArguments = Array.isArray(params.typeArguments)
                    ? params.typeArguments
                    : parseBoundedJson(params.typeArguments)
            } catch (error) {
                log.debug("Invalid type arguments format")
                return {
                    result: "error",
                    error: "Invalid type arguments format. Expected array or JSON string.",
                }
            }
        }

        log.debug(
            `calling Move view function with ${count(functionArgs)} argument(s) and ${count(typeArguments)} type argument(s)`,
        )

        const functionInfo =
            params.moduleAddress +
            "::" +
            params.moduleName +
            "::" +
            params.functionName

        replyLimit = Math.min(MAX_APTOS_REPLY_BYTES, budget.replyBytes)
        const ac = new AbortController()
        const timer = setTimeout(() => { timedOut = true; ac.abort() }, timeoutMs)
        let response
        try {
            response = await axios.post(providerUrl + "/view", {
                function: functionInfo,
                type_arguments: params.typeArguments || [],
                arguments: params.args || [],
            }, {
                timeout: timeoutMs, signal: ac.signal,
                maxContentLength: replyLimit, maxBodyLength: MAX_APTOS_REQUEST_BYTES,
                ...READ_HTTP_OPTIONS, headers: { "Accept-Encoding": "identity" },
            })
        } finally { clearTimeout(timer) }

        const decoded = decodeAptosReply(response.data, response.headers as Record<string, unknown> | undefined, replyLimit, budget)
        if (decoded.ok === false) return { result: "error", error: decoded.error }

        log.debug("response from Aptos view call received")

        return {
            result: decoded.value,
            status: "success",
        }
    } catch (error) {
        if (error instanceof ReadAbiBudgetError) return { result: "error", error: error.message }
        log.error(`Aptos contract read error: ${errorKind(error)}`)
        if (timedOut || (error instanceof AxiosError && error.code === "ECONNABORTED")) {
            return { result: "error", error: "Aptos contract read timed out" }
        }
        if (isReplyTooLarge(error)) {
            budget.deductReplyBytes(replyLimit + 1)
            return { result: "error", error: `Aptos view reply exceeds ${replyLimit} bytes` }
        }
        if (error instanceof AxiosError) {
            if (error.response) {
                const bounded = boundAptosErrorData(error.response?.data, error.response?.headers as Record<string, unknown> | undefined, budget)
                return { status: "failed", error: bounded ?? boundErrorMessage(error) }
            }
            return { result: "error", error: boundErrorMessage(error) }
        }
        return {
            result: "Failed to read from contract",
            error: boundErrorMessage(error),
        }
    }
}

export default async function handleAptosContractRead(
    operation: IOperation,
    budget = new ReadAbiBudget(),
    timeoutMs = XM_CONTRACT_READ_TIMEOUT_MS,
) {
    log.debug("[XM Method] Aptos Contract Read")

    try {
        // Get the provider URL from our configuration
        const providerUrl = configuredAptosUrl(operation.subchain)
        if (!providerUrl) {
            return {
                result: "error",
                error: `Unsupported Aptos network: ${operation.subchain}`,
            }
        }

        log.debug(
            `[XM Method] operation.chain: ${operation.chain}, operation.subchain: ${operation.subchain}`,
        )
        log.debug(`[XM Method]: providerUrl: ${providerUrl}`)

        // Map subchain to Network enum
        const networkMap = {
            mainnet: Network.MAINNET,
            testnet: Network.TESTNET,
            devnet: Network.DEVNET,
        }

        const network = Object.hasOwn(networkMap, operation.subchain) ? networkMap[operation.subchain] : undefined
        if (!network) {
            return {
                result: "error",
                error: `Invalid Aptos network: ${operation.subchain}. Supported: mainnet, testnet, devnet`,
            }
        }

        // NOTE Params, call arguments, results and full errors are not logged
        const params = operation.task?.params
        if (!params || typeof params !== "object") return { result: "error", error: "Missing contract read params" }

        // Validate required parameters for Aptos contract reads
        if (!params.moduleAddress) {
            log.debug("Missing moduleAddress")
            return {
                result: "error",
                error: "Missing moduleAddress",
            }
        }

        if (!params.moduleName) {
            log.debug("Missing moduleName")
            return {
                result: "error",
                error: "Missing moduleName",
            }
        }

        if (!params.functionName) {
            log.debug("Missing functionName")
            return {
                result: "error",
                error: "Missing functionName",
            }
        }

        // Parse function arguments (default to empty array if not provided)
        let functionArgs = []
        if (params.args) {
            try {
                functionArgs = Array.isArray(params.args)
                    ? params.args
                    : parseBoundedJson(params.args)
            } catch (error) {
                log.debug("Invalid function arguments format")
                return {
                    result: "error",
                    error: "Invalid function arguments format. Expected array or JSON string.",
                }
            }
        }

        // Parse type arguments (optional for Move view functions)
        let typeArguments = []
        if (params.typeArguments) {
            try {
                typeArguments = Array.isArray(params.typeArguments)
                    ? params.typeArguments
                    : parseBoundedJson(params.typeArguments)
            } catch (error) {
                log.debug("Invalid type arguments format")
                return {
                    result: "error",
                    error: "Invalid type arguments format. Expected array or JSON string.",
                }
            }
        }

        log.debug(
            `calling Move view function with ${count(functionArgs)} argument(s) and ${count(typeArguments)} type argument(s)`,
        )

        // The view call is the bounded REST read: its timeout, reply caps and budget apply
        const read: { result?: unknown; status?: unknown; error?: unknown } = await handleAptosContractReadRest(operation, budget, timeoutMs)
        if (read.status !== "success") return read
        const result = read.result

        log.debug("result from Aptos view call received")

        return {
            result: result,
            status: true,
        }
    } catch (error) {
        log.error(`Aptos contract read error: ${errorKind(error)}`)
        return {
            result: "error",
            error: boundErrorMessage(error),
        }
    }
}
