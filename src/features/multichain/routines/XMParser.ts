import { ReadAbiBudget } from "./readAbiBudget"
// INFO In this module is offloaded the parsing of XM requests
import * as fs from "fs"
import * as multichain from "@kynesyslabs/demosdk/xm-localsdk"
import { IOperation, XMScript } from "@kynesyslabs/demosdk/types"
import { chainIds } from "sdk/localsdk/multichain/configs/chainIds"
import log from "@/utilities/logger"

import handlePayOperation from "./executors/pay"
import handleContractRead from "./executors/contract_read"
import handleContractWrite from "./executors/contract_write"
import handleBalanceQuery from "./executors/balance_query"
import { xmScriptRefusal } from "../xmScriptShape"
import errorKind, { boundErrorMessage, boundResultError, logField } from "./errorKind"

// NOTE We define multichain into global so that we can use it later
global.multichain = multichain

// NOTE: We receive the operations as:
/*
multichain_operation: {
    name: IOperation,
    name: IOperation,
    ...
}
*/

/**
 * JSON.stringify data with bigints converted to strings
 */
function stringify(data: any) {
    return JSON.stringify(data, (_, v) =>
        typeof v === "bigint" ? v.toString() : v,
    )
}

class XMParser {
    // INFO Same as below but with file support
    static async loadFile(path: string): Promise<XMScript> {
        if (!fs.existsSync(path)) {
            log.debug("The file does not exist.")
            return null
        }
        if (path.includes("..")) {
            throw new Error("Invalid file path")
        }
        const script = fs.readFileSync(path, "utf8")
        return await XMParser.load(script)
    }

    // INFO Transforming a string in a XMScript
    static async load(script: string): Promise<XMScript> {
        // Let's ensure it is already an array
        if (!(script.startsWith("[") && script.endsWith("]"))) {
            script = "[" + script + "]"
        }
        const xmscript: XMScript = JSON.parse(script)
        return xmscript
    }

    /** Returns `script` when it is well formed; throws with the reason otherwise. */
    static prepare(script: unknown): XMScript {
        const refusal = xmScriptRefusal(script)
        if (refusal) throw new Error(refusal)
        return script as XMScript
    }

    // INFO This returns the results of the execution of the XMScript
    static async execute(fullscript: XMScript, readBudget: ReadAbiBudget): Promise<{
        [operationId: string]: {
            result: string
            status?: boolean
            error?: string
        }
    }> {
        const results = {}
        let name: string, operation: IOperation
        const names = Object.keys(fullscript.operations)
        // Runs in the key order of `operations`; operations_order is not read.
        for (let id = 0; id < names.length; id++) {
            // NOTE Only the first 10 operations get debug lines
            const listed = id < 10
            try {
                name = names[id]
                operation = fullscript.operations[name]
                if (listed) {
                    log.debug(
                        `[XMParser] Operation ${id + 1}: ${logField(operation?.task?.type)} on ${logField(operation?.chain)}.${logField(operation?.subchain)}`,
                    )
                }
                const result = await XMParser.executeOperation(operation, readBudget)
                boundResultError(result) // NOTE Every op's returned error is capped here; a thrown one below
                results[name] = result
                // NOTE A read's result is its data: only the outcome is logged
                if (listed) {
                    log.debug(
                        `[RESULT]: ${result?.result === "error" ? "error" : "ok"}`,
                    )
                }
            } catch (e) {
                log.error(
                    `[XM EXECUTE] Operation ${id + 1} failed: ${errorKind(e)}`,
                )
                results[name] = { result: "error", error: boundErrorMessage(e) }
            }
        }
        const unlisted = Object.keys(fullscript.operations).length - 10
        if (unlisted > 0) {
            log.debug(`[XMParser] ${unlisted} more operation(s) not listed`)
        }

        return results // REVIEW Is the type ok?
    }

    // INFO Only executes one operation
    static async executeOperation(
        operation: IOperation,
        readBudget = new ReadAbiBudget(),
    ): Promise<any> {
        // chainID is 0 except for EVM chains
        // NOTE This snippet is what we need to support all the EVM chains
        let chainID = 0
        if (operation.is_evm) {
            // Choosing the right chain ID
            // TODO Use online resources to get the chain ID infos

            chainID = parseInt(operation.subchain, 10)
            if (isNaN(chainID)) {
                const chainConfig = chainIds[operation.chain]
                if (!chainConfig) {
                    return {
                        result: "error",
                        error: "Invalid chain or subchain",
                    }
                }

                chainID = chainConfig[operation.subchain]
                if (isNaN(chainID)) {
                    return {
                        result: "error",
                        error: "Invalid chain or subchain",
                    }
                }
            }
        }

        // REVIEW Would this work?
        // Read operations
        // let res = await multichain[operation.chain][operation.task.type](operation.task.params)

        // TODO Checking if we have a conditional operation
        // ANCHOR MVP
        /* SECTION Write tasks */
        switch (operation.task?.type) {
            case "pay": {
                const result = await handlePayOperation(operation, chainID)
                // The send may already have happened: report a missing reply
                // as a failed op instead of throwing on it.
                if (result === null || typeof result !== "object") {
                    return {
                        result: "error",
                        error: "Executor returned no result",
                        chain: `${operation.chain}.${operation.subchain}`,
                    }
                }
                result["chain"] = `${operation.chain}.${operation.subchain}`
                return result
            }

            /* SECTION Read only tasks */
            // Reads send nothing signed; pay and contract_write check their payloads.
            // ANCHOR MVP
            // INFO Read contract task
            case "contract_read":
                return await handleContractRead(operation, chainID, readBudget)
            case "contract_write": {
                return await handleContractWrite(operation, chainID)
            }
            case "balance_query":
                return await handleBalanceQuery(operation, chainID, readBudget)

            default:
                return {
                    result: "error",
                    error: "Unknown task type: " + operation.task?.type,
                }
        }
    }
}

export default XMParser
