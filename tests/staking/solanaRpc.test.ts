import http from "http"
import type { AddressInfo } from "net"
import { afterEach, beforeEach, describe, expect, it, jest } from "@jest/globals"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"

jest.mock("@/utilities/logger", () => ({
    __esModule: true,
    default: { info: jest.fn(), debug: jest.fn(), warning: jest.fn(), error: jest.fn() },
}))
const identity = { solanaRpc: "https://a.example,https://b.example", heliusApiKey: "", validatorSolanaRpcs: "" }
jest.mock("src/config", () => ({
    __esModule: true,
    Config: { getInstance: () => ({ identity }) },
}))

import { Connection } from "@solana/web3.js"
import {
    DEFAULT_PUBLIC_SOLANA_RPCS,
    SOLANA_INTAKE_CONCURRENT_READS,
    SOLANA_INTAKE_QUEUED_READS,
    SOLANA_ACCOUNT_MAX_BYTES,
    SOLANA_MAX_CONCURRENT_READS,
    SOLANA_RPC_TIMEOUT_MS,
    SOLANA_SHARED_ENTRY_MAX_BYTES,
    SOLANA_SHARED_RESULT_MAX_BYTES,
    SOLANA_SHARED_RESULT_MS,
    SolanaAbsentError,
    SolanaNotFoundError,
    SolanaReadBusyError,
    SolanaUnreachableError,
    askEverySolana,
    endpointHostKey,
    resetSolanaConnectionsForTesting,
    resolveSolanaEndpoints,
    sharedSolanaCacheBytesForTesting,
    sharedSolanaCacheSizeForTesting,
    sharedSolanaRead,
    solanaFullHistoryWarning,
    solanaReadLoadForTesting,
    withSolana,
} from "@/features/staking/solanaRpc"

const never = () => new Promise<never>(() => {})

describe("withSolana", () => {
    beforeEach(() => {
        jest.useFakeTimers()
        resetSolanaConnectionsForTesting()
    })

    it("takes the first endpoint that answers while another hangs", async () => {
        const read = (c: Connection) => (c.rpcEndpoint.startsWith("https://a.") ? never() : Promise.resolve("b"))
        await expect(withSolana("read", read)).resolves.toBe("b")
    })

    it("ignores an endpoint that fails while another answers", async () => {
        const read = (c: Connection) =>
            c.rpcEndpoint.startsWith("https://a.") ? Promise.reject(new Error("not found")) : Promise.resolve("b")
        await expect(withSolana("read", read)).resolves.toBe("b")
    })

    it("does not retry a 429: the rate-limited endpoint abstains after one request", async () => {
        jest.useRealTimers()
        let hits = 0
        const server = createServer((req, res) => {
            const chunks: Buffer[] = []
            req.on("data", c => chunks.push(c))
            req.on("end", () => {
                hits++
                if (hits === 1) {
                    res.writeHead(429, { "Content-Type": "text/plain" })
                    res.end("Too Many Requests")
                    return
                }
                const body = JSON.parse(Buffer.concat(chunks).toString("utf8"))
                res.writeHead(200, { "Content-Type": "application/json" })
                res.end(JSON.stringify({ jsonrpc: "2.0", result: 0, id: body.id }))
            })
        })
        await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve))
        const port = (server.address() as AddressInfo).port
        const prevRpc = identity.solanaRpc
        const prevVal = identity.validatorSolanaRpcs
        const errSpy = jest.spyOn(console, "error").mockImplementation(() => {})
        try {
            identity.solanaRpc = ""
            identity.validatorSolanaRpcs = `http://127.0.0.1:${port}`
            resetSolanaConnectionsForTesting()
            await expect(withSolana("firstBlock", c => c.getFirstAvailableBlock())).rejects.toBeInstanceOf(SolanaUnreachableError)
            expect(hits).toBe(1)
        } finally {
            errSpy.mockRestore()
            identity.solanaRpc = prevRpc
            identity.validatorSolanaRpcs = prevVal
            resetSolanaConnectionsForTesting()
            await new Promise<void>(resolve => server.close(() => resolve()))
        }
    })

    it("is unreachable after one timeout when every endpoint hangs, naming each", async () => {
        const pending = withSolana("read", never)
        const settled = pending.then(
            () => "answered",
            e => e,
        )
        jest.advanceTimersByTime(SOLANA_RPC_TIMEOUT_MS)
        const e = await settled
        expect(e).toBeInstanceOf(SolanaUnreachableError)
        expect(String((e as Error).message)).toContain("a.example")
        expect(String((e as Error).message)).toContain("b.example")
    })
})

