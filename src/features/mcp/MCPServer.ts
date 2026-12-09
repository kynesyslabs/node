/**
 * MCP Server Manager for Demos Network
 *
 * This class provides a unified interface to manage MCP (Model Context Protocol) servers
 * for the Demos Network node. It handles server lifecycle, tool registration, and
 * communication with MCP clients.
 */

import { Server } from "@modelcontextprotocol/sdk/server/index.js"
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js"
import { SSEServerTransport } from "@modelcontextprotocol/sdk/server/sse.js"
import { toJsonSchemaCompat } from "@modelcontextprotocol/sdk/server/zod-json-schema-compat.js"
import {
    CallToolRequestSchema,
    ListToolsRequestSchema,
    Tool,
    ServerCapabilities,
} from "@modelcontextprotocol/sdk/types.js"
import { z } from "zod"
import log from "@/utilities/logger"
import express from "express"
import helmet from "helmet"
import cors from "cors"
import http from "http"

export type MCPTransportType = "stdio" | "sse"

// The SDK's converter, typed loosely: checking our zod types against its
// zod v3/v4 union overflows the compiler (TS2589).
const zodToJsonSchema = toJsonSchemaCompat as (
    schema: unknown,
) => Record<string, unknown>

/** Concurrent SSE sessions; each holds a Server and an open response. */
const MAX_SSE_SESSIONS = 16

export interface MCPServerConfig {
    name: string
    version: string
    description?: string
    capabilities?: Partial<ServerCapabilities>
    transport?: {
        type: MCPTransportType
        port?: number
        host?: string
    }
}

export interface MCPTool {
    name: string
    description: string
    /** An object schema: MCP tool arguments are a JSON object. */
    inputSchema: z.AnyZodObject
    handler: (args: any) => Promise<any>
}

/**
 * MCPServerManager - Manages MCP server lifecycle and tool registration
 *
 * This class provides methods to:
 * - Start and stop MCP servers
 * - Register tools and handlers
 * - Manage server capabilities
 * - Handle client connections
 */
export class MCPServerManager {
    /** The stdio server; SSE gives every connection its own (see `sessions`). */
    private server: Server | null = null
    private transport: StdioServerTransport | null = null
    /** Open SSE sessions by sessionId: an SDK Server serves one transport at a time. */
    private sessions: Map<string, { server: Server; transport: SSEServerTransport }> = new Map()
    private expressApp: express.Application | null = null
    private httpServer: http.Server | null = null
    private tools: Map<string, MCPTool> = new Map()
    private isRunning = false
    private config: MCPServerConfig

    constructor(config: MCPServerConfig) {
        this.config = {
            capabilities: {
                resources: {},
                tools: {},
                prompts: {},
                logging: {},
            },
            transport: {
                type: "stdio",
                port: 3001,
                host: "localhost",
            },
            ...config,
        }
    }

    /** A Server with this manager's tool handlers, not yet connected to a transport. */
    private createServer(): Server {
        const server = new Server(
            {
                name: this.config.name,
                version: this.config.version,
                description: this.config.description,
            },
            {
                capabilities: this.config.capabilities as ServerCapabilities,
            },
        )
        this.setupServerHandlers(server)
        return server
    }

    /**
     * Setup default server handlers for tools and other capabilities
     */
    private setupServerHandlers(server: Server): void {
        // Tool listing: clients read the arguments from JSON Schema.
        server.setRequestHandler(ListToolsRequestSchema, async () => {
            const toolList: Tool[] = Array.from(this.tools.values()).map(
                tool => ({
                    name: tool.name,
                    description: tool.description,
                    inputSchema: zodToJsonSchema(
                        tool.inputSchema,
                    ) as Tool["inputSchema"],
                }),
            )

            return { tools: toolList }
        })

        // Handle tool execution requests
        server.setRequestHandler(CallToolRequestSchema, async request => {
            const { name, arguments: args } = request.params

            const tool = this.tools.get(name)
            if (!tool) {
                throw new Error(`Tool '${name}' not found`)
            }

            try {
                // Clients may omit `arguments` for a tool without parameters.
                const validatedArgs = tool.inputSchema.parse(args ?? {})

                // Execute the tool handler
                const result = await tool.handler(validatedArgs)

                log.info(`[MCP] Tool '${name}' executed successfully`)

                return {
                    content: [
                        {
                            type: "text",
                            text: JSON.stringify(result),
                        },
                    ],
                }
            } catch (error) {
                log.error(
                    `[MCP] Tool '${name}' execution failed: ${String(error)}`,
                )
                const errorMessage =
                    error instanceof Error ? error.message : String(error)
                throw new Error(`Tool execution failed: ${errorMessage}`)
            }
        })
    }

