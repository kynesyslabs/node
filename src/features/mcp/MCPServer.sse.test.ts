// The SSE transport end to end with the SDK's own client: the tool list must
// carry JSON Schema a client can read, and a tool call posted to /message
// must come back with its result.
import { afterEach, describe, expect, it, mock } from "bun:test"
import net from "node:net"
import { z } from "zod"

const quiet = { info: () => {}, warning: () => {}, warn: () => {}, error: () => {}, debug: () => {}, custom: () => {}, only: () => {} }
mock.module("@/utilities/logger", () => ({ default: quiet }))
mock.module("src/utilities/logger", () => ({ default: quiet }))

const { MCPServerManager } = await import("./MCPServer")
const { Client } = await import("@modelcontextprotocol/sdk/client/index.js")
const { SSEClientTransport } = await import("@modelcontextprotocol/sdk/client/sse.js")

async function freePort(): Promise<number> {
    const s = net.createServer()
    await new Promise<void>(r => s.listen(0, "127.0.0.1", () => r()))
    const port = (s.address() as net.AddressInfo).port
    await new Promise<void>(r => s.close(() => r()))
    return port
}

const stops: (() => Promise<void>)[] = []
afterEach(async () => {
    for (const stop of stops.splice(0).reverse()) await stop().catch(() => {})
})

async function startServer() {
    const port = await freePort()
    const mcp = new MCPServerManager({
        name: "test",
        version: "0.0.0",
        transport: { type: "sse", port, host: "127.0.0.1" },
    })
    mcp.registerTool({
        name: "ping",
        description: "no parameters",
        inputSchema: z.object({}),
        handler: async () => ({ pong: true }),
    })
    mcp.registerTool({
        name: "add",
        description: "adds two numbers",
        inputSchema: z.object({ a: z.number(), b: z.number().optional() }),
        handler: async ({ a, b }: { a: number; b?: number }) => ({ sum: a + (b ?? 0) }),
    })
    await mcp.start()
    stops.push(() => mcp.stop())
    return port
}

async function connect(port: number) {
    const client = new Client({ name: "probe", version: "0.0.0" })
    await client.connect(new SSEClientTransport(new URL(`http://127.0.0.1:${port}/sse`)))
    stops.push(() => client.close())
    return client
}

describe("MCP server over SSE", () => {
    it("lists tools with a JSON Schema for their arguments", async () => {
        const client = await connect(await startServer())
        const { tools } = await client.listTools()
        const add = tools.find(t => t.name === "add")!
        expect(add.inputSchema.type).toBe("object")
        expect(add.inputSchema.properties).toEqual({
            a: { type: "number" },
            b: { type: "number" },
        })
        expect(add.inputSchema.required).toEqual(["a"])
    }, 15_000)

    it("answers a tool call posted to /message", async () => {
        const client = await connect(await startServer())
        const res = await client.callTool({ name: "add", arguments: { a: 2, b: 3 } })
        expect(res.content).toEqual([{ type: "text", text: JSON.stringify({ sum: 5 }) }])
    }, 15_000)

    it("runs a tool without parameters when the call carries no arguments", async () => {
        const client = await connect(await startServer())
        const res = await client.callTool({ name: "ping" })
        expect(res.content).toEqual([{ type: "text", text: JSON.stringify({ pong: true }) }])
    }, 15_000)

    it("serves a second client after the first one disconnects", async () => {
        const port = await startServer()
        const first = await connect(port)
        await first.close()
        await Bun.sleep(100)
        const second = await connect(port)
        const res = await second.callTool({ name: "add", arguments: { a: 1 } })
        expect(res.content).toEqual([{ type: "text", text: JSON.stringify({ sum: 1 }) }])
    }, 15_000)
})