describe("the Solana read limit", () => {
    beforeEach(() => {
        jest.useFakeTimers()
        resetSolanaConnectionsForTesting()
    })

    it("runs a bounded number of reads at once, queues a bounded number, and refuses the rest at once", async () => {
        const gates: Array<() => void> = []
        let started = 0
        const held = () => {
            started++
            return new Promise<string>(resolve => gates.push(() => resolve("ok")))
        }
        // Each read asks every endpoint, so a read that runs starts one call per endpoint.
        const perRead = resolveSolanaEndpoints().length
        const running = Array.from({ length: SOLANA_INTAKE_CONCURRENT_READS }, () => withSolana("read", held))
        const queued = Array.from({ length: SOLANA_INTAKE_QUEUED_READS }, () => withSolana("read", held))
        // Reads still hanging when the test ends time out under a later test's clock.
        for (const p of [...running, ...queued]) p.catch(() => {})
        await Promise.resolve()
        expect(solanaReadLoadForTesting("intake")).toEqual({
            running: SOLANA_INTAKE_CONCURRENT_READS,
            queued: SOLANA_INTAKE_QUEUED_READS,
        })
        expect(started).toBe(SOLANA_INTAKE_CONCURRENT_READS * perRead)

        const over = await withSolana("read", held).then(() => "answered", e => e)
        expect(over).toBeInstanceOf(SolanaReadBusyError)
        expect(over).toBeInstanceOf(SolanaUnreachableError)
        expect(over).not.toBeInstanceOf(SolanaNotFoundError)
        expect(String((over as Error).message)).toContain("read limit reached")
        expect(started).toBe(SOLANA_INTAKE_CONCURRENT_READS * perRead)

        // A finished read hands its slot to the next queued one.
        gates.slice(0, perRead).forEach(open => open())
        await running[0]
        for (let i = 0; i < 5; i++) await Promise.resolve()
        expect(started).toBe(SOLANA_INTAKE_CONCURRENT_READS * perRead + perRead)
        gates.forEach(open => open())
    })

    it("gives up on a queued read that gets no slot within the read timeout", async () => {
        const never2 = () => new Promise<never>(() => {})
        // Every intake slot hangs, and queued reads fill slots as they time out.
        for (let i = 0; i < 2 * SOLANA_INTAKE_CONCURRENT_READS; i++) void withSolana("hang", never2).catch(() => {})
        const waiting = withSolana("late", () => Promise.resolve("x")).then(() => "answered", e => e)
        expect(solanaReadLoadForTesting("intake")).toEqual({
            running: SOLANA_INTAKE_CONCURRENT_READS,
            queued: SOLANA_INTAKE_CONCURRENT_READS + 1,
        })
        jest.advanceTimersByTime(SOLANA_RPC_TIMEOUT_MS)
        const e = await waiting
        expect(e).toBeInstanceOf(SolanaReadBusyError)
        expect(e).toBeInstanceOf(SolanaUnreachableError)
        expect(e).not.toBeInstanceOf(SolanaNotFoundError)
        expect(String((e as Error).message)).toContain("no Solana read slot")
    })

    it("runs pool and list lanes on their own slots with no count-based refusal", async () => {
        for (let i = 0; i < SOLANA_INTAKE_CONCURRENT_READS + SOLANA_INTAKE_QUEUED_READS; i++) {
            void withSolana("intake-hang", never).catch(() => {})
        }
        const gates: Array<() => void> = []
        const held = () => new Promise<string>(resolve => gates.push(() => resolve("ok")))
        const poolReads = Array.from({ length: SOLANA_MAX_CONCURRENT_READS + 12 }, () =>
            withSolana("pool", held, "pool"),
        )
        const listReads = Array.from({ length: SOLANA_MAX_CONCURRENT_READS + 12 }, () =>
            withSolana("list", held, "list"),
        )
        await Promise.resolve()
        expect(solanaReadLoadForTesting("pool")).toEqual({ running: SOLANA_MAX_CONCURRENT_READS, queued: 12 })
        expect(solanaReadLoadForTesting("list")).toEqual({ running: SOLANA_MAX_CONCURRENT_READS, queued: 12 })
        while (
            gates.length > 0 ||
            solanaReadLoadForTesting("pool").running > 0 ||
            solanaReadLoadForTesting("list").running > 0
        ) {
            gates.splice(0).forEach(open => open())
            for (let i = 0; i < 20; i++) await Promise.resolve()
        }
        expect(await Promise.all(poolReads)).toEqual(poolReads.map(() => "ok"))
        expect(await Promise.all(listReads)).toEqual(listReads.map(() => "ok"))
    })
})

