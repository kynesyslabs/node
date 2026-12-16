import { afterAll, beforeEach, describe, expect, it } from "bun:test"
import { JsonRpcProvider, Network } from "ethers"
import { mockLogger } from "@/utilities/testSupport/coreMocks"

mockLogger()

const { udEvmRequest, UD_RPC_MAX_REPLY_BYTES, UD_MAX_IN_FLIGHT, UD_MISS_TTL_MS } = await import("./udRpcBounds")
const { gatedResolution, __resetUdResolutionGate } = await import("./udResolutionGate")
const { SolanaDomainResolver } = await import("./udSolanaResolverHelper")
const { udProvider } = await import("./udIdentityManager")

// An endpoint that answers every JSON-RPC call with a reply padded past the cap
const padded = Bun.serve({
    port: 0,
    fetch: async req => {
        const call = (await req.json()) as { id?: number }
        const pad = "0".repeat(UD_RPC_MAX_REPLY_BYTES + 1024)
        return Response.json({ jsonrpc: "2.0", id: call.id ?? 1, result: `0x${pad}` })
    },
})
afterAll(() => padded.stop(true))
const url = `http://127.0.0.1:${padded.port}`

describe("UD RPC replies", () => {
    it("refuses an EVM reply past the cap", async () => {
        const network = Network.from(137)
        const provider = new JsonRpcProvider(udEvmRequest(url), network, { staticNetwork: network })
        const error = await provider.send("eth_call", []).catch((e: unknown) => e)
        provider.destroy()
        expect(String((error as Error)?.message ?? error)).toContain("exceeds")
        // the registry lookups' own providers read through the same cap
        const lookup = await udProvider(url, 137).send("eth_call", []).catch((e: unknown) => e)
        expect(String((lookup as Error)?.message ?? lookup)).toContain("exceeds")
    })

    it("refuses a Solana reply past the cap", async () => {
        const resolver = new SolanaDomainResolver({ rpcUrl: url })
        const program = await (resolver as any).getProgram()
        const error = await program.provider.connection.getSlot().catch((e: unknown) => e)
        expect(String((error as Error)?.message ?? error)).toContain("exceeds")
    })
})

describe("UD resolution gate", () => {
    beforeEach(() => __resetUdResolutionGate())

    it("shares one resolution between callers of the same domain", async () => {
        let runs = 0
        let release!: () => void
        const held = new Promise<string>(r => (release = () => r("ok")))
        const resolve = () => {
            runs++
            return held
        }
        const both = Promise.all([gatedResolution("a.crypto", resolve), gatedResolution("a.crypto", resolve)])
        release()
        expect(await both).toEqual(["ok", "ok"])
        expect(runs).toBe(1)
    })

    it("refuses a further domain while the limit is in flight", async () => {
        const releases: (() => void)[] = []
        const running = Array.from({ length: UD_MAX_IN_FLIGHT }, (_, i) =>
            gatedResolution(`d${i}.crypto`, () => new Promise<string>(r => releases.push(() => r("ok")))),
        )
        let ran = false
        await expect(gatedResolution("extra.crypto", async () => ((ran = true), "ok"))).rejects.toThrow("busy")
        expect(ran).toBe(false)
        for (const release of releases) release()
        await Promise.all(running)
        expect(await gatedResolution("extra.crypto", async () => "ok")).toBe("ok")
    })

    it("answers a failed domain from memory until the miss expires", async () => {
        let t = 1_000
        const now = () => t
        let runs = 0
        const fail = async () => {
            runs++
            throw new Error("Domain not found on Solana")
        }
        await expect(gatedResolution("gone.crypto", fail, now)).rejects.toThrow("not found")
        await expect(gatedResolution("gone.crypto", fail, now)).rejects.toThrow("not found")
        expect(runs).toBe(1)
        t += UD_MISS_TTL_MS + 1
        await expect(gatedResolution("gone.crypto", fail, now)).rejects.toThrow("not found")
        expect(runs).toBe(2)
    })
})
