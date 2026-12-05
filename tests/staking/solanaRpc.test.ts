import { afterEach, beforeEach, describe, expect, it, jest } from "@jest/globals"

jest.mock("@/utilities/logger", () => ({
    __esModule: true,
    default: { info: jest.fn(), debug: jest.fn(), warning: jest.fn(), error: jest.fn() },
}))
const identity: { solanaRpc: string; heliusApiKey: string; validatorSolanaRpcs?: string } = {
    solanaRpc: "https://a.example,https://b.example",
    heliusApiKey: "",
}
jest.mock("src/config", () => ({
    __esModule: true,
    Config: { getInstance: () => ({ identity }) },
}))

import { Connection } from "@solana/web3.js"
import {
    SOLANA_MAX_CONCURRENT_READS,
    SOLANA_MAX_QUEUED_READS,
    SOLANA_RPC_TIMEOUT_MS,
    SOLANA_SHARED_RESULT_MS,
    SolanaAbsentError,
    SolanaNotFoundError,
    SolanaUnreachableError,
    askEverySolana,
    endpointHostKey,
    resetSolanaConnectionsForTesting,
    resolveSolanaEndpoints,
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
        const running = Array.from({ length: SOLANA_MAX_CONCURRENT_READS }, () => withSolana("read", held))
        const queued = Array.from({ length: SOLANA_MAX_QUEUED_READS }, () => withSolana("read", held))
        // Reads still hanging when the test ends time out under a later test's clock.
        for (const p of [...running, ...queued]) p.catch(() => {})
        await Promise.resolve()
        expect(solanaReadLoadForTesting()).toEqual({ running: SOLANA_MAX_CONCURRENT_READS, queued: SOLANA_MAX_QUEUED_READS })
        expect(started).toBe(SOLANA_MAX_CONCURRENT_READS * perRead)

        const over = await withSolana("read", held).then(() => "answered", e => e)
        expect(over).toBeInstanceOf(SolanaUnreachableError)
        expect(String((over as Error).message)).toContain("read limit reached")
        expect(started).toBe(SOLANA_MAX_CONCURRENT_READS * perRead)

        // A finished read hands its slot to the next queued one.
        gates.slice(0, perRead).forEach(open => open())
        await running[0]
        for (let i = 0; i < 5; i++) await Promise.resolve()
        expect(started).toBe(SOLANA_MAX_CONCURRENT_READS * perRead + perRead)
        gates.forEach(open => open())
    })

    it("gives up on a queued read that gets no slot within the read timeout", async () => {
        const never2 = () => new Promise<never>(() => {})
        // Every slot hangs, and as many queued reads will take them when they time out.
        for (let i = 0; i < 2 * SOLANA_MAX_CONCURRENT_READS; i++) void withSolana("hang", never2).catch(() => {})
        const waiting = withSolana("late", () => Promise.resolve("x")).then(() => "answered", e => e)
        expect(solanaReadLoadForTesting()).toEqual({ running: SOLANA_MAX_CONCURRENT_READS, queued: SOLANA_MAX_CONCURRENT_READS + 1 })
        jest.advanceTimersByTime(SOLANA_RPC_TIMEOUT_MS)
        const e = await waiting
        expect(e).toBeInstanceOf(SolanaUnreachableError)
        expect(String((e as Error).message)).toContain("no Solana read slot")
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
})

describe("endpointHostKey", () => {
    it("names an endpoint by its host name alone", () => {
        expect(endpointHostKey("https://a.example")).toBe("a.example")
        expect(endpointHostKey("https://A.Example.:8899/rpc?api-key=k")).toBe("a.example")
        expect(endpointHostKey("http://10.0.0.1:8899")).toBe("10.0.0.1")
        expect(endpointHostKey("not a url")).toBeNull()
    })
})

describe("solanaFullHistoryWarning", () => {
    /** Each endpoint's first available block by host; an Error is thrown, "hang" never answers. */
    let firstBlock: Record<string, number | Error | "hang"> = {}
    const saved = { ...identity }

    /** SOLANA_RPC and VALIDATOR_SOLANA_RPCS as an operator sets them (HELIUS_API_KEY unset). */
    function configure(solanaRpc: string, validatorSolanaRpcs: string): void {
        identity.solanaRpc = solanaRpc
        identity.validatorSolanaRpcs = validatorSolanaRpcs
    }

    beforeEach(() => {
        jest.useRealTimers()
        resetSolanaConnectionsForTesting()
        firstBlock = {}
        jest.spyOn(Connection.prototype, "getFirstAvailableBlock").mockImplementation(async function (this: Connection) {
            const answer = firstBlock[new URL(this.rpcEndpoint).host]
            if (answer === "hang") return never()
            if (answer instanceof Error) throw answer
            return answer ?? 0
        })
    })

    afterEach(() => {
        Object.assign(identity, saved)
        delete identity.validatorSolanaRpcs
        jest.restoreAllMocks()
    })

    it("is silent when every endpoint keeps full history and they span two hosts", async () => {
        configure("https://a.example", "https://b.example")
        await expect(solanaFullHistoryWarning()).resolves.toBeNull()
    })

    it("is silent when VALIDATOR_SOLANA_RPCS lists only full-history endpoints on two hosts", async () => {
        configure("", "https://a.example,https://b.example:8899/rpc")
        await expect(solanaFullHistoryWarning()).resolves.toBeNull()
    })

    it("warns, naming the host, when one endpoint answers a later block, even with two other full-history hosts", async () => {
        configure("https://c.example", "https://a.example,https://b.example")
        firstBlock["c.example"] = 250_000_000
        const warning = await solanaFullHistoryWarning()
        expect(warning).toMatch(/^a stake that rebinds an older seat's NFT may not be admitted: /)
        expect(warning).toContain("VALIDATOR_SOLANA_RPCS")
        expect(warning).toContain("not known to keep full history (first available block above 0, or no answer): c.example")
        expect(warning).not.toContain("a.example")
        expect(warning).not.toContain("b.example")
    })

    it("counts an endpoint that fails as not known to keep full history, without throwing", async () => {
        configure("", "https://a.example,https://b.example,https://c.example")
        firstBlock["c.example"] = new Error("429 Too Many Requests")
        await expect(solanaFullHistoryWarning()).resolves.toContain("no answer): c.example")
    })

    it("counts an endpoint that times out the same, after one read timeout", async () => {
        jest.useFakeTimers()
        configure("", "https://a.example,https://b.example,https://c.example")
        firstBlock["c.example"] = "hang"
        const pending = solanaFullHistoryWarning()
        await jest.advanceTimersByTimeAsync(SOLANA_RPC_TIMEOUT_MS)
        await expect(pending).resolves.toContain("no answer): c.example")
    })

    it("counts two full-history endpoints on one host once", async () => {
        configure("", "https://a.example,https://a.example:8899/other")
        const warning = await solanaFullHistoryWarning()
        expect(warning).toContain("the endpoints that keep it are on fewer than two hosts")
        expect(warning).not.toContain("not known to keep full history")
    })
})