describe("withSolana not-found", () => {
    beforeEach(() => resetSolanaConnectionsForTesting())

    it("is SolanaNotFoundError only when every endpoint answered without the record", async () => {
        const absent = await withSolana("read", () => Promise.reject(new SolanaAbsentError("not found"))).then(
            () => "answered",
            e => e,
        )
        expect(absent).toBeInstanceOf(SolanaNotFoundError)
        expect(absent).toBeInstanceOf(SolanaUnreachableError)

        const mixed = await withSolana("read", (c: Connection) =>
            Promise.reject(c.rpcEndpoint.startsWith("https://a.") ? new SolanaAbsentError("not found") : new Error("429")),
        ).then(() => "answered", e => e)
        expect(mixed).toBeInstanceOf(SolanaUnreachableError)
        expect(mixed).not.toBeInstanceOf(SolanaNotFoundError)
    })
})

describe("sharedSolanaRead", () => {
    beforeEach(() => resetSolanaConnectionsForTesting())

    it("runs one read for every caller of the same key while it is in flight", async () => {
        let release: (v: string) => void = () => {}
        const read = jest.fn(() => new Promise<string>(resolve => (release = resolve)))
        const a = sharedSolanaRead("k", read)
        const b = sharedSolanaRead("k", read)
        release("v")
        expect(await Promise.all([a, b])).toEqual(["v", "v"])
        expect(read).toHaveBeenCalledTimes(1)
    })

    it("shares an answer and a not-found for about one round, then reads again", async () => {
        const now = jest.spyOn(Date, "now").mockReturnValue(1_000_000)
        const answer = jest.fn(async () => "v")
        await sharedSolanaRead("answer", answer)
        await sharedSolanaRead("answer", answer)
        const missing = jest.fn(async () => {
            throw new SolanaNotFoundError("not found")
        })
        await expect(sharedSolanaRead("missing", missing)).rejects.toBeInstanceOf(SolanaNotFoundError)
        await expect(sharedSolanaRead("missing", missing)).rejects.toBeInstanceOf(SolanaNotFoundError)
        expect(answer).toHaveBeenCalledTimes(1)
        expect(missing).toHaveBeenCalledTimes(1)

        now.mockReturnValue(1_000_000 + SOLANA_SHARED_RESULT_MS)
        await sharedSolanaRead("answer", answer)
        await expect(sharedSolanaRead("missing", missing)).rejects.toBeInstanceOf(SolanaNotFoundError)
        expect(answer).toHaveBeenCalledTimes(2)
        expect(missing).toHaveBeenCalledTimes(2)
        now.mockRestore()
    })

    it("does not share a transport failure past the read", async () => {
        const read = jest.fn(async () => {
            throw new SolanaUnreachableError("timed out")
        })
        await expect(sharedSolanaRead("down", read)).rejects.toBeInstanceOf(SolanaUnreachableError)
        await expect(sharedSolanaRead("down", read)).rejects.toBeInstanceOf(SolanaUnreachableError)
        expect(read).toHaveBeenCalledTimes(2)
    })

    it("does not join a queued intake read from a list read of the same signature", async () => {
        jest.useFakeTimers()
        const sharedAny = sharedSolanaRead as unknown as <T>(
            key: string,
            read: () => Promise<T>,
            lane?: "intake" | "pool" | "list",
        ) => Promise<T>
        const askAny = askEverySolana as unknown as <T>(
            what: string,
            read: (c: Connection) => Promise<T>,
            lane?: "intake" | "pool" | "list",
        ) => Promise<unknown>
        // Fill intake slots so a subsequent intake read of `sig` is queued.
        for (let i = 0; i < SOLANA_INTAKE_CONCURRENT_READS; i++) {
            void askAny("fill", never, "intake").catch(() => {})
        }
        const intakeRead = sharedAny("agreed:sig", () => askAny("proof", () => Promise.resolve("intake"), "intake"), "intake")
        intakeRead.catch(() => {})
        expect(solanaReadLoadForTesting("intake").running).toBe(SOLANA_INTAKE_CONCURRENT_READS)
        expect(solanaReadLoadForTesting("intake").queued).toBeGreaterThanOrEqual(1)
        const listResult = await sharedAny("agreed:sig", () => askAny("proof", () => Promise.resolve("list"), "list"), "list")
        expect((listResult as { answers: string[] }).answers).toContain("list")
        jest.useRealTimers()
    })

    it("drops expired entries on the next write and on the next read", async () => {
        const now = jest.spyOn(Date, "now").mockReturnValue(1_000_000)
        try {
            await sharedSolanaRead("old-1", async () => "v1")
            await sharedSolanaRead("old-2", async () => "v2")
            expect(sharedSolanaCacheSizeForTesting()).toBe(2)

            // Past TTL: writing a new key prunes both expired entries.
            now.mockReturnValue(1_000_000 + SOLANA_SHARED_RESULT_MS)
            await sharedSolanaRead("fresh", async () => "v3")
            expect(sharedSolanaCacheSizeForTesting()).toBe(1)

            // Past the new entry's TTL: reading another key (even if its read fails) prunes it too.
            now.mockReturnValue(1_000_000 + 2 * SOLANA_SHARED_RESULT_MS)
            await expect(
                sharedSolanaRead("down", async () => {
                    throw new SolanaUnreachableError("timed out")
                }),
            ).rejects.toBeInstanceOf(SolanaUnreachableError)
            expect(sharedSolanaCacheSizeForTesting()).toBe(0)
            expect(sharedSolanaCacheBytesForTesting()).toBe(0)
        } finally {
            now.mockRestore()
        }
    })

    it("returns an answer over the entry cap to its read without keeping it", async () => {
        const big = "x".repeat(SOLANA_SHARED_ENTRY_MAX_BYTES + 1)
        const read = jest.fn(async () => big)
        expect(await sharedSolanaRead("big", read)).toBe(big)
        expect(await sharedSolanaRead("big", read)).toBe(big)
        expect(read).toHaveBeenCalledTimes(2)
        expect(sharedSolanaCacheSizeForTesting()).toBe(0)
        expect(sharedSolanaCacheBytesForTesting()).toBe(0)
    })

    it("keeps the bytes of all shared answers under the budget, dropping the oldest first", async () => {
        const value = "y".repeat(SOLANA_SHARED_ENTRY_MAX_BYTES - 2)
        const fits = Math.floor(SOLANA_SHARED_RESULT_MAX_BYTES / SOLANA_SHARED_ENTRY_MAX_BYTES)
        for (let i = 0; i < fits + 10; i++) await sharedSolanaRead(`k${i}`, async () => value)
        expect(sharedSolanaCacheSizeForTesting()).toBe(fits)
        expect(sharedSolanaCacheBytesForTesting()).toBeLessThanOrEqual(SOLANA_SHARED_RESULT_MAX_BYTES)
        const oldest = jest.fn(async () => value)
        await sharedSolanaRead("k0", oldest)
        expect(oldest).toHaveBeenCalledTimes(1)
        const newest = jest.fn(async () => value)
        await sharedSolanaRead(`k${fits + 9}`, newest)
        expect(newest).not.toHaveBeenCalled()
    })

    it("counts a rewritten key once", async () => {
        const now = jest.spyOn(Date, "now").mockReturnValue(1_000_000)
        try {
            await sharedSolanaRead("same", async () => "a".repeat(100))
            const once = sharedSolanaCacheBytesForTesting()
            now.mockReturnValue(1_000_000 + SOLANA_SHARED_RESULT_MS)
            await sharedSolanaRead("same", async () => "a".repeat(100))
            expect(sharedSolanaCacheBytesForTesting()).toBe(once)
        } finally {
            now.mockRestore()
        }
    })
})

