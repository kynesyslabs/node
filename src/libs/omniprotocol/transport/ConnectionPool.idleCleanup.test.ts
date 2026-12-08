/**
 * Cleanup keeps one idle connection per identity for peer presence only when
 * it is one we opened or one from a proven validator. Keys are free, so an
 * idle inbound connection from any other key is closed.
 */

import { describe, expect, it, mock } from "bun:test"

const noopLog = { debug: () => {}, info: () => {}, warn: () => {}, warning: () => {}, error: () => {}, only: () => {}, custom: () => {} }
mock.module("src/utilities/logger", () => ({ __esModule: true, default: noopLog }))
mock.module("@/utilities/logger", () => ({ __esModule: true, default: noopLog }))

const { ConnectionPool } = await import("./ConnectionPool")
const { ConnectionState } = await import("./types")

function idle(origin: "inbound" | "outbound", validator = false) {
    return {
        origin,
        closed: false,
        getState: () => ConnectionState.IDLE,
        getInfo: () => ({ inFlightCount: 0, lastActivity: 0 }),
        isProvenValidator: () => validator,
        async close() {
            this.closed = true
        },
    }
}

async function cleanup(connections: ReturnType<typeof idle>[]) {
    const pool: any = new ConnectionPool({ idleTimeout: 1 })
    pool.connections.set("0xpeer", connections)
    await pool.cleanupDeadConnections()
    return pool.connections.get("0xpeer") ?? []
}

describe("idle connection cleanup", () => {
    it("closes every idle inbound connection of an unproven key", async () => {
        const conns = [idle("inbound"), idle("inbound")]
        expect(await cleanup(conns)).toEqual([])
        expect(conns.every(c => c.closed)).toBe(true)
    })

    it("keeps one idle connection of a proven validator", async () => {
        const conns = [idle("inbound"), idle("inbound", true)]
        expect(await cleanup(conns)).toEqual([conns[1]])
        expect(conns[0].closed).toBe(true)
        expect(conns[1].closed).toBe(false)
    })

    it("keeps one idle connection we opened", async () => {
        const conns = [idle("outbound"), idle("inbound")]
        expect(await cleanup(conns)).toEqual([conns[0]])
        expect(conns[1].closed).toBe(true)
    })
})
