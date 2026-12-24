import { afterAll, afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test"
import { Config } from "src/config"

const { forwardedClient } = await import("../L2PSMessagingServer")

const request = (forwardedFor: string) => new Request("http://relay/", { headers: { "x-forwarded-for": forwardedFor } })

describe("forwarded client address", () => {
    const config = Config.getInstance()
    let trustedProxies: string[] = []
    const getInstance = spyOn(Config, "getInstance").mockReturnValue(
        new Proxy(config, {
            get: (target, key) => key === "core" ? { ...target.core, trustedProxies } : Reflect.get(target, key),
        }),
    )
    afterAll(() => getInstance.mockRestore())
    const previous = process.env.L2PS_MESSAGING_TRUST_PROXY

    beforeEach(() => {
        process.env.L2PS_MESSAGING_TRUST_PROXY = "true"
        trustedProxies = []
    })
    afterEach(() => {
        if (previous === undefined) delete process.env.L2PS_MESSAGING_TRUST_PROXY
        else process.env.L2PS_MESSAGING_TRUST_PROXY = previous
    })

    it("ignores the header from a public address that reaches the port directly", () => {
        expect(forwardedClient(request("192.0.2.7"), "203.0.113.5")).toBeNull()
        expect(forwardedClient(request("192.0.2.7"), "2001:db8::5")).toBeNull()
    })

    it("reads the last hop from a loopback or private proxy when no proxy is listed", () => {
        expect(forwardedClient(request("1.1.1.1, 192.0.2.7"), "127.0.0.1")).toBe("192.0.2.7")
        expect(forwardedClient(request("192.0.2.7"), "172.18.0.3")).toBe("192.0.2.7")
        expect(forwardedClient(request("192.0.2.7"), "::ffff:10.0.0.2")).toBe("192.0.2.7")
    })

    it("trusts only the listed proxies when a list is set", () => {
        trustedProxies = ["198.51.100.0/24"]
        expect(forwardedClient(request("192.0.2.7"), "198.51.100.9")).toBe("192.0.2.7")
        expect(forwardedClient(request("192.0.2.7"), "127.0.0.1")).toBeNull()
    })

    it("ignores the header unless the operator turned proxy trust on", () => {
        delete process.env.L2PS_MESSAGING_TRUST_PROXY
        expect(forwardedClient(request("192.0.2.7"), "127.0.0.1")).toBeNull()
    })
})