describe("askEverySolana", () => {
    beforeEach(() => {
        jest.useFakeTimers()
        resetSolanaConnectionsForTesting()
    })

    it("waits for every endpoint and returns each answer and each failure", async () => {
        const read = (c: Connection) =>
            c.rpcEndpoint.startsWith("https://a.")
                ? Promise.resolve("a")
                : c.rpcEndpoint.startsWith("https://b.")
                  ? Promise.reject(new Error("429"))
                  : never()
        const pending = askEverySolana("read", read)
        for (let i = 0; i < 5; i++) await Promise.resolve()
        expect(solanaReadLoadForTesting().running).toBe(1)
        jest.advanceTimersByTime(SOLANA_RPC_TIMEOUT_MS)
        const poll = await pending
        const endpoints = resolveSolanaEndpoints().length
        expect(poll.endpoints).toBe(endpoints)
        expect(poll.answers).toEqual(["a"])
        expect(poll.hostKeys).toEqual(["a.example"])
        expect(poll.failures).toHaveLength(endpoints - 1)
        expect(poll.failures.some(f => f.includes("b.example: 429"))).toBe(true)
        expect(poll.failures.filter(f => f.includes("timed out"))).toHaveLength(endpoints - 2)
        expect(solanaReadLoadForTesting().running).toBe(0)
    })

    it("cuts off an endpoint whose response exceeds maxBytes and records it as a failure", async () => {
        jest.useRealTimers()
        let bytesWrittenB = 0
        const startServer = (handler: http.RequestListener) =>
            new Promise<http.Server>(resolve => {
                const srv = http.createServer(handler)
                srv.listen(0, "127.0.0.1", () => resolve(srv))
            })
        const serverA = await startServer((req, res) => {
            let body = ""
            req.on("data", chunk => (body += chunk))
            req.on("end", () => {
                const parsed = JSON.parse(body || "{}") as { id: string }
                res.writeHead(200, { "content-type": "application/json" })
                res.end(JSON.stringify({ jsonrpc: "2.0", id: parsed.id, result: 42 }))
            })
        })
        const serverB = await startServer((req, res) => {
            req.resume()
            req.on("end", () => {
                res.writeHead(200, { "content-type": "application/json" })
                const chunk = Buffer.alloc(16 * 1024, 0x41)
                let closed = false
                let sent = 0
                res.on("close", () => {
                    closed = true
                })
                const sendNext = () => {
                    if (closed || res.destroyed || sent >= 1024 * 1024) {
                        if (!res.writableEnded) res.end()
                        return
                    }
                    sent += chunk.byteLength
                    bytesWrittenB += chunk.byteLength
                    res.write(chunk)
                    setTimeout(sendNext, 2)
                }
                sendNext()
            })
        })
        const portA = (serverA.address() as AddressInfo).port
        const portB = (serverB.address() as AddressInfo).port
        identity.solanaRpc = ""
        identity.validatorSolanaRpcs = `http://127.0.0.1:${portA},http://localhost:${portB}`
        resetSolanaConnectionsForTesting()
        try {
            const poll = await askEverySolana("getSlot", c => c.getSlot("finalized"), "intake", SOLANA_ACCOUNT_MAX_BYTES)
            expect(poll.answers).toEqual([42])
            expect(poll.hostKeys).toEqual(["127.0.0.1"])
            expect(poll.failures).toHaveLength(1)
            expect(poll.failures[0]).toContain("localhost")
            expect(poll.failures[0]).toContain(`${SOLANA_ACCOUNT_MAX_BYTES} bytes`)
            expect(bytesWrittenB).toBeGreaterThan(0)
            expect(bytesWrittenB).toBeLessThan(1024 * 1024)
        } finally {
            serverA.closeAllConnections?.()
            serverB.closeAllConnections?.()
            await Promise.all([
                new Promise<void>(resolve => serverA.close(() => resolve())),
                new Promise<void>(resolve => serverB.close(() => resolve())),
            ])
            identity.solanaRpc = "https://a.example,https://b.example"
            identity.validatorSolanaRpcs = ""
        }
    })

    it("fails an endpoint whose response body cannot be read by the cap instead of bypassing maxBytes", async () => {
        jest.useRealTimers()
        identity.solanaRpc = ""
        identity.validatorSolanaRpcs = "https://a.example,https://b.example,https://c.example"
        resetSolanaConnectionsForTesting()
        const fetchTarget =
            typeof Bun !== "undefined" && typeof Bun.fetch === "function" ? Bun : globalThis
        const fetchSpy = jest.spyOn(fetchTarget, "fetch").mockImplementation((async (
            input: RequestInfo | URL,
            init?: RequestInit,
        ) => {
            const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
            const req = JSON.parse(String(init?.body ?? "{}")) as { id: string }
            const payload = JSON.stringify({ jsonrpc: "2.0", id: req.id, result: 42 })
            if (url.startsWith("https://a.")) return new Response(payload, { status: 200 })
            // b.example: Node-stream-like body without getReader; c.example: missing reader/body undefined.
            const badBody = url.startsWith("https://b.") ? {} : { getReader: () => undefined }
            return {
                status: 200,
                statusText: "OK",
                ok: true,
                headers: new Headers(),
                body: badBody,
                text: async () => payload,
            } as unknown as Response
        }) as typeof fetch)
        try {
            const poll = await askEverySolana("getSlot", c => c.getSlot("finalized"), "intake", SOLANA_ACCOUNT_MAX_BYTES)
            expect(poll.answers).toEqual([42])
            expect(poll.hostKeys).toEqual(["a.example"])
            expect(poll.failures).toHaveLength(2)
            expect(poll.failures.some(f => f.includes("b.example"))).toBe(true)
            expect(poll.failures.some(f => f.includes("c.example"))).toBe(true)
        } finally {
            fetchSpy.mockRestore()
            identity.solanaRpc = "https://a.example,https://b.example"
            identity.validatorSolanaRpcs = ""
        }
    })
})

