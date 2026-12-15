/**
 * An EVM contract_read runs against the node's configured RPC for the chain
 * only, on a connection of its own: it never creates or replaces the per-chain
 * EVM instance that pay and contract_write broadcast through. It calls only a
 * view or pure function of the given ABI, refusing any other method before it
 * connects, and destroys its provider whatever the outcome.
 * A failed read logs only the error's class and code, never a revert reason.
 */

import { afterEach, beforeEach, describe, expect, it, jest, mock, spyOn } from "bun:test"
import { ReadAbiBudget } from "../readAbiBudget"
import { AbiCoder, Fragment, FunctionFragment, Interface } from "ethers"

const quietLog = {
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    warning: jest.fn(),
    error: jest.fn(),
    only: jest.fn(),
}
mock.module("@/utilities/logger", () => ({ __esModule: true, default: quietLog }))
mock.module("src/utilities/logger", () => ({ __esModule: true, default: quietLog }))

const multichain = await import("@kynesyslabs/demosdk/xm-localsdk")
const { evmProviders } = await import(
    "sdk/localsdk/multichain/configs/evmProviders"
)
const { default: multichainDispatcher } = await import("../../XMDispatcher")
const { default: xmParser } = await import("../XMParser")
const { default: handleContractRead, evmReadCall } = await import("./contract_read")

// The SDK caches one EVM instance per chain id for the whole process.
const cache = (multichain.EVM as any).instances as Map<number, unknown>
// The SDK's own method: it wraps the connected provider in an ethers Contract.
const sdkGetContractInstance = multichain.EVM.prototype.getContractInstance
const ABI = ["function balanceOf(address) view returns (uint256)"]
let saved: Map<number, unknown>
let readVia: string[]
let connect: ReturnType<typeof spyOn>
let provider: ReturnType<typeof stubProvider>

/**
 * Stands in for the JsonRpcProvider that connect() sets up, with no network:
 * every eth_call returns 7 and no address has code.
 */
function stubProvider() {
    const p: any = {
        call: jest.fn(async () =>
            AbiCoder.defaultAbiCoder().encode(["uint256"], [7n]),
        ),
        getCode: jest.fn(async () => "0x"),
        once: jest.fn(),
        destroy: jest.fn(),
    }
    p.provider = p
    return p
}

function read(chain: string, subchain: string, extra: object = {}): any {
    return {
        chain,
        subchain,
        is_evm: true,
        task: {
            type: "contract_read",
            params: {
                address: "0x0000000000000000000000000000000000000001",
                abi: ABI,
                method: "balanceOf",
                params: JSON.stringify({
                    owner: "0x0000000000000000000000000000000000000002",
                }),
            },
        },
        ...extra,
    }
}

beforeEach(() => {
    saved = new Map(cache)
    cache.clear()
    readVia = []
    provider = stubProvider()
    connect = spyOn(multichain.EVM.prototype, "connect").mockImplementation(
        async function (this: any) {
            this.provider = provider
            return true
        },
    )
    spyOn(multichain.EVM.prototype, "getContractInstance").mockImplementation(
        async function (this: any, address: string, abi: any) {
            readVia.push(this.rpc_url)
            return sdkGetContractInstance.call(this, address, abi)
        },
    )
    // The SDK's getContractInstance prints the instance
    spyOn(console, "log").mockImplementation(() => undefined)
})

afterEach(() => {
    jest.restoreAllMocks()
    cache.clear()
    for (const [k, v] of saved) cache.set(k, v)
})

