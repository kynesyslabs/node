/**
 * A domain proof fetch has one deadline for the whole request: axios'
 * timeout restarts on every byte, so an origin that trickles its reply held
 * the socket (and the caller's outbound slot) for as long as it liked. The
 * verification path of an identity transaction draws on the same outbound
 * budget as getDomainProof, charged to the transaction's signer.
 */
import { afterAll, beforeAll, describe, expect, it, jest, mock, spyOn } from "bun:test"
import dns from "dns"
import fs from "fs"
import https from "https"
import os from "os"
import path from "path"
import type { AddressInfo } from "net"

const quietLog = { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), warning: jest.fn(), error: jest.fn(), only: jest.fn() }
mock.module("@/utilities/logger", () => ({ __esModule: true, default: quietLog }))
mock.module("src/utilities/logger", () => ({ __esModule: true, default: quietLog }))

const { fetchDomainProof, DomainProofParser } = await import("./domain")
const { generateSelfSignedCert } = await import("@/libs/omniprotocol/tls/certificates")
const { Web2FetchLimiter, WEB2_FETCH_LIMITED } = await import("@/features/web2/web2FetchLimiter")

let dir: string
let server: https.Server
let port: number
let openSockets = 0
let accepted = 0
const timers = new Set<ReturnType<typeof setInterval>>()

beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "domain-deadline-"))
    const { certPath, keyPath } = await generateSelfSignedCert(path.join(dir, "cert.pem"), path.join(dir, "key.pem"), {
        commonName: "localhost",
    })
    server = https.createServer({ cert: fs.readFileSync(certPath), key: fs.readFileSync(keyPath) }, (req, res) => {
        res.writeHead(200, { "content-type": "text/plain" })
        // One byte every 50 ms: never idle long enough for a socket timeout
        const timer = setInterval(() => res.write("a"), 50)
        timers.add(timer)
        res.on("close", () => {
            clearInterval(timer)
            timers.delete(timer)
        })
    })
    server.on("connection", socket => {
        openSockets++
        accepted++
        socket.on("close", () => openSockets--)
    })
    await new Promise<void>(resolve => server.listen(0, resolve))
    port = (server.address() as AddressInfo).port
})

afterAll(() => {
    for (const timer of timers) clearInterval(timer)
    server.closeAllConnections?.()
    server.close()
    fs.rmSync(dir, { recursive: true, force: true })
})

describe("domain proof fetch deadline", () => {
    it("aborts a trickling origin at the deadline and closes its socket", async () => {
        const started = Date.now()
        await expect(fetchDomainProof(`https://localhost:${port}/.well-known/demos-cci.txt`, 600)).rejects.toThrow("cancel")
        const took = Date.now() - started
        expect(took).toBeGreaterThanOrEqual(550)
        expect(took).toBeLessThan(3_000)
        await new Promise(resolve => setTimeout(resolve, 300))
        expect(openSockets).toBe(0)
    }, 10_000)

    it("counts the host lookup against the same deadline", async () => {
        const lookup = dns.promises.lookup
        const slow = spyOn(dns.promises, "lookup").mockImplementation((async (...args: Parameters<typeof lookup>) => {
            await new Promise(resolve => setTimeout(resolve, 400))
            return lookup(...args)
        }) as never)
        try {
            const started = Date.now()
            await expect(fetchDomainProof(`https://localhost:${port}/.well-known/demos-cci.txt`, 600)).rejects.toThrow("cancel")
            const took = Date.now() - started
            expect(took).toBeGreaterThanOrEqual(550)
            expect(took).toBeLessThan(900)
        } finally {
            slow.mockRestore()
        }
    }, 10_000)

    it("does not start the request when the lookup used up the deadline", async () => {
        const lookup = dns.promises.lookup
        const slow = spyOn(dns.promises, "lookup").mockImplementation((async (...args: Parameters<typeof lookup>) => {
            await new Promise(resolve => setTimeout(resolve, 300))
            return lookup(...args)
        }) as never)
        const before = accepted
        try {
            await expect(fetchDomainProof(`https://localhost:${port}/.well-known/demos-cci.txt`, 200)).rejects.toThrow(
                "Could not resolve host",
            )
            expect(accepted).toBe(before)
        } finally {
            slow.mockRestore()
        }
    }, 10_000)
})

describe("domain identity verification", () => {
    it("is refused without a fetch when the signer has no outbound slot", async () => {
        const acquire = spyOn(Web2FetchLimiter.instance, "acquire").mockReturnValue({
            lease: null,
            refusal: { reason: "caller-inflight", retryAfterSeconds: 1, message: "busy" },
        })
        const before = openSockets
        try {
            const parser = await DomainProofParser.getInstance()
            await expect(
                parser.readData("https://localhost/.well-known/demos-cci.txt", { sender: "0xAbC" }),
            ).rejects.toThrow(WEB2_FETCH_LIMITED)
            expect(acquire.mock.calls[0][0]).toEqual({ key: "addr:abc" })
            expect(openSockets).toBe(before)
        } finally {
            acquire.mockRestore()
        }
    })

    it("frees the signer's slot when the fetch fails", async () => {
        const release = jest.fn()
        const acquire = spyOn(Web2FetchLimiter.instance, "acquire").mockReturnValue({
            lease: { release },
            refusal: null,
        })
        try {
            const parser = await DomainProofParser.getInstance()
            await expect(
                parser.readData("https://169.254.169.254/.well-known/demos-cci.txt", { sender: "0xabc" }),
            ).rejects.toThrow("Failed to fetch domain proof")
            expect(release).toHaveBeenCalledTimes(1)
        } finally {
            acquire.mockRestore()
        }
    })
})
