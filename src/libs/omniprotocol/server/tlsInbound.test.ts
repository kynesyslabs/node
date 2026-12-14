/**
 * TLS sockets go through the same connection pool as plain ones, so a TLS
 * peer is held to the same per-connection limits: here, the deadline for a
 * frame it started and never finished.
 */
import { afterEach, describe, expect, it } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import tls from "node:tls"
import forge from "node-forge"

import "../transport/__fixtures__/omniTestMocks"
import { getSharedState } from "src/utilities/sharedState"

// The limiter the servers share reads its limits from the node config
;(getSharedState as any).omniConfig = {
    rateLimit: {
        enabled: true,
        maxConnectionsPerIP: 10,
        maxRequestsPerSecondPerIP: 100,
        maxRequestsPerSecondPerIdentity: 1_000,
        windowMs: 60_000,
        entryTTL: 60_000,
        cleanupInterval: 60_000,
    },
}

const { TLSServer } = await import("./TLSServer")
const { PeerConnection } = await import("../transport/PeerConnection")
const { partialFrameDeadlineMs } = await import("../transport/bufferBudget")
const { DEFAULT_TLS_CONFIG } = await import("../tls/types")

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
const cleanup: Array<() => Promise<void> | void> = []

afterEach(async () => {
    PeerConnection.partialFrameDeadline = partialFrameDeadlineMs
    for (const fn of cleanup.splice(0).reverse()) await fn()
})

function selfSignedCert(dir: string) {
    const keys = forge.pki.rsa.generateKeyPair(1024)
    const cert = forge.pki.createCertificate()
    cert.publicKey = keys.publicKey
    cert.serialNumber = "01"
    cert.validity.notBefore = new Date(Date.now() - 60_000)
    cert.validity.notAfter = new Date(Date.now() + 3_600_000)
    const attrs = [{ name: "commonName", value: "localhost" }]
    cert.setSubject(attrs)
    cert.setIssuer(attrs)
    cert.sign(keys.privateKey, forge.md.sha256.create())
    const certPath = path.join(dir, "cert.pem")
    const keyPath = path.join(dir, "key.pem")
    fs.writeFileSync(certPath, forge.pki.certificateToPem(cert))
    fs.writeFileSync(keyPath, forge.pki.privateKeyToPem(keys.privateKey))
    return { certPath, keyPath }
}

describe("an inbound TLS connection", () => {
    it("is a pooled PeerConnection, closed when a frame it started does not finish in time", async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omni-tls-"))
        cleanup.push(() => fs.rmSync(dir, { recursive: true, force: true }))
        const { certPath, keyPath } = selfSignedCert(dir)

        const server = new TLSServer({
            host: "127.0.0.1",
            port: 0,
            tls: { ...DEFAULT_TLS_CONFIG, enabled: true, certPath, keyPath, requestCert: false } as any,
        })
        await server.start()
        cleanup.push(() => server.stop())
        const port = ((server as any).server.address() as { port: number }).port

        PeerConnection.partialFrameDeadline = () => 200
        const client = tls.connect({ host: "127.0.0.1", port, rejectUnauthorized: false })
        client.on("error", () => {})
        cleanup.push(() => client.destroy())
        await new Promise<void>(resolve => client.once("secureConnect", () => resolve()))
        for (let i = 0; i < 50 && server.connectionPool.getConnectionCount() === 0; i++) await sleep(10)
        expect(server.connectionPool.getConnectionCount()).toBe(1)

        // A header announcing 1 MiB, and then nothing more
        const header = Buffer.alloc(12)
        header.writeUInt16BE(1, 0)
        header.writeUInt16BE(0x01, 2)
        header.writeUInt32BE(1, 4)
        header.writeUInt32BE(1024 * 1024, 8)
        client.write(Buffer.concat([header, Buffer.alloc(100)]))

        const closed = new Promise<boolean>(resolve => {
            client.once("close", () => resolve(true))
            setTimeout(() => resolve(false), 2_000)
        })
        expect(await closed).toBe(true)
    })
})