describe("EVM contract_read", () => {
    it("reads through the configured RPC and leaves the shared instance cache alone", async () => {
        const res = await xmParser.executeOperation(
            read("eth", "sepolia", { rpc: "https://rpc.partner.example/" }),
        )
        expect(res).toEqual({ result: 7n, status: true })
        expect(readVia).toEqual([evmProviders.eth.sepolia])
        expect(cache.size).toBe(0)
    })

    it.each([
        ["a named subchain", "eth", "polygon"],
        ["an unknown chain id", "polygon", "999999"],
    ])(
        "returns an error when no RPC is configured for the chain (%s)",
        async (_label, chain, subchain) => {
            const res = await xmParser.executeOperation(read(chain, subchain))
            expect(res.result).toBe("error")
            expect(readVia).toEqual([])
            expect(cache.has(137)).toBe(false)
        },
    )

    it("reads a numeric subchain through the RPC configured for its name", async () => {
        const res = await xmParser.executeOperation(read("polygon", "137"))
        expect(res).toEqual({ result: 7n, status: true })
        expect(readVia).toEqual([evmProviders.polygon.mainnet])
        expect(cache.size).toBe(0)
    })

    // Called directly: XMParser's chain id lookup is a separate check.
    it.each([
        ["constructor", "name"],
        ["__proto__", "constructor"],
        ["__proto__", "toString"],
        ["eth", "constructor"],
    ])(
        "takes no RPC from an inherited property (%s.%s)",
        async (chain, subchain) => {
            const res = await handleContractRead(read(chain, subchain), 1)
            expect(res).toEqual({
                result: "error",
                error: `RPC URL not found for ${chain}.${subchain}`,
            })
            expect(connect).not.toHaveBeenCalled()
            expect(readVia).toEqual([])
            expect(cache.size).toBe(0)
        },
    )

    it("logs the chain and subchain as escaped values of at most 64 characters", async () => {
        quietLog.debug.mockClear()
        await handleContractRead(read("eth\nforged " + "x".repeat(1000), "sepolia"), 1)

        expect(quietLog.debug).toHaveBeenCalledWith(
            `[XM Method] Read contract on "eth\\nforged ${"x".repeat(52)}"."sepolia"`,
        )
    })

    it("logs only the error class and code when the contract reverts with a call argument", async () => {
        const SECRET = "secret-call-argument-123"
        const revertData =
            "0x08c379a0" +
            AbiCoder.defaultAbiCoder().encode(["string"], [SECRET]).slice(2)
        provider.call.mockImplementation(async () => {
            throw AbiCoder.getBuiltinCallException("call", { data: "0x" }, revertData)
        })
        quietLog.error.mockClear()

        const res = await xmParser.execute({
            operations: { read: read("eth", "sepolia") },
        } as any, new ReadAbiBudget())

        expect(res.read.error).toContain(`execution reverted: "${SECRET}"`)
        expect(quietLog.error.mock.calls).toEqual([
            ["EVM contract read error: Error CALL_EXCEPTION"],
        ])
    })

    it("catches a reverting EVM read inside handleContractRead and caps its error text", async () => {
        const revertData = "0x12345678" + "ef".repeat(300 * 1024)
        provider.call.mockImplementation(async () => {
            throw AbiCoder.getBuiltinCallException("call", { data: "0x" }, revertData)
        })
        const budget = new ReadAbiBudget()

        const first = await handleContractRead(read("eth", "sepolia"), 11155111, budget)
        expect(first.result).toBe("error")
        expect(typeof first.error).toBe("string")
        expect((first.error as string).length).toBeLessThanOrEqual(512)
        expect(first.error).not.toContain("efefefef")
        expect(provider.destroy).toHaveBeenCalledTimes(1)
        // Reply bytes are charged where the RPC's HTTP reply is received, which
        // this stub skips: contract_read.bounds.test.ts checks that an oversized
        // revert over HTTP exhausts the budget and the next read sends nothing.
    })

    it("calls a view function of the given ABI and returns its result", async () => {
        const res = await handleContractRead(read("eth", "sepolia"), 11155111)

        expect(res).toEqual({ result: 7n, status: true })
        expect(provider.call).toHaveBeenCalledTimes(1)
        expect(provider.call.mock.calls[0][0]).toMatchObject({
            to: "0x0000000000000000000000000000000000000001",
            data: new Interface(ABI).encodeFunctionData("balanceOf", [
                "0x0000000000000000000000000000000000000002",
            ]),
        })
        expect(provider.destroy).toHaveBeenCalledTimes(1)
    })

    // Members of the ethers contract object that are not functions of the ABI
    it.each(["waitForDeployment", "getDeployedCode", "toString", "constructor"])(
        "refuses %s, which the ABI lacks, before connecting",
        async method => {
            const op = read("eth", "sepolia")
            op.task.params.method = method

            const res: any = await xmParser.execute({
                operations: { read: op },
            } as any, new ReadAbiBudget())

            expect(res.read).toEqual({
                result: "error",
                error: `Method ${method} is not in the ABI`,
            })
            expect(connect).not.toHaveBeenCalled()
            expect(provider.call).not.toHaveBeenCalled()
        },
    )

    it("a later pay on the chain broadcasts through the configured RPC", async () => {
        const sentVia: string[] = []
        spyOn(multichain.EVM.prototype, "sendSignedTransaction").mockImplementation(
            async function (this: any) {
                sentVia.push(this.rpc_url)
                return { result: "success", hash: "0x01" } as any
            },
        )
        await xmParser.executeOperation(read("eth", "polygon")).catch(
            () => undefined,
        )
        await xmParser.executeOperation({
            chain: "polygon",
            subchain: "mainnet",
            is_evm: true,
            task: { type: "pay", signedPayloads: ["0x00"] },
        } as any)
        expect(sentVia).toEqual([evmProviders.polygon.mainnet])
    })
})

function paddedReadAbi(abi: string[]) {
    const argumentBytes = Buffer.byteLength(read("eth", "sepolia").task.params.params)
    return JSON.stringify(abi).padEnd(32 * 1024 - argumentBytes)
}