describe("endpointHostKey", () => {
    it("is the host name without port, case or one trailing dot", () => {
        expect(endpointHostKey("https://rpc.example:443")).toBe("rpc.example")
        expect(endpointHostKey("https://rpc.example:8443")).toBe("rpc.example")
        expect(endpointHostKey("https://RPC.example/")).toBe("rpc.example")
        expect(endpointHostKey("https://rpc.example./?api-key=k")).toBe("rpc.example")
        expect(endpointHostKey("http://user:pw@Rpc.Example:8899/path")).toBe("rpc.example")
    })

    it("tells different host names apart", () => {
        expect(endpointHostKey("https://a.example")).not.toBe(endpointHostKey("https://b.example"))
        expect(endpointHostKey("https://127.0.0.1:8899")).toBe("127.0.0.1")
    })

    it("is null for a URL that does not parse", () => {
        expect(endpointHostKey("not a url")).toBeNull()
        expect(endpointHostKey("https://[bad")).toBeNull()
        expect(endpointHostKey("https://b.example:99999")).toBeNull()
        expect(endpointHostKey("")).toBeNull()
    })
})

describe("resolveSolanaEndpoints", () => {
    it("keeps one endpoint per host name, the first listed", () => {
        const [prevRpc, prevList] = [identity.solanaRpc, identity.validatorSolanaRpcs]
        try {
            identity.solanaRpc = "https://rpc.example/one"
            identity.validatorSolanaRpcs = "https://RPC.example:8443/two,https://other.example,https://other.example"
            expect(resolveSolanaEndpoints()).toEqual(["https://rpc.example/one", "https://other.example"])
        } finally {
            identity.solanaRpc = prevRpc
            identity.validatorSolanaRpcs = prevList
        }
    })
})