    /**
     * Register a new tool with the MCP server
     *
     * @param tool - The tool configuration and handler
     */
    public registerTool(tool: MCPTool): void {
        if (this.isRunning) {
            throw new Error("Cannot register tools while server is running")
        }

        this.tools.set(tool.name, tool)
        log.info(`[MCP] Tool registered: ${tool.name}`)
    }

    /**
     * Unregister a tool from the MCP server
     *
     * @param toolName - Name of the tool to unregister
     */
    public unregisterTool(toolName: string): void {
        if (this.isRunning) {
            throw new Error("Cannot unregister tools while server is running")
        }

        if (this.tools.delete(toolName)) {
            log.info(`[MCP] Tool unregistered: ${toolName}`)
        } else {
            log.warning(`[MCP] Tool not found for unregistration: ${toolName}`)
        }
    }

    /**
     * Start the MCP server and begin listening for connections
     *
     * Supports both stdio (local) and SSE (remote network) transports.
     */
    public async start(): Promise<void> {
        if (this.isRunning) {
            throw new Error("MCP Server is already running")
        }

        try {
            if (this.config.transport?.type === "sse") {
                await this.startSSEServer()
            } else {
                await this.startStdioServer()
            }

            this.isRunning = true
            log.info(`[MCP] Server started successfully: ${this.config.name}`)
            log.info(
                `[MCP] Transport: ${this.config.transport?.type || "stdio"}${
                    this.config.transport?.type === "sse"
                        ? ` on ${this.config.transport.host}:${this.config.transport.port}`
                        : ""
                }`,
            )
            log.info(
                `[MCP] Registered tools: ${Array.from(this.tools.keys()).join(
                    ", ",
                )}`,
            )
        } catch (error) {
            log.error(`[MCP] Failed to start server: ${String(error)}`)
            const errorMessage =
                error instanceof Error ? error.message : String(error)
            throw new Error(`Failed to start MCP server: ${errorMessage}`)
        }
    }

    /**
     * Start the server with stdio transport (local)
     */
    private async startStdioServer(): Promise<void> {
        this.server = this.createServer()
        this.transport = new StdioServerTransport()
        await this.server.connect(this.transport)
    }