describe("contract_read ABI limits", () => {
    const full = [
        ...ABI,
        ...Array.from(
            { length: 127 },
            (_, i) => `function f${i}() view returns (uint256)`,
        ),
    ]
    const json = paddedReadAbi(full)
    const overCount = [...full, "function extra() view"]

    const event = { type: "event", name: "E", inputs: [], note: "é".repeat(16384) }

    it.each([
        ["array", full],
        ["JSON", json],
    ] as const)(
        "accepts %s input at the ABI limits",
        async (_, abi) => {
            const op = read("eth", "sepolia")
            op.task.params.abi = abi
            expect(await handleContractRead(op, 11155111)).toEqual({
                result: 7n,
                status: true,
            })
        },
    )

    it.each([
        ["array fragment count", overCount],
        ["JSON fragment count", JSON.stringify(overCount)],
        ["JSON bytes", json.padEnd(32 * 1024 + 1)],
        ["array UTF-8 bytes", [...ABI, event]],
        ["non-array JSON", "{}"],
    ] as const)("checks %s before parsing fragments", async (_, abi) => {
        const op = read("eth", "sepolia")
        op.task.params.abi = abi
        const parse = spyOn(Fragment, "from")
        const res = await handleContractRead(op, 11155111)
        expect(parse).not.toHaveBeenCalled()
        expect(res.result).toBe("error")
        expect(connect).not.toHaveBeenCalled()
    })

    const deep = `function getBalanceOf() view returns (${"(".repeat(4000)}uint256${")".repeat(4000)})`

    it("skips the 8,046-byte nested fragment when the method is missing", async () => {
        expect(Buffer.byteLength(deep)).toBe(8046)
        const op = read("eth", "sepolia")
        op.task.params = { ...op.task.params, method: "missing", abi: [deep] }
        const parse = spyOn(Fragment, "from")
        const res = await handleContractRead(op, 11155111)
        expect(parse).not.toHaveBeenCalled()
        expect(res.error).toBe("Method missing is not in the ABI")
        expect(connect).not.toHaveBeenCalled()
    })

    it("keeps unrelated entries out of both validation and SDK parsing", async () => {
        const op = read("eth", "sepolia")
        const other = { type: "function", name: "balanceOfMore", inputs: [] }
        op.task.params.abi = [...ABI, "function other()", other]
        const parse = spyOn(Fragment, "from")
        expect(await handleContractRead(op, 11155111)).toEqual({ result: 7n, status: true })
        expect(parse).not.toHaveBeenCalledWith("function other()")
        expect(parse).not.toHaveBeenCalledWith(other)
    })

    function tuple(depth: number): object {
        return depth === 0
            ? { type: "uint256" }
            : { type: "tuple", components: [tuple(depth - 1)] }
    }

    function textTuple(depth: number): string {
        return "(".repeat(depth) + "uint256" + ")".repeat(depth)
    }

    const named = { name: "balanceOf", type: "function", stateMutability: "view" }
    it.each([
        ["nine text input tuples", `function balanceOf(${textTuple(9)}) view`],
        ["nine text output tuples", `function balanceOf() view returns (${textTuple(9)})`],
        ["array dimensions", "function balanceOf(uint" + "[]".repeat(9) + ") view"],
        ["output dimensions", "function balanceOf() view returns (uint256" + "[]".repeat(10) + ")"],
        ["nested brackets", "function balanceOf(uint[[[[[[[[[1]]]]]]]]]) view"],
        ["long text", ABI[0].padEnd(4095) + "é"],
        ["long object", { ...named, note: "é".repeat(2048) }],
        ["JSON inputs", { ...named, inputs: [tuple(9)] }],
        ["JSON outputs", { ...named, outputs: [tuple(9)] }],
        ["JSON arrays", { ...named, inputs: [{ type: "uint256" + "[]".repeat(9) }] }],
        ["string parameter", { ...named, inputs: ["(".repeat(9) + "uint" + ")".repeat(9)] }],
    ] as const)("checks all matching entries before parsing %s", async (_, entry) => {
        const op = read("eth", "sepolia")
        op.task.params.abi = JSON.stringify([...ABI, entry])
        const parse = spyOn(Fragment, "from")
        const res = await handleContractRead(op, 11155111)
        expect(parse).not.toHaveBeenCalled()
        expect(res.result).toBe("error")
        expect(connect).not.toHaveBeenCalled()
    })

    it.each([
        ["text inputs", `function balanceOf(${textTuple(8)}) view returns (uint256)`],
        ["text outputs", `function balanceOf() view returns (${textTuple(8)})`],
        ["JSON inputs", { ...named, inputs: [tuple(8)], outputs: [] }],
    ] as const)("accepts eight tuple levels in %s", (_, entry) => {
        const params = read("eth", "sepolia").task.params
        expect(evmReadCall({ ...params, abi: [entry] }).ok).toBe(true)
    })

    it("accepts eight JSON component levels at exactly 4096 bytes", () => {
        const entry = { ...named, inputs: [], outputs: [tuple(8)], note: "" }
        entry.note = " ".repeat(4096 - Buffer.byteLength(JSON.stringify(entry)))
        expect(evmReadCall({ ...read("eth", "sepolia").task.params, abi: [entry] }).ok).toBe(true)
    })

    it("refuses dense overloads before parsing even when each fits separately", () => {
        const entry = "function f() view returns (" + "uint,".repeat(255) + "uint)"
        const parse = spyOn(Fragment, "from")
        expect(evmReadCall({ address: "0x1", method: "f", abi: [entry, entry] }).ok).toBe(false)
        expect(parse).not.toHaveBeenCalled()
    })

    it.each([8, 128])("parses %i matching fragments at the byte, depth and structure limits", entries => {
        const extra = Array<string>(entries - 8).fill("function f() view")
        // Each short fragment costs one list. Each long one opens ten
        // lists. Fill the rest of the 512 budget with parameter separators.
        const separators = (512 - extra.length) / 8 - 10
        const abi = Array.from({ length: 8 }, (_, i) => {
            const prefix = "function f() view returns (" + "(".repeat(8)
            const suffix = ")".repeat(9)
            const fields = "uint,".repeat(separators)
            // Reserve JSON punctuation and the short fragments in the last slot.
            const size = i === 7 ? 4071 - extra.length * 20 : 4096
            return (prefix + fields + "uint" + suffix).padStart(size)
        })
        abi.push(...extra)
        expect(Buffer.byteLength(JSON.stringify(abi))).toBe(32768)
        const result = evmReadCall({ address: "0x1", method: "f", abi })
        expect(result.ok).toBe(true)
    })

    it("requires a configured URL before parsing fragments", async () => {
        const parse = spyOn(Fragment, "from")
        const res = await handleContractRead(read("eth", "unknown"), 1)
        expect(res.error).toContain("RPC URL not found")
        expect(parse).not.toHaveBeenCalled()
    })
})