describe("solanaFullHistoryWarning", () => {
    /** What each endpoint's getFirstAvailableBlock does, by URL. */
    let firstBlock: Record<string, () => Promise<number>> = {}
    const asked: string[] = []

    function configure(blocks: Record<string, () => Promise<number>>): void {
        firstBlock = blocks
        identity.solanaRpc = ""
        identity.validatorSolanaRpcs = Object.keys(blocks).join(",")
    }
    const at = (block: number) => () => Promise.resolve(block)
    const RECENT = 380_000_000
    let spy: { mockRestore: () => void }

    beforeEach(() => {
        jest.useFakeTimers()
        resetSolanaConnectionsForTesting()
        asked.length = 0
        spy = jest.spyOn(Connection.prototype, "getFirstAvailableBlock").mockImplementation(function (this: Connection) {
            asked.push(this.rpcEndpoint)
            return firstBlock[this.rpcEndpoint]()
        })
    })

    afterEach(() => {
        spy.mockRestore()
        jest.useRealTimers()
        identity.solanaRpc = "https://a.example,https://b.example"
        identity.validatorSolanaRpcs = ""
    })

    const NAMED = "not known to keep full history (first available block above 0, or no answer): "

    it("does not warn when VALIDATOR_SOLANA_RPCS lists two full-history hosts, in place of the defaults", async () => {
        configure({ "https://a.example": at(0), "https://b.example": at(0) })
        expect(resolveSolanaEndpoints()).toEqual(["https://a.example", "https://b.example"])
        await expect(solanaFullHistoryWarning()).resolves.toBeNull()
        expect(asked).toEqual(["https://a.example", "https://b.example"])
    })

    it("does not count an endpoint whose first available block is recent, and names its host", async () => {
        configure({ "https://a.example": at(0), "https://b.example:8443/?api-key=secret": at(RECENT) })
        const warning = await solanaFullHistoryWarning()
        expect(warning).toContain("challenges against older seats may not be admitted")
        expect(warning).toContain("at least two configured Solana hosts must keep full transaction history")
        expect(warning).not.toContain("every Solana endpoint")
        expect(warning).not.toContain("must keep full history too")
        expect(warning).toContain("Set VALIDATOR_SOLANA_RPCS to such endpoints only (it replaces the public defaults)")
        expect(warning).toContain("SOLANA_RPC and HELIUS_API_KEY, if set, are added to that list")
        expect(warning).toContain(NAMED + "b.example:8443")
        expect(warning).not.toContain("a.example")
        expect(warning).not.toContain("secret")
    })

    it("does not warn when one pruned endpoint sits beside two full-history hosts (it abstains)", async () => {
        configure({ "https://a.example": at(0), "https://b.example": at(0), "https://c.example:8899": at(RECENT) })
        await expect(solanaFullHistoryWarning()).resolves.toBeNull()
        expect(asked).toEqual(["https://a.example", "https://b.example", "https://c.example:8899"])
    })

    it("warns, naming only the pruned hosts, when one full-history host sits beside two pruned ones", async () => {
        configure({ "https://a.example": at(0), "https://b.example": at(RECENT), "https://c.example:8899": at(RECENT) })
        const warning = await solanaFullHistoryWarning()
        expect(warning).toContain("challenges against older seats may not be admitted")
        expect(warning).toContain("at least two configured Solana hosts must keep full transaction history")
        expect(warning).toContain(NAMED + "b.example, c.example:8899")
        expect(warning).not.toContain("a.example")
    })

    it("ships three public defaults on three host names", () => {
        expect(new Set(DEFAULT_PUBLIC_SOLANA_RPCS.map(endpointHostKey)).size).toBe(3)
    })

    it("warns when SOLANA_RPC keeps full history but no public default it is added to does", async () => {
        identity.solanaRpc = "https://full.example"
        identity.validatorSolanaRpcs = ""
        const [mainnetBeta, publicNode, pocket] = DEFAULT_PUBLIC_SOLANA_RPCS
        firstBlock = { "https://full.example": at(0), [mainnetBeta]: at(RECENT), [publicNode]: at(RECENT), [pocket]: at(RECENT) }
        expect(resolveSolanaEndpoints()).toEqual(["https://full.example", mainnetBeta, publicNode, pocket])
        const warning = await solanaFullHistoryWarning()
        expect(warning).toContain(
            NAMED + [mainnetBeta, publicNode, pocket].map(url => new URL(url).host).join(", "),
        )
        expect(warning).not.toContain("full.example")

        // One default that keeps full history makes the second host.
        firstBlock[publicNode] = at(0)
        await expect(solanaFullHistoryWarning()).resolves.toBeNull()
    })

    it("warns when a probe fails or hangs beside one full-history host, after one read timeout with every endpoint asked at once", async () => {
        configure({
            "https://a.example": at(0),
            "https://c.example": () => Promise.reject(new Error("429")),
            "https://d.example": never,
        })
        const pending = solanaFullHistoryWarning()
        expect(asked).toEqual(["https://a.example", "https://c.example", "https://d.example"])
        for (let i = 0; i < 5; i++) await Promise.resolve()
        jest.advanceTimersByTime(SOLANA_RPC_TIMEOUT_MS)
        const warning = await pending
        expect(warning).toContain(NAMED + "c.example, d.example")

        configure({
            "https://a.example": at(0),
            "https://c.example": () => Promise.reject(new Error("403")),
        })
        await expect(solanaFullHistoryWarning()).resolves.toContain(NAMED + "c.example")

        // Beside two full-history hosts a failing probe abstains.
        configure({
            "https://a.example": at(0),
            "https://b.example": at(0),
            "https://c.example": () => Promise.reject(new Error("403")),
        })
        await expect(solanaFullHistoryWarning()).resolves.toBeNull()
    })

    it("names an endpoint URL that cannot be asked at all, beside one full-history host", async () => {
        configure({ "https://a.example": at(0), "rpc.example": at(0) })
        const warning = await solanaFullHistoryWarning()
        expect(warning).toContain(NAMED + "invalid-url")
    })

    it("counts two full-history endpoints on one host name once", async () => {
        configure({ "https://a.example:443": at(0), "https://A.example:8443/x": at(0) })
        const warning = await solanaFullHistoryWarning()
        expect(warning).toContain("challenges against older seats may not be admitted")
        expect(warning).toContain("the endpoints that keep it are on fewer than two hosts")
        expect(warning).not.toContain("not known to keep full history")

        configure({ "https://a.example:443": at(0), "https://A.example:8443/x": at(0), "https://b.example": at(0) })
        await expect(solanaFullHistoryWarning()).resolves.toBeNull()
    })
})