    /**
     * Start the server with SSE transport (remote network access)
     */
    private async startSSEServer(): Promise<void> {
        const port = this.config.transport?.port || 3001
        const host = this.config.transport?.host || "localhost"

        // Create Express app for SSE transport
        this.expressApp = express()
        this.expressApp.use(helmet())
        this.expressApp.use(cors())
        this.expressApp.use(express.json())

        // Create HTTP server
        this.httpServer = http.createServer(this.expressApp)

        // One session per SSE connection: its own transport (which writes
        // the event-stream headers itself) and its own Server, dropped when
        // the client goes away.
        this.expressApp.get("/sse", async (req, res) => {
            if (this.sessions.size >= MAX_SSE_SESSIONS) {
                res.status(503).json({ error: "Too many MCP sessions" })
                return
            }
            const transport = new SSEServerTransport("/message", res)
            const server = this.createServer()
            const sessionId = transport.sessionId
            this.sessions.set(sessionId, { server, transport })
            let closed = false
            const drop = () => {
                if (closed) return
                closed = true
                this.sessions.delete(sessionId)
                server.close().catch(err =>
                    log.error(`[MCP] SSE session close error: ${String(err)}`),
                )
            }
            transport.onclose = drop
            res.on("close", () => {
                log.info("[MCP] SSE client disconnected")
                drop()
            })
            try {
                await server.connect(transport)
            } catch (error) {
                log.error(`[MCP] Failed to connect SSE transport: ${String(error)}`)
                drop()
                if (!res.headersSent) res.status(500).end()
                else res.end()
            }
        })

        // Client-to-server messages. CSRF defense-in-depth: the SSE GET hands
        // the client a sessionId in its `endpoint` event, and a POST must
        // carry an open one, so a caller that only knows the path cannot
        // inject messages into a session.
        this.expressApp.post("/message", async (req, res) => {
            try {
                const provided =
                    typeof req.query.sessionId === "string"
                        ? req.query.sessionId
                        : null
                const session = provided ? this.sessions.get(provided) : undefined
                if (!session) {
                    log.warning(
                        `[MCP] POST /message rejected: unknown sessionId ` +
                            `(provided=${provided?.slice(0, 64) ?? "<missing>"})`,
                    )
                    res.status(401).json({
                        error: "Invalid or missing sessionId",
                    })
                    return
                }
                // express.json() has consumed the request stream already;
                // the transport takes the parsed body instead.
                await session.transport.handlePostMessage(req, res, req.body)
            } catch (error) {
                log.error(`[MCP] Error handling message: ${String(error)}`)
                if (!res.headersSent) {
                    res.status(500).json({ error: "Message handling failed" })
                }
            }
        })

        // Start HTTP server
        await new Promise<void>((resolve, reject) => {
            if (this.httpServer) {
                this.httpServer.listen(port, host, () => {
                    log.info(
                        `[MCP] SSE server listening on http://${host}:${port}`,
                    )
                    log.info(`[MCP] SSE endpoint: http://${host}:${port}/sse`)
                    log.info(
                        `[MCP] Message endpoint: http://${host}:${port}/message`,
                    )
                    resolve()
                })

                this.httpServer.on("error", error => {
                    reject(error)
                })
            }
        })
    }

    /**
     * Stop the MCP server and cleanup resources
     */
    public async stop(): Promise<void> {
        if (!this.isRunning) {
            log.warning("[MCP] Server is not running")
            return
        }

        try {
            if (this.server) {
                await this.server.close()
                this.server = null
            }

            if (this.transport) {
                await this.transport.close()
                this.transport = null
            }

            const sessions = [...this.sessions.values()]
            this.sessions.clear()
            await Promise.all(sessions.map(s => s.server.close().catch(() => undefined)))

            // Close HTTP server if using SSE transport
            if (this.httpServer) {
                await new Promise<void>((resolve, reject) => {
                    this.httpServer.close((error?: Error) => {
                        if (error) {
                            reject(error)
                        } else {
                            resolve()
                        }
                    })
                })
                this.httpServer = null
            }

            this.expressApp = null
            this.isRunning = false
            log.info("[MCP] Server stopped successfully")
        } catch (error) {
            log.error(`[MCP] Error stopping server: ${String(error)}`)
            const errorMessage =
                error instanceof Error ? error.message : String(error)
            throw new Error(`Failed to stop MCP server: ${errorMessage}`)
        }
    }

    /**
     * Get the current server status
     */
    public getStatus(): {
        isRunning: boolean
        toolCount: number
        serverName: string
        serverVersion: string
    } {
        return {
            isRunning: this.isRunning,
            toolCount: this.tools.size,
            serverName: this.config.name,
            serverVersion: this.config.version,
        }
    }

    /**
     * Get list of registered tools
     */
    public getRegisteredTools(): string[] {
        return Array.from(this.tools.keys())
    }

    /**
     * Handle graceful shutdown
     */
    public async shutdown(): Promise<void> {
        log.info("[MCP] Initiating graceful shutdown...")

        if (this.isRunning) {
            await this.stop()
        }

        // Clear all registered tools
        this.tools.clear()

        log.info("[MCP] Graceful shutdown completed")
    }
}

/**
 * Factory function to create a pre-configured MCP server for Demos Network
 */
export function createDemosMCPServer(options?: {
    port?: number
    host?: string
    transport?: MCPTransportType
}): MCPServerManager {
    const config: MCPServerConfig = {
        name: "demos-network-mcp",
        version: "1.0.0",
        description:
            "MCP Server for Demos Network - providing blockchain and network tools",
        capabilities: {
            tools: {},
            resources: {},
            prompts: {},
            logging: {},
        },
        transport: {
            type: options?.transport || "stdio",
            port: options?.port || 3001,
            host: options?.host || "localhost",
        },
    }

    return new MCPServerManager(config)
}
