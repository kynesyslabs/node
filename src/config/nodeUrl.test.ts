import { describe, expect, it } from "bun:test"
import { isLoopbackHost, parseNodeUrl } from "./nodeUrl"

describe("isLoopbackHost", () => {
    it.each([
        "localhost",
        "LOCALHOST",
        "127.0.0.1",
        "127.0.0.2",
        "127.255.255.255",
        "0.0.0.0",
        "::1",
        "[::1]",
        "::ffff:127.0.0.1",
        "::ffff:7f00:1",
        "[::ffff:7f00:2]",
        "::FFFF:7F01:FFFF",
    ])("treats %s as loopback", host => {
        expect(isLoopbackHost(host)).toBe(true)
    })

    it.each(["128.0.0.1", "126.255.255.255", "127.0.0", "1270.0.0.1", "node-a.example.org", "::ffff:10.0.0.1", "::ffff:7e00:1", "::ffff:a00:1"])(
        "does not treat %s as loopback",
        host => {
            expect(isLoopbackHost(host)).toBe(false)
        },
    )
})

describe("parseNodeUrl", () => {
    it.each([
        "http://192.0.2.1:53550",
        "https://[2001:db8::1]:443",
        "https://node.example",
        "http://node.example:53550/",
    ])("accepts %s", value => {
        expect(parseNodeUrl(value)?.href).toBe(new URL(value).href)
    })

    it("limits the input to 2048 UTF-8 bytes", () => {
        const base = "https://é.example"
        const limit = base.padEnd(2047, " ")
        expect(parseNodeUrl(limit)).not.toBeNull()
        expect(parseNodeUrl(limit + " ")).toBeNull()
        expect(parseNodeUrl("http://".padEnd(3000, "a"))).toBeNull()
    })

    it("limits the parsed hostname to 253 characters", () => {
        const host = "a".repeat(63) + "."
        const url = "https://" + host.repeat(3) + "b".repeat(61)
        expect(parseNodeUrl(url)).not.toBeNull()
        expect(parseNodeUrl(url + ".")).not.toBeNull()
        expect(parseNodeUrl(url + ".:53550")).not.toBeNull()
        expect(parseNodeUrl(url + "..")).toBeNull()
        expect(parseNodeUrl(url + "b")).toBeNull()
    })
})