describe("DemosWork contract reads", () => {
    async function run(count: number, abi: unknown[], method: string) {
        const path = "src/libs/network/routines/transactions"
        mock.module(path + "/handleWeb2ProxyRequest", () => ({ handleWeb2ProxyRequest: jest.fn() }))
        mock.module(path + "/handleNativeRequest", () => ({ default: jest.fn() }))
        mock.module(path + "/handleL2PS", () => ({ default: jest.fn() }))
        const { processOperations } = await import(
            "src/libs/network/routines/transactions/demosWork/processOperations"
        )
        const steps: Record<string, any> = {}
        const operations: Record<string, any> = {}
        for (let i = 0; i < count; i++) {
            const id = "s" + i
            const op = read("eth", "sepolia")
            Object.assign(op.task.params, { abi: [...abi], method })
            const content = { operations: { read: op } }
            steps[id] = { id, description: id, context: "xm", content, output: {} }
            operations[id] = { operationType: "base", id: [id] }
        }
        const operationOrder = Object.keys(operations)
        const [, results] = await processOperations({ operationOrder, steps, operations } as any)
        return results.map((result, i) => ({
            success: result.success,
            read: steps["s" + i].output["s" + i].results.read,
        }))
    }

    it("parses only the first 128 candidates across 64 XM steps", async () => {
        const abi = Array.from({ length: 128 }, (_, i) => ({
            type: "function", name: "f" + i, inputs: [], outputs: [], stateMutability: "view",
        }))
        const parse = spyOn(FunctionFragment, "from")
        const results = await run(64, abi, "0xdeadbeef")
        expect(results).toHaveLength(64)
        expect(parse).toHaveBeenCalledTimes(128)
        expect(results[0].read.error).toContain("not in the ABI")
        for (const result of results.slice(1)) {
            expect(result.success).toBe(false)
            expect(result.read.error).toContain("ABI budget exhausted")
        }
        expect(connect).not.toHaveBeenCalled()
    })

    it("allows several small reads in a new transaction", async () => {
        provider.call.mockResolvedValue(AbiCoder.defaultAbiCoder().encode(["bool"], [true]))
        const results = await run(3, ["function allowed(address) view returns (bool)"], "allowed")
        expect(results).toHaveLength(3)
        for (const result of results) {
            expect(result).toMatchObject({ success: true, read: { result: true, status: true } })
        }
        expect(provider.call).toHaveBeenCalledTimes(3)
    })
})

