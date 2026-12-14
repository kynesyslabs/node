/**
 * A failed Unstoppable Domains lookup must leave nothing running: a provider
 * left to detect its network retries a failing endpoint every second for the
 * life of the node, and one per request would pile those loops up.
 */
import { afterAll, describe, expect, it } from "bun:test"
import { namehash } from "ethers"
import { mockLogger } from "@/utilities/testSupport/coreMocks"

mockLogger()

const { UDIdentityManager } = await import("./udIdentityManager")

let hits = 0
// An endpoint that is up but answers every call with an error
const server = Bun.serve({
    port: 0,
    fetch: async () => {
        hits++
        return new Response("upstream down", { status: 503 })
    },
})
afterAll(() => server.stop(true))

const lookup = () =>
    (UDIdentityManager as any).tryEvmNetwork(
        "brad.crypto",
        namehash("brad.crypto"),
        `http://127.0.0.1:${server.port}`,
        "0x0000000000000000000000000000000000000001",
        "polygon",
        "UNS",
        137,
    )

describe("Unstoppable Domains providers", () => {
    it("stop calling a failing endpoint once the lookup has failed", async () => {
        for (let i = 0; i < 5; i++) expect(await lookup()).toBeNull()
        const afterLookups = hits
        expect(afterLookups).toBeGreaterThan(0)
        await Bun.sleep(2500)
        expect(hits).toBe(afterLookups)
    }, 20_000)
})
