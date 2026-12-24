/**
 * A domain proof fetch resolves a host the caller names. The lookup has a
 * deadline of its own, so a host whose resolver never answers cannot hold
 * the fetch (and its slot of the outbound budget) past it.
 */
import { afterEach, describe, expect, it, jest, mock, spyOn } from "bun:test"
import dns from "dns"

const quietLog = { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), warning: jest.fn(), error: jest.fn(), only: jest.fn() }
mock.module("@/utilities/logger", () => ({ __esModule: true, default: quietLog }))
mock.module("src/utilities/logger", () => ({ __esModule: true, default: quietLog }))

const { fetchDomainProof } = await import("./domain")
const { Config } = await import("@/config")

const insecureBefore = process.env.WEB2_INSECURE_TLS
const setInsecure = (value: string | undefined) => {
    if (value === undefined) delete process.env.WEB2_INSECURE_TLS
    else process.env.WEB2_INSECURE_TLS = value
    Config.resetInstance()
}
afterEach(() => {
    ;(dns.promises.lookup as any).mockRestore?.()
    setInsecure(insecureBefore)
})

describe("domain proof host lookup", () => {
    it("fails a lookup that never answers within its deadline", async () => {
        spyOn(dns.promises, "lookup").mockImplementation((() => new Promise(() => {})) as any)
        const started = Date.now()
        await expect(fetchDomainProof("https://never.example.org/.well-known/demos-cci.txt")).rejects.toThrow(
            "Could not resolve host: never.example.org",
        )
        const took = Date.now() - started
        expect(took).toBeGreaterThanOrEqual(4_900)
        expect(took).toBeLessThan(7_000)
    }, 10_000)

    it("still refuses a host that resolves to a link-local address", async () => {
        spyOn(dns.promises, "lookup").mockImplementation((async () => [{ address: "169.254.169.254", family: 4 }]) as any)
        await expect(fetchDomainProof("https://meta.example.org/.well-known/demos-cci.txt")).rejects.toThrow("non-public address")
    })

    it("refuses loopback and private targets on a node without the dev setting", async () => {
        setInsecure("false")
        for (const address of ["127.0.0.1", "10.0.0.5", "192.168.1.10", "fd00::1"]) {
            spyOn(dns.promises, "lookup").mockImplementation((async () => [{ address, family: address.includes(":") ? 6 : 4 }]) as any)
            await expect(fetchDomainProof("https://inner.example.org/.well-known/demos-cci.txt")).rejects.toThrow(
                "non-public address",
            )
            ;(dns.promises.lookup as any).mockRestore?.()
        }
    })
})