describe("contract_read run budget", () => {
    function run(abis: unknown[], method = "balanceOf") {
        const operations = Object.fromEntries(abis.map((abi, i) => {
            const op = read("eth", "sepolia")
            Object.assign(op.task.params, { abi, method })
            return [i, op]
        }))
        return xmParser.execute({ operations } as any, new ReadAbiBudget())
    }

    it("ends the run before parsing either later ABI after a 127 + 2 entry overflow", async () => {
        const first = [...ABI, ...Array(126).fill("event E()")]
        const later = "function balanceOf(address owner) view returns (uint256)"
        const parse = spyOn(Fragment, "from")
        const results = await run([first, [later, "event E()"], [later]])

        expect(results[0].status).toBe(true)
        expect(results[1].error).toContain("ABI budget exhausted")
        expect(results[2].error).toContain("ABI budget exhausted")
        expect(parse.mock.calls.some(([entry]) => entry === later)).toBe(false)
        expect(provider.call).toHaveBeenCalledTimes(1)
    })

    it.each([
        ["ABI bytes", 100, 512, ["function f() view".padEnd(101)], "f"],
        ["ABI structure", 32768, 1, ["function f(uint,uint) view"], "f"],
        ["signature bytes", 21, 512, ["function f() view"], "f()"],
        ["signature structure", 32768, 1, ["function f() view"], "f()"],
    ] as const)("zeros all allowances on overflow of %s", (_, bytes, structure, abi, method) => {
        const budget = new ReadAbiBudget()
        budget.bytes = bytes
        budget.structure = structure
        const parse = spyOn(Fragment, "from")
        const call = evmReadCall({ address: "0x1", abi, method }, budget)
        expect(call.ok === false ? call.error : call.ok).toContain("ABI budget exhausted")
        expect(budget).toMatchObject({ bytes: 0, fragments: 0, structure: 0 })
        expect(parse).not.toHaveBeenCalled()
    })

    it("charges a 511-item signature before parsing it across 32 reads", async () => {
        const method = "f(" + "uint,".repeat(510) + "uint)"
        // One list in the fragment leaves exactly 511 items for the first key.
        const abi = ["function f() view"]
        const parse = spyOn(Interface.prototype, "getFunction")
        const results = await run(Array(32).fill(abi), method)
        expect(parse.mock.calls.filter(([key]) => key === method)).toHaveLength(1)
        for (let i = 1; i < 32; i++) {
            expect(results[i].error).toContain("ABI budget exhausted")
        }
        expect(connect).not.toHaveBeenCalled()
    })

    it("reserves signature bytes before ethers looks up the function", async () => {
        const method = "f()"
        const abi = JSON.stringify(["function f() view"]).padEnd(32766)
        const parse = spyOn(Interface.prototype, "getFunction")
        const results = await run([abi], method)
        expect(results[0].error).toContain("ABI budget exhausted")
        expect(parse).not.toHaveBeenCalled()
    })

    it("reports the shared entry limit when a batch repeats a 14-entry ABI", async () => {
        const abi = [...ABI, ...Array(14 - ABI.length).fill("event E()")]
        const results = await run(Array(32).fill(abi))
        expect(results[8].status).toBe(true)
        expect(results[9].error).toContain("ABI budget exhausted")
        expect(results[9].error).not.toContain("Invalid contract ABI")
        expect(provider.call).toHaveBeenCalledTimes(9)
    })

    it("parses only one set of overloads across 32 refused reads", async () => {
        const abi = Array.from({ length: 128 }, (_, i) =>
            `function f(uint256[${i + 1}]) view returns (uint256)`,
        )
        const parse = spyOn(Fragment, "from")
        const results = await run(Array(32).fill(abi), "f")
        expect(results[0].error).toContain("ambiguous function")
        expect(results[31].error).toContain("fragments")
        expect(parse.mock.calls.filter(([entry]) => typeof entry === "string")).toHaveLength(128)
        expect(connect).not.toHaveBeenCalled()
    })

    it("shares bytes across input formats and resets them for each run", async () => {
        const padded = paddedReadAbi(ABI)
        const results = await run([padded, ABI])
        expect(results[0]).toEqual({ result: 7n, status: true })
        expect(results[1].error).toContain("bytes")
        const small = await run(Array(32).fill(ABI))
        expect(Object.values(small)).toEqual(Array(32).fill({ result: 7n, status: true }))
        expect(provider.call).toHaveBeenCalledTimes(33)
    })

    it("charges structure even when the method is ambiguous", async () => {
        const dense = "function f() view returns (" + "uint,".repeat(254) + "uint)"
        const results = await run([[dense, "function f(uint) view"], [dense]], "f")
        expect(results[0].error).toContain("ambiguous function")
        expect(results[1].error).toContain("too complex")
        expect(connect).not.toHaveBeenCalled()
    })
})

