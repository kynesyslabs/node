/**
 * Contract reads bound EVM revert errors, EVM HTTP reply size and timeouts,
 * and Aptos read budgets, timeouts, reply bytes, and decoded reply shapes.
 * XM op results carry bounded error text whether an executor throws or
 * returns it; reads follow no HTTP redirect, are charged by wire and decoded
 * size, and the default Aptos export uses the same bounded read.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, jest, mock, spyOn } from "bun:test"
import http from "node:http"
import { gzipSync } from "node:zlib"
import { AbiCoder, Interface } from "ethers"
import { MAX_READ_TX_REPLY_BYTES, ReadAbiBudget } from "../readAbiBudget"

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

const { evmProviders } = await import("sdk/localsdk/multichain/configs/evmProviders")
const { chainProviders } = await import("sdk/localsdk/multichain/configs/chainProviders")
const { default: xmParser } = await import("../XMParser")
const { default: handleContractRead, createBoundedEvmProvider } = await import("./contract_read")
const { default: handleAptosContractRead, handleAptosContractReadRest } = await import("./aptos_contract_read")

type Handler = (req: http.IncomingMessage, res: http.ServerResponse, body: string) => void

let server: http.Server
let baseUrl: string
let handler: Handler = (_req, res) => {
    res.writeHead(404)
    res.end()
}
let requestCount = 0
const openSockets = new Set<http.ServerResponse>()

const savedEvmUrl = evmProviders.eth.sepolia
const savedAptosUrl = chainProviders.aptos.testnet

function evmOp(): any {
    return {
        chain: "eth",
        subchain: "sepolia",
        is_evm: true,
        task: {
            type: "contract_read",
            params: {
                address: "0x0000000000000000000000000000000000000001",
                abi: ["function balanceOf(address) view returns (uint256)"],
                method: "balanceOf",
                params: ["0x0000000000000000000000000000000000000002"],
            },
        },
    }
}

function aptosOp(overrides: Record<string, unknown> = {}): any {
    return {
        chain: "aptos",
        subchain: "testnet",
        is_evm: false,
        task: {
            type: "contract_read",
            params: {
                moduleAddress: "0x1",
                moduleName: "coin",
                functionName: "balance",
                args: ["0x1"],
                typeArguments: ["0x1::aptos_coin::AptosCoin"],
                ...overrides,
            },
        },
    }
}

beforeAll(async () => {
    server = http.createServer((req, res) => {
        requestCount++
        openSockets.add(res)
        res.on("close", () => openSockets.delete(res))
        let body = ""
        req.on("data", chunk => {
            body += chunk.toString("utf8")
        })
        req.on("end", () => handler(req, res, body))
    })
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve))
    const addr = server.address() as { port: number }
    baseUrl = `http://127.0.0.1:${addr.port}`
    evmProviders.eth.sepolia = baseUrl
    chainProviders.aptos.testnet = baseUrl
})

afterEach(() => {
    jest.restoreAllMocks()
    requestCount = 0
    for (const res of openSockets) {
        try {
            res.destroy()
        } catch {
            // ignore
        }
    }
    openSockets.clear()
})

afterAll(async () => {
    evmProviders.eth.sepolia = savedEvmUrl
    chainProviders.aptos.testnet = savedAptosUrl
    await new Promise<void>(resolve => server.close(() => resolve()))
})

function respondJsonRpc(
    res: http.ServerResponse,
    body: string,
    answer: (rpc: { id: unknown; method: string }) => Record<string, unknown>,
) {
    const parsed = JSON.parse(body)
    const reply = Array.isArray(parsed)
        ? parsed.map(item => ({ jsonrpc: "2.0", id: item.id, ...answer(item) }))
        : { jsonrpc: "2.0", id: parsed.id, ...answer(parsed) }
    res.writeHead(200, { "content-type": "application/json" })
    res.end(JSON.stringify(reply))
}

describe("EVM contract_read HTTP and error bounds", () => {
    it("reads a normal EVM view call over HTTP", async () => {
        const encoded = AbiCoder.defaultAbiCoder().encode(["uint256"], [42n])
        handler = (_req, res, body) =>
            respondJsonRpc(res, body, rpc => ({
                result: rpc.method === "eth_chainId" ? "0xaa36a7" : encoded,
            }))

        const res = await handleContractRead(evmOp(), 11155111, new ReadAbiBudget())
        expect(res).toEqual({ result: 42n, status: true })
    })

    it("returns a short bounded error without raw hex when an EVM read reverts with large data", async () => {
        const hugeRevertHex = "0x12345678" + "ab".repeat(512 * 1024)
        handler = (_req, res, body) =>
            respondJsonRpc(res, body, rpc =>
                rpc.method === "eth_chainId"
                    ? { result: "0xaa36a7" }
                    : { error: { code: 3, message: "execution reverted", data: hugeRevertHex } },
            )

        const res = await handleContractRead(evmOp(), 11155111, new ReadAbiBudget())
        expect(res.result).toBe("error")
        expect(typeof res.error).toBe("string")
        expect((res.error as string).length).toBeLessThanOrEqual(512)
        expect(res.error).not.toContain("abababab")
    })

    it("caps a reverting EVM Error(string) reason and omits raw hex data", async () => {
        const longReason = "R".repeat(10_000)
        const revertData =
            "0x08c379a0" + AbiCoder.defaultAbiCoder().encode(["string"], [longReason]).slice(2)
        handler = (_req, res, body) =>
            respondJsonRpc(res, body, rpc =>
                rpc.method === "eth_chainId"
                    ? { result: "0xaa36a7" }
                    : { error: { code: 3, message: "execution reverted", data: revertData } },
            )

        const res = await handleContractRead(evmOp(), 11155111, new ReadAbiBudget())
        expect(res.result).toBe("error")
        expect(typeof res.error).toBe("string")
        expect((res.error as string).length).toBeLessThanOrEqual(512)
        expect(res.error).toContain("execution reverted")
        expect(res.error).not.toContain("0x08c379a0")
    })

    it("refuses a slow EVM HTTP reply once the timeout elapses", async () => {
        handler = (_req, res) => {
            res.writeHead(200, { "content-type": "application/json" })
            res.write("{")
        }

        const started = Date.now()
        const res = await (handleContractRead as any)(evmOp(), 11155111, new ReadAbiBudget(), 150)
        const elapsed = Date.now() - started

        expect(res.result).toBe("error")
        expect(res.error).toContain("timed out")
        expect(elapsed).toBeLessThan(2000)
    })

    it("caps unbounded errors caught by XMParser.execute", async () => {
        spyOn(xmParser, "executeOperation").mockRejectedValueOnce(
            new Error(`call failed (data="0x${"cd".repeat(10_000)}", reason="${"Z".repeat(5000)}")`),
        )
        const results = await xmParser.execute(
            { operations: { op1: evmOp() } } as any,
            new ReadAbiBudget(),
        )
        expect(results.op1.result).toBe("error")
        expect(results.op1.error!.length).toBeLessThanOrEqual(512)
        expect(results.op1.error).not.toContain("cdcdcdcd")
    })
})

describe("Aptos contract_read HTTP, decoded shape, and budget bounds", () => {
    it("reads a normal Aptos view call over HTTP", async () => {
        handler = (_req, res) => {
            res.writeHead(200, { "content-type": "application/json" })
            res.end(JSON.stringify(["12345"]))
        }

        const res = await handleContractRead(aptosOp(), 0, new ReadAbiBudget())
        expect(res).toEqual({ result: ["12345"], status: "success" })
    })

    it("refuses an oversized Aptos HTTP reply", async () => {
        handler = (_req, res) => {
            res.writeHead(200, { "content-type": "application/json" })
            res.end(JSON.stringify(["a".repeat(200_000)]))
        }

        const res: any = await handleContractRead(aptosOp(), 0, new ReadAbiBudget())
        expect(res.status).not.toBe("success")
        expect(res.result).toBe("error")
        expect(typeof res.error).toBe("string")
        expect(res.error.length).toBeLessThanOrEqual(512)
    })

    it("refuses a slow Aptos reply once the timeout elapses", async () => {
        handler = (_req, res) => {
            res.writeHead(200, { "content-type": "application/json" })
            res.write("[")
        }

        const started = Date.now()
        const res: any = await (handleAptosContractReadRest as any)(
            aptosOp(),
            new ReadAbiBudget(),
            150,
        )
        const elapsed = Date.now() - started

        expect(res.status).not.toBe("success")
        expect(res.result).toBe("error")
        expect(res.error).toContain("timed out")
        expect(elapsed).toBeLessThan(2000)
    })

    it("refuses an Aptos reply with too many elements or excessive nesting", async () => {
        handler = (_req, res) => {
            res.writeHead(200, { "content-type": "application/json" })
            res.end(JSON.stringify(Array.from({ length: 5000 }, () => 1)))
        }
        const manyRes: any = await handleContractRead(aptosOp(), 0, new ReadAbiBudget())
        expect(manyRes.result).toBe("error")
        expect(manyRes.error).toContain("elements")

        let nested: unknown = 1
        for (let i = 0; i < 20; i++) nested = [nested]
        handler = (_req, res) => {
            res.writeHead(200, { "content-type": "application/json" })
            res.end(JSON.stringify(nested))
        }
        const deepRes: any = await handleContractRead(aptosOp(), 0, new ReadAbiBudget())
        expect(deepRes.result).toBe("error")
    })

    it("bounds an oversized Aptos HTTP 400 error body", async () => {
        handler = (_req, res) => {
            res.writeHead(400, { "content-type": "application/json" })
            res.end(JSON.stringify({ message: "E".repeat(10_000) }))
        }

        const res: any = await handleContractRead(aptosOp(), 0, new ReadAbiBudget())
        expect(res.status).toBe("failed")
        expect(typeof res.error).toBe("string")
        expect(res.error.length).toBeLessThanOrEqual(512)
    })

    it("shares ReadAbiBudget across Aptos reads in a single transaction", async () => {
        const chunk = "x".repeat(60 * 1024)
        handler = (_req, res) => {
            res.writeHead(200, { "content-type": "application/json" })
            res.end(JSON.stringify([chunk]))
        }

        const operations: Record<string, any> = {}
        for (let i = 0; i < 8; i++) operations[`r${i}`] = aptosOp()

        const results = await xmParser.execute({ operations } as any, new ReadAbiBudget())
        expect(results.r0.status).toBe("success" as any)
        expect(results.r3.status).toBe("success" as any)
        expect(results.r4.result).toBe("error")
        expect(results.r7.result).toBe("error")
        // Once the reply budget is exhausted, remaining reads do not hit the network.
        expect(requestCount).toBeLessThan(8)
    })
})

describe("EVM contract_read fetches only the configured RPC, within the reply budget", () => {
    const CONTRACT = "0x0000000000000000000000000000000000000001"
    const HOLDER = "0x0000000000000000000000000000000000000002"
    const BIG = 200 * 1024
    let offchainHits = 0

    beforeEach(() => {
        offchainHits = 0
    })

    // Every eth_call reverts with an EIP-3668 OffchainLookup naming a URL on
    // the same server; a request to that URL is counted, never answered with data.
    function offchainLookupRpc(): Handler {
        const revert =
            "0x556f1830" +
            AbiCoder.defaultAbiCoder()
                .encode(
                    ["address", "string[]", "bytes", "bytes4", "bytes"],
                    [CONTRACT, [`${baseUrl}/offchain/{sender}/{data}.json`], "0x", "0x12345678", "0x"],
                )
                .slice(2)
        return (req, res, body) => {
            if (req.url?.startsWith("/offchain/")) {
                offchainHits++
                res.writeHead(404)
                res.end()
                return
            }
            respondJsonRpc(res, body, rpc =>
                rpc.method === "eth_call"
                    ? { error: { code: 3, message: "execution reverted", data: revert } }
                    : { result: "0xaa36a7" },
            )
        }
    }

    it("refuses a value past the method's inputs (call overrides) before any request", async () => {
        handler = offchainLookupRpc()
        const op = evmOp()
        op.task.params.params = [HOLDER, { enableCcipRead: true }]

        const res = await handleContractRead(op, 11155111, new ReadAbiBudget())

        expect(res).toEqual({ result: "error", error: "Expected 1 contract method params" })
        expect(requestCount).toBe(0)
        expect(offchainHits).toBe(0)
    })

    it("does not follow an OffchainLookup revert to its URLs, even when a call asks for it", async () => {
        handler = offchainLookupRpc()
        const done = new AbortController()
        const provider = createBoundedEvmProvider(baseUrl, 11155111, 256 * 1024, 2000, new ReadAbiBudget(), done.signal)
        const data = new Interface(["function balanceOf(address) view returns (uint256)"])
            .encodeFunctionData("balanceOf", [HOLDER])
        try {
            await expect(provider.call({ to: CONTRACT, data, enableCcipRead: true })).rejects.toMatchObject({
                code: "CALL_EXCEPTION",
            })
        } finally {
            provider.destroy()
            done.abort()
        }
        expect(offchainHits).toBe(0)
        expect(requestCount).toBe(1)
    })

    it.each([
        ["the contract address", { address: "a.b.c.vitalik.eth" }],
        ["an address argument", { params: ["a.b.c.vitalik.eth"] }],
    ])("resolves no ENS name in %s: the read fails before any request", async (_label, patch) => {
        // Would answer each ENS registry lookup with "no resolver here"
        handler = (_req, res, body) => respondJsonRpc(res, body, () => ({ result: "0x" + "00".repeat(32) }))
        const unhandled = jest.fn()
        process.on("unhandledRejection", unhandled)
        const op = evmOp()
        Object.assign(op.task.params, patch)
        try {
            const res = await handleContractRead(op, 11155111, new ReadAbiBudget())
            await new Promise(resolve => setTimeout(resolve, 20))

            expect(res.result).toBe("error")
            expect(res.error).toContain("ENS")
            expect(requestCount).toBe(0)
            expect(unhandled).not.toHaveBeenCalled()
        } finally {
            process.off("unhandledRejection", unhandled)
        }
    })

    it.each([
        [
            "an HTTP 500 reply",
            (res: http.ServerResponse) => {
                res.writeHead(500, { "content-type": "text/plain" })
                res.end("E".repeat(BIG))
            },
        ],
        [
            "a JSON-RPC error reply",
            (res: http.ServerResponse, body: string) =>
                respondJsonRpc(res, body, () => ({ error: { code: -32000, message: "M".repeat(BIG) } })),
        ],
        [
            "a gzip JSON-RPC error reply, by its decoded size",
            (res: http.ServerResponse, body: string) => {
                const reply = { jsonrpc: "2.0", id: JSON.parse(body).id, error: { code: -32000, message: "M".repeat(BIG) } }
                res.writeHead(200, { "content-type": "application/json", "content-encoding": "gzip" })
                res.end(gzipSync(JSON.stringify(reply)))
            },
        ],
    ])("charges %s to the transaction's reply budget", async (_label, reply) => {
        handler = (_req, res, body) => reply(res, body)
        const budget = new ReadAbiBudget()

        const res = await handleContractRead(evmOp(), 11155111, budget)

        expect(res.result).toBe("error")
        expect(budget.replyBytes).toBeLessThanOrEqual(MAX_READ_TX_REPLY_BYTES - BIG)
    })

    it("charges a successful read the bytes of its HTTP reply", async () => {
        const encoded = AbiCoder.defaultAbiCoder().encode(["uint256"], [42n])
        let replied = 0
        handler = (_req, res, body) => {
            const reply = JSON.stringify({ jsonrpc: "2.0", id: JSON.parse(body).id, result: encoded })
            replied += Buffer.byteLength(reply)
            res.writeHead(200, { "content-type": "application/json" })
            res.end(reply)
        }
        const budget = new ReadAbiBudget()

        const res = await handleContractRead(evmOp(), 11155111, budget)

        expect(res).toEqual({ result: 42n, status: true })
        expect(replied).toBeGreaterThan(0)
        expect(MAX_READ_TX_REPLY_BYTES - budget.replyBytes).toBe(replied)
    })

    it("exhausts the budget on a reply over it, so the next read sends no request", async () => {
        const revert = "0x12345678" + "ef".repeat(300 * 1024)
        handler = (_req, res, body) =>
            respondJsonRpc(res, body, () => ({ error: { code: 3, message: "execution reverted", data: revert } }))
        const budget = new ReadAbiBudget()

        const first = await handleContractRead(evmOp(), 11155111, budget)
        expect(first.result).toBe("error")
        expect(first.error).not.toContain("efefefef")
        expect(budget.replyBytes).toBe(0)

        const sent = requestCount
        const second = await handleContractRead(evmOp(), 11155111, budget)
        expect(second.result).toBe("error")
        expect(second.error).toContain("ABI budget exhausted")
        expect(requestCount).toBe(sent)
    })

    it("leaves no RPC request open once a read has timed out", async () => {
        handler = (_req, res) => {
            res.writeHead(200, { "content-type": "application/json" })
            res.write("{")
        }

        const res = await (handleContractRead as any)(evmOp(), 11155111, new ReadAbiBudget(), 150)
        expect(res.error).toContain("timed out")
        const deadline = Date.now() + 1000
        while (openSockets.size > 0 && Date.now() < deadline) {
            await new Promise(resolve => setTimeout(resolve, 10))
        }
        expect(openSockets.size).toBe(0)
    })
})

async function waitForNoOpenRequest(): Promise<void> {
    const deadline = Date.now() + 1000
    while (openSockets.size > 0 && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 10))
    }
}

// A gzip reply whose header carries `pad` bytes of FEXTRA data: its wire size
// is far over its decoded size.
function paddedGzip(text: string, pad: number): Buffer {
    const gz = gzipSync(text)
    const header = Buffer.from(gz.subarray(0, 10))
    header[3] |= 0x04
    const xlen = Buffer.alloc(2)
    xlen.writeUInt16LE(pad)
    return Buffer.concat([header, xlen, Buffer.alloc(pad, 0x41), gz.subarray(10)])
}

describe("XM op results carry bounded error text, whatever the executor", () => {
    it("caps error text that a contract read returns, quoting the caller's input", async () => {
        const evm = evmOp()
        evm.task.params.method = "m".repeat(200_000)
        const aptos = aptosOp()
        aptos.subchain = "s".repeat(200_000)
        const evmChain = evmOp()
        evmChain.is_evm = false
        evmChain.chain = "c".repeat(200_000)

        const results = await xmParser.execute(
            { operations: { evm, aptos, evmChain } } as any,
            new ReadAbiBudget(),
        )

        for (const name of ["evm", "aptos", "evmChain"]) {
            expect(results[name].result).toBe("error")
            expect(typeof results[name].error).toBe("string")
            expect(String(results[name].error).length).toBeLessThanOrEqual(512)
        }
        expect(requestCount).toBe(0)
    })

    it("caps returned error text and large error values, and keeps a small error object", async () => {
        const small = { code: 400, message: "invalid input" }
        spyOn(xmParser, "executeOperation")
            .mockResolvedValueOnce({ result: "error", error: "E".repeat(1_000_000) })
            .mockResolvedValueOnce({ status: "failed", error: { message: "M".repeat(100_000), big: 10n } })
            .mockResolvedValueOnce({ status: "failed", error: small })
            .mockResolvedValueOnce({ result: "ok", status: true })

        const results: any = await xmParser.execute(
            { operations: { a: evmOp(), b: evmOp(), c: evmOp(), d: evmOp() } } as any,
            new ReadAbiBudget(),
        )

        expect(results.a.error.length).toBeLessThanOrEqual(512)
        expect(typeof results.b.error).toBe("string")
        expect(results.b.error.length).toBeLessThanOrEqual(512)
        expect(results.c).toEqual({ status: "failed", error: small })
        expect(results.d).toEqual({ result: "ok", status: true })
        expect(JSON.stringify(results).length).toBeLessThan(4 * 512)
    })
})

describe("Contract reads use only the configured RPC URL", () => {
    let movedHits = 0
    beforeEach(() => {
        movedHits = 0
    })

    // The configured URL answers 307 to /moved, which answers like a working node.
    function redirectingRpc(movedReply: Handler): Handler {
        return (req, res, body) => {
            if (req.url?.startsWith("/moved")) {
                movedHits++
                movedReply(req, res, body)
                return
            }
            res.writeHead(307, { location: `${baseUrl}/moved${req.url ?? ""}` })
            res.end()
        }
    }

    it("does not follow an EVM RPC redirect", async () => {
        const encoded = AbiCoder.defaultAbiCoder().encode(["uint256"], [7n])
        handler = redirectingRpc((_req, res, body) => respondJsonRpc(res, body, () => ({ result: encoded })))

        const res = await handleContractRead(evmOp(), 11155111, new ReadAbiBudget())

        expect(res.result).toBe("error")
        expect(movedHits).toBe(0)
    })

    it("does not follow an Aptos node redirect", async () => {
        handler = redirectingRpc((_req, res) => {
            res.writeHead(200, { "content-type": "application/json" })
            res.end(JSON.stringify(["7"]))
        })

        const res: any = await handleContractRead(aptosOp(), 0, new ReadAbiBudget())

        expect(res.status).not.toBe("success")
        expect(movedHits).toBe(0)
    })
})

describe("Aptos reads charge the reply budget by wire and decoded size", () => {
    const PAD = 60 * 1024

    it("charges a gzip view reply at least its wire size", async () => {
        const wire = paddedGzip(JSON.stringify(["1"]), PAD)
        handler = (_req, res) => {
            res.writeHead(200, { "content-type": "application/json", "content-encoding": "gzip" })
            res.end(wire)
        }
        const budget = new ReadAbiBudget()

        const res = await handleContractRead(aptosOp(), 0, budget)

        expect(res).toEqual({ result: ["1"], status: "success" })
        expect(MAX_READ_TX_REPLY_BYTES - budget.replyBytes).toBeGreaterThanOrEqual(wire.byteLength)
    })

    it("charges a gzip error reply at least its wire size", async () => {
        const wire = paddedGzip(JSON.stringify({ message: "bad input" }), PAD)
        handler = (_req, res) => {
            res.writeHead(400, { "content-type": "application/json", "content-encoding": "gzip" })
            res.end(wire)
        }
        const budget = new ReadAbiBudget()

        const res: any = await handleContractRead(aptosOp(), 0, budget)

        expect(res).toEqual({ status: "failed", error: { message: "bad input" } })
        expect(MAX_READ_TX_REPLY_BYTES - budget.replyBytes).toBeGreaterThanOrEqual(wire.byteLength)
    })
})

describe("The default Aptos contract read export uses the bounded read", () => {
    it("reads over the bounded HTTP read and charges the reply budget", async () => {
        const paths: string[] = []
        handler = (req, res) => {
            paths.push(`${req.method} ${req.url}`)
            res.writeHead(200, { "content-type": "application/json" })
            res.end(JSON.stringify(["12345"]))
        }
        const budget = new ReadAbiBudget()

        const res = await handleAptosContractRead(aptosOp(), budget)

        expect(res).toEqual({ result: ["12345"], status: true })
        expect(paths).toEqual(["POST /view"])
        expect(budget.replyBytes).toBeLessThan(MAX_READ_TX_REPLY_BYTES)
    })

    it("leaves no request open once a read has timed out", async () => {
        handler = (_req, res) => {
            res.writeHead(200, { "content-type": "application/json" })
            res.write("[")
        }

        const res: any = await handleAptosContractRead(aptosOp(), new ReadAbiBudget(), 150)

        expect(res.error).toContain("timed out")
        await waitForNoOpenRequest()
        expect(openSockets.size).toBe(0)
    })
})

describe("Aptos balance reads", () => {
    const balance = (coinType = "0x1::aptos_coin::AptosCoin", address = "0x1") => ({
        ...aptosOp(),
        task: { type: "balance_query", params: { address, coinType } },
    })

    it("uses the coin balance view and shares the parser's request and reply budget", async () => {
        const budget = new ReadAbiBudget()
        const initial = { ...budget }
        const bodies: unknown[] = []
        handler = (req, res, body) => {
            bodies.push([req.url, JSON.parse(body)])
            res.end('["123"]')
        }
        for (const coin of ["0x1::aptos_coin::AptosCoin", "0xabc::other_coin::Coin",
            "0xabc::lp_coin::LP<0x1::aptos_coin::AptosCoin, 0xdef::usdc::USDC, 0xabc::curves::Uncorrelated>"]) {
            expect(await xmParser.executeOperation(balance(coin), budget)).toEqual({ result: "123", status: true })
            expect(bodies.at(-1)).toEqual(["/view", {
                function: "0x1::coin::balance", type_arguments: [coin], arguments: ["0x1"],
            }])
        }
        expect(budget.bytes).toBeLessThan(initial.bytes)
        expect(budget.fragments).toBe(initial.fragments - 3)
        expect(budget.replyBytes).toBeLessThan(initial.replyBytes)
        budget.replyBytes = 0
        expect((await xmParser.executeOperation(balance(), budget)).result).toBe("error")
        expect(requestCount).toBe(3)
    })

    it("checks input and configured networks before requesting", async () => {
        handler = (_, res) => res.end("[]")
        const nested = (depth: number) =>
            "0xa::m::W<".repeat(depth) + "0x1::aptos_coin::AptosCoin" + ">".repeat(depth)
        for (const op of [balance("invalid"), balance(undefined, "not-an-address"),
            balance("0x1::coin::C<"), balance("0x1::coin::C<0x1::a::B>x"), balance("0x1::coin::C<u64"),
            balance(nested(5)), balance(`0xa::m::W<${Array(9).fill("u8").join(",")}>`),
            balance("0xa::m::" + "W".repeat(1100)),
            { ...balance(), subchain: "constructor" }]) {
            expect((await xmParser.executeOperation(op)).result).toBe("error")
        }
        expect(requestCount).toBe(0)
    })

    it("bounds replies, refuses redirects and keeps errors private", async () => {
        const budget = new ReadAbiBudget()
        budget.replyBytes = 32
        handler = (_, res) => res.end(JSON.stringify(["1".repeat(80)]))
        expect((await xmParser.executeOperation(balance(), budget)).result).toBe("error")
        expect(budget.replyBytes).toBe(0)
        handler = (_, res) => {
            res.writeHead(302, { Location: baseUrl + "/other" })
            res.end("private")
        }
        const failure = await xmParser.executeOperation(balance())
        expect(failure.result).toBe("error")
        expect(failure.error).not.toContain("private")
        expect(failure.error).not.toContain(baseUrl)
        expect(requestCount).toBe(2)
        handler = (_, res) => res.end('["invalid"]')
        expect((await xmParser.executeOperation(balance())).result).toBe("error")
    })

    it("aborts a pending balance request", async () => {
        const { default: query } = await import("./aptos_balance_query")
        handler = () => {}
        expect((await query(balance(), new ReadAbiBudget(), 100)).result).toBe("error")
        expect(requestCount).toBe(1)
        await waitForNoOpenRequest()
    })
})
