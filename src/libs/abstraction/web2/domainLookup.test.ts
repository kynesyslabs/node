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

afterEach(() => {
    ;(dns.promises.lookup as any).mockRestore?.()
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
})