describe("contract_read method lookup", () => {
    const ready = "function isReady() view returns (bool)"

    it.each([ready, "function isReady()", "isReady()", "isReady"])(
        "resolves the method key %s",
        method => {
            const call = evmReadCall({ address: "0x1", abi: [ready], method })
            expect(call.ok && call.fragment.name).toBe("isReady")
        },
    )

    it.each([
        ["a bare declaration", "totalSupply() view returns (uint256)"],
        [
            "a JSON entry without a type",
            {
                name: "totalSupply",
                stateMutability: "view",
                inputs: [],
                outputs: [{ type: "uint256" }],
            },
        ],
    ] as const)("preserves the first result when refusing %s", async (_, entry) => {
        const ready = read("eth", "sepolia")
        Object.assign(ready.task.params, {
            abi: ["function ready() view returns (bool)"],
            method: "ready",
            params: [],
        })
        const supply = read("eth", "sepolia")
        Object.assign(supply.task.params, {
            abi: [entry],
            method: "totalSupply",
            params: [],
        })
        provider.call.mockResolvedValueOnce(
            AbiCoder.defaultAbiCoder().encode(["bool"], [true]),
        )

        const reply = await multichainDispatcher.digest({
            operations: { ready, supply },
        } as any)

        expect(reply).toMatchObject({
            success: true,
            message: "partial_success",
            results: {
                ready: { result: true, status: true },
                supply: { result: "error", error: "Method totalSupply is not in the ABI" },
            },
        })
        expect(provider.call).toHaveBeenCalledTimes(1)
    })

    it.each(["0xc350", "50000", 50000])("reads isReady with JSON gas %p", async gas => {
        const op = read("eth", "sepolia")
        const hinted = {
            type: "function",
            name: "isReady",
            inputs: [],
            outputs: [{ type: "bool", name: "" }],
            stateMutability: "view",
            gas,
        }
        Object.assign(op.task.params, { abi: [hinted], method: "isReady", params: [] })
        provider.call.mockResolvedValue(AbiCoder.defaultAbiCoder().encode(["bool"], [true]))
        expect(await handleContractRead(op, 11155111)).toEqual({ result: true, status: true })
        expect(provider.call).toHaveBeenCalledTimes(1)
    })

    it("sends only the selected function with its gas hint to the SDK", async () => {
        const op = read("eth", "sepolia")
        const hinted = ready + " @50000"
        Object.assign(op.task.params, { abi: [...ABI, hinted], method: "isReady", params: [] })
        provider.call.mockResolvedValue(AbiCoder.defaultAbiCoder().encode(["bool"], [true]))
        expect(await handleContractRead(op, 11155111)).toEqual({ result: true, status: true })
        expect(provider.call).toHaveBeenCalledTimes(1)
        expect(multichain.EVM.prototype.getContractInstance).toHaveBeenCalledWith(
            op.task.params.address,
            JSON.stringify([hinted]),
        )
    })

    it("skips a same-name event before parsing function candidates", () => {
        const event = { type: "event", name: "isReady", inputs: [{ type: "bool" }] }
        const parse = spyOn(Fragment, "from")
        const call = evmReadCall({ address: "0x1", abi: [event, ready], method: "isReady" })
        expect(call.ok).toBe(true)
        expect(parse).not.toHaveBeenCalledWith(event)
    })

    const overloaded = [...ABI, "function balanceOf(address,uint256) view returns (uint256)"]

    it.each([
        [overloaded, "balanceOf(address,uint256)", 2],
        [ABI, "balanceOf(address)", 1],
        [ABI, "0x70a08231", 1],
    ] as const)("resolves %j with %s", (abi, method, count) => {
        const call = evmReadCall({ address: "0x1", abi, method })
        expect(call.ok && call.fragment.inputs.length).toBe(count)
    })

    it("keeps a bare overloaded name ambiguous", () => {
        const call = evmReadCall({ address: "0x1", abi: overloaded, method: "balanceOf" })
        expect(call.ok === false && call.error).toContain("ambiguous function")
    })

    it("stops inspecting candidates at the first matching selector", () => {
        const abi = [
            { type: "event", name: "Other", inputs: Array(513).fill("uint") },
            "function other() view",
            ...ABI,
            "function later(",
        ]
        const lookup = spyOn(Interface.prototype, "getFunction")
        const call = evmReadCall({ address: "0x1", abi, method: "0x70a08231" })
        expect(lookup).not.toHaveBeenCalled()
        expect(call.ok && call.fragment.name).toBe("balanceOf")
    })
})

