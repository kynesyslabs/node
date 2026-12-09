/**
 * A Solana endpoint (a public default, or one an operator lists) could
 * stream a reply of any size; the read buffered it whole and kept
 * downloading after its timeout fired. Reads are now capped in bytes and
 * the download stops at the read's timeout. Runs against a loopback server.
 */
import { afterAll, beforeAll, describe, expect, it, jest } from "@jest/globals"

jest.mock("@/utilities/logger", () => ({
    __esModule: true,
    default: { info: jest.fn(), debug: jest.fn(), warning: jest.fn(), error: jest.fn() },
}))
const identity = { solanaRpc: "", heliusApiKey: "", validatorSolanaRpcs: "" }
jest.mock("src/config", () => ({
    __esModule: true,
    Config: { getInstance: () => ({ identity }) },
}))

import { createServer, type Server } from "http"
import type { AddressInfo } from "net"

import {
    SOLANA_MAX_REPLY_BYTES,
    SOLANA_RPC_TIMEOUT_MS,
    resetSolanaConnectionsForTesting,
    resolveSolanaEndpoints,
    withSolana,
} from "@/features/staking/solanaRpc"

type Mode = "flood" | "trickle"
let mode: Mode = "flood"
let sent = 0
let cancelledAt: number | null = null
let server: Server

beforeAll(async () => {
    server = createServer((_req, res) => {
        sent = 0
        cancelledAt = null
        let open = true
        res.on("close", () => {
            open = false
            cancelledAt = Date.now()
        })
        res.writeHead(200, { "Content-Type": "application/json" })
        const chunk = Buffer.alloc(64 * 1024, 0x20)
        const push = () => {
            if (!open) return
            if (mode === "trickle") {
                res.write(chunk.subarray(0, 16))
                sent += 16
                setTimeout(push, 200)
                return
            }
            sent += chunk.byteLength
            if (res.write(chunk)) setImmediate(push)
            else res.once("drain", push)
        }
        push()
    })
    await new Promise<void>(r => server.listen(0, "127.0.0.1", r))
    // Both lists point at the loopback server: an empty validator list
    // would add the public endpoints, and the test must stay off the network.
    identity.solanaRpc = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    identity.validatorSolanaRpcs = identity.solanaRpc
    resetSolanaConnectionsForTesting()
    expect(resolveSolanaEndpoints()).toEqual([identity.solanaRpc])
})
afterAll(() => new Promise<void>(r => server.close(() => r())))

const settle = (ms: number) => new Promise(r => setTimeout(r, ms))

describe("a Solana endpoint streaming an endless reply", () => {
    it("is refused once the reply passes the cap, and the download stops there", async () => {
        mode = "flood"
        await expect(withSolana("getSlot", c => c.getSlot())).rejects.toThrow()
        await settle(300)
        const after = sent
        await settle(300)
        expect(cancelledAt).not.toBeNull()
        expect(sent).toBe(after)
        // What the server pushed before it saw the cancel: the cap plus what
        // the socket buffers held.
        expect(sent).toBeLessThan(SOLANA_MAX_REPLY_BYTES + 8 * 1024 * 1024)
    })

    it("is cut off at the read's timeout instead of downloading on", async () => {
        mode = "trickle"
        const started = Date.now()
        await expect(withSolana("getSlot", c => c.getSlot())).rejects.toThrow()
        await settle(500)
        expect(cancelledAt).not.toBeNull()
        expect(cancelledAt! - started).toBeLessThan(SOLANA_RPC_TIMEOUT_MS + 1_000)
    }, SOLANA_RPC_TIMEOUT_MS + 5_000)
})