describe("contract_read arguments and method", () => {
    const OWNER = "0x0000000000000000000000000000000000000002"

    it.each([
        ["a JSON list", JSON.stringify([OWNER])],
        ["a JSON object", JSON.stringify({ owner: OWNER })],
        ["an array", [OWNER]],
    ])("accepts params given as %s", async (_label, params) => {
        const op = read("eth", "sepolia")
        op.task.params.params = params

        const res = await handleContractRead(op, 11155111)

        expect(res).toEqual({ result: 7n, status: true })
        expect(provider.call.mock.calls[0][0]).toMatchObject({
            data: new Interface(ABI).encodeFunctionData("balanceOf", [OWNER]),
        })
    })

    const WITH_TRANSFER = [
        ...ABI,
        "function transfer(address,uint256) returns (bool)",
    ]
    it.each([
        ["null params", null, "Missing contract read params"],
        ["no address", { address: "" }, "Missing contract address"],
        ["no ABI", { abi: undefined }, "Missing contract ABI"],
        ["a malformed ABI", { abi: "{not json" }, "Invalid contract ABI"],
        ["a method missing from the ABI", { method: "connect" }, "is not in the ABI"],
        [
            "a state-changing method",
            { abi: WITH_TRANSFER, method: "transfer" },
            "not a view or pure function",
        ],
        ["unparseable params", { params: "{oops" }, "Invalid contract method params"],
        ["a scalar params value", { params: "5" }, "Invalid contract method params"],
    ])("refuses %s without connecting", async (_label, change, error) => {
        const op = read("eth", "sepolia")
        op.task.params =
            change === null ? null : { ...op.task.params, ...(change as object) }

        const res = await handleContractRead(op, 11155111)

        expect(res).toEqual({
            result: "error",
            error: expect.stringContaining(error as string),
        })
        expect(connect).not.toHaveBeenCalled()
    })
})

describe("contract_read output size", () => {
    const { MAX_READ_ABI_WORDS } = require("./contract_read")

    it.each([
        ["one array", `tuple[${MAX_READ_ABI_WORDS + 1}]`],
        ["nested arrays", "tuple[65][65]"],
        ["zero-length inner arrays", "tuple[0][1000000]"],
    ])("counts empty tuple elements in %s", async (_label, type) => {
        const op = read("eth", "sepolia")
        op.task.params = {
            ...op.task.params,
            abi: [{
                type: "function",
                name: "f",
                stateMutability: "view",
                inputs: [],
                outputs: [{ type, components: [] }],
            }],
            method: "f",
            params: "[]",
        }

        const res = await handleContractRead(op, 11155111)

        expect(res).toEqual({ result: "error", error: expect.stringContaining(`${MAX_READ_ABI_WORDS} words`) })
        expect(connect).not.toHaveBeenCalled()
        expect(provider.call).not.toHaveBeenCalled()
    })

    it("reads a small fixed array of empty tuples", async () => {
        const op = read("eth", "sepolia")
        op.task.params = {
            ...op.task.params,
            abi: [{
                type: "function",
                name: "f",
                stateMutability: "view",
                inputs: [],
                outputs: [
                    { type: "tuple[2]", components: [] },
                    { type: "uint256" },
                ],
            }],
            method: "f",
            params: "[]",
        }

        const res: any = await handleContractRead(op, 11155111)

        expect(res.status).toBe(true)
        expect(res.result[0].length).toBe(2)
        expect(res.result[1]).toBe(7n)
    })

    it.each([
        ["a huge fixed array", "function f() view returns (uint256[10000000])"],
        ["a fixed array of fixed arrays over the cap", "function f() view returns (uint256[100][100])"],
        ["a tuple of large fixed arrays", "function f() view returns ((uint256[3000],uint256[3000]))"],
        ["a huge fixed array input", "function f(uint256[10000000]) view returns (uint256)"],
    ])("refuses %s before connecting", async (_label, signature) => {
        const op = read("eth", "sepolia")
        op.task.params = { ...op.task.params, abi: [signature], method: "f", params: "[]" }
        const started = Date.now()

        const res = await handleContractRead(op, 11155111)

        expect(res).toEqual({ result: "error", error: expect.stringContaining(`${MAX_READ_ABI_WORDS} words`) })
        expect(connect).not.toHaveBeenCalled()
        expect(Date.now() - started).toBeLessThan(1000)
    })

    it("reads outputs within the cap, several of them as a list", async () => {
        provider.call.mockImplementation(async () =>
            AbiCoder.defaultAbiCoder().encode(["uint256[2]", "bool"], [[1n, 2n], true]),
        )
        const op = read("eth", "sepolia")
        op.task.params = {
            ...op.task.params,
            abi: ["function f() view returns (uint256[2], bool)"],
            method: "f",
            params: "[]",
        }

        const res: any = await handleContractRead(op, 11155111)

        expect(res.status).toBe(true)
        expect([...res.result[0]]).toEqual([1n, 2n])
        expect(res.result[1]).toBe(true)
    })

    it("refuses an empty tuple array of any length before connecting", async () => {
        const op = read("eth", "sepolia")
        op.task.params = { ...op.task.params, abi: ["function f() view returns (()[100000])"], method: "f", params: "[]" }

        const res = await handleContractRead(op, 11155111)

        expect(res).toEqual({ result: "error", error: expect.stringContaining(`${MAX_READ_ABI_WORDS} words`) })
        expect(connect).not.toHaveBeenCalled()
    })

    it("refuses an empty reply without decoding it", async () => {
        provider.call.mockImplementation(async () => "0x")
        const decode = spyOn(Interface.prototype, "decodeFunctionResult")

        const res = await handleContractRead(read("eth", "sepolia"), 11155111)

        expect(res).toEqual({ result: "error", error: expect.stringContaining("returned no data") })
        expect(decode).not.toHaveBeenCalled()
        expect(provider.destroy).toHaveBeenCalledTimes(1)
    })
})

describe("contract_read reply size and decode cost", () => {
    const { MAX_READ_REPLY_BYTES } = require("./abiDecodeCost")
    const word = (n: number) => n.toString(16).padStart(64, "0")
    const arrayRead = () => {
        const op = read("eth", "sepolia")
        op.task.params = {
            ...op.task.params,
            abi: ["function f() view returns (uint256[])", "function g() view returns (uint256[][])"],
            method: "f",
            params: "[]",
        }
        return op
    }

    it("refuses a dynamic array reply over the byte cap without decoding it", async () => {
        const elements = MAX_READ_REPLY_BYTES / 32
        provider.call.mockImplementation(async () =>
            AbiCoder.defaultAbiCoder().encode(["uint256[]"], [Array.from({ length: elements }, () => 1n)]),
        )
        const decode = spyOn(Interface.prototype, "decodeFunctionResult")

        const res = await handleContractRead(arrayRead(), 11155111)

        expect(res).toEqual({ result: "error", error: expect.stringContaining(`${MAX_READ_REPLY_BYTES} bytes`) })
        expect(decode).not.toHaveBeenCalled()
        expect(provider.destroy).toHaveBeenCalledTimes(1)
    })

    it("refuses a small reply whose offsets point many elements at the same data", async () => {
        // 500 offsets to one 500-word array: 32 KiB that ethers spends about a second on
        const n = 500
        provider.call.mockImplementation(
            async () => "0x" + word(32) + word(n) + word(n * 32).repeat(n) + word(n) + word(7).repeat(n),
        )
        const decode = spyOn(Interface.prototype, "decodeFunctionResult")
        const op = arrayRead()
        op.task.params.method = "g"
        const started = Date.now()

        const res = await handleContractRead(op, 11155111)

        expect(res).toEqual({ result: "error", error: expect.stringContaining("too costly to decode") })
        expect(decode).not.toHaveBeenCalled()
        expect(Date.now() - started).toBeLessThan(200)
    })

    it("refuses a reply that does not decode as the outputs", async () => {
        provider.call.mockImplementation(async () => "0x" + word(32) + word(1000))
        const decode = spyOn(Interface.prototype, "decodeFunctionResult")

        const res = await handleContractRead(arrayRead(), 11155111)

        expect(res).toEqual({ result: "error", error: expect.stringContaining("does not match") })
        expect(decode).not.toHaveBeenCalled()
    })

    it("decodes a dynamic array of a thousand elements", async () => {
        const values = Array.from({ length: 1000 }, (_, i) => BigInt(i))
        provider.call.mockImplementation(async () => AbiCoder.defaultAbiCoder().encode(["uint256[]"], [values]))

        const res: any = await handleContractRead(arrayRead(), 11155111)

        expect(res.status).toBe(true)
        expect([...res.result]).toEqual(values)
    })
})

describe("EVM read argument budget", () => {
    const call = (params: unknown, budget = new ReadAbiBudget()) =>
        evmReadCall({ address: "0x1", abi: ["function f(uint256[][]) view"], method: "f", params }, budget)

    it("bounds argument bytes, nesting, array length and total elements in both forms", () => {
        let deep: unknown = []
        for (let i = 0; i < 12; i++) deep = [deep]
        for (const value of [
            ["é".repeat(9000)],
            deep,
            [Array(257).fill(1)],
            [Array.from({ length: 8 }, () => Array(140).fill(1))],
        ]) {
            expect(call(value).ok).toBe(false)
            expect(call(JSON.stringify(value)).ok).toBe(false)
        }
    })

    it("charges malformed JSON before parsing and shares encoding work across reads", () => {
        const budget = new ReadAbiBudget()
        budget.bytes = 100
        expect(call(" ".repeat(110), budget).ok).toBe(false)
        expect(budget.bytes).toBe(0)

        const shared = new ReadAbiBudget()
        const values = [Array.from({ length: 3 }, () => Array(180).fill(1))]
        expect(call(values, shared).ok).toBe(true)
        expect(call(JSON.stringify(values), shared).ok).toBe(false)
    })
})
