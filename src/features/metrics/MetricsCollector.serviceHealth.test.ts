// Service and port health come from TCP connects to the configured addresses,
// so they read the same on bare metal and inside the node container (no
// docker binary, no docker socket, no ss/netstat, Compose container names).
import { afterAll, beforeAll, describe, expect, it, spyOn } from "bun:test"
import net from "node:net"
import { Config } from "src/config"
import { MetricsCollector } from "./MetricsCollector"
import { probeHost, tcpReachable } from "./tcpProbe"

let server: net.Server
let openPort = 0
let closedPort = 0

async function listen(): Promise<net.Server> {
    const s = net.createServer(c => c.destroy())
    await new Promise<void>(r => s.listen(0, "127.0.0.1", () => r()))
    return s
}

beforeAll(async () => {
    server = await listen()
    openPort = (server.address() as net.AddressInfo).port
    const gone = await listen()
    closedPort = (gone.address() as net.AddressInfo).port
    await new Promise<void>(r => gone.close(() => r()))
})

afterAll(() => {
    server.close()
})

describe("tcpReachable", () => {
    it("is true for a listening port and false for a closed one", async () => {
        expect(await tcpReachable("127.0.0.1", openPort, 1000)).toBe(true)
        expect(await tcpReachable("127.0.0.1", closedPort, 1000)).toBe(false)
    })

    it("rejects ports outside 1..65535 without connecting", async () => {
        expect(await tcpReachable("127.0.0.1", 0, 1000)).toBe(false)
        expect(await tcpReachable("127.0.0.1", 70000, 1000)).toBe(false)
    })

    it("probes loopback for wildcard bind addresses", () => {
        expect(probeHost("0.0.0.0")).toBe("127.0.0.1")
        expect(probeHost("")).toBe("127.0.0.1")
        expect(probeHost("postgres")).toBe("postgres")
    })
})

describe("MetricsCollector service health", () => {
    it("reports Postgres up from a TCP connect to PG_HOST:PG_PORT, whatever its container is called", async () => {
        const real = Config.getInstance()
        const cfg = {
            ...real,
            database: { ...real.database, host: "localhost", port: openPort },
            tlsnotary: { ...real.tlsnotary, host: "127.0.0.1", port: closedPort },
            ipfs: { ...real.ipfs, apiPort: closedPort, swarmPort: closedPort },
            server: { ...real.server, omniPort: openPort },
        }
        const cfgSpy = spyOn(Config, "getInstance").mockReturnValue(cfg as never)
        const collector = MetricsCollector.getInstance() as unknown as {
            metricsService: { setGauge: (...a: unknown[]) => void }
            collectDockerHealth(): Promise<void>
            collectPortHealth(): Promise<void>
        }
        const gauges: Record<string, number> = {}
        const gaugeSpy = spyOn(collector.metricsService, "setGauge").mockImplementation(
            ((name: string, value: number, labels: Record<string, string>) => {
                gauges[`${name}:${labels.container ?? labels.service}`] = value
            }) as never,
        )
        try {
            await collector.collectDockerHealth()
            await collector.collectPortHealth()
        } finally {
            cfgSpy.mockRestore()
            gaugeSpy.mockRestore()
        }
        expect(gauges["service_docker_container_up:postgres"]).toBe(1)
        expect(gauges["service_docker_container_up:tlsn"]).toBe(0)
        expect(gauges["service_docker_container_up:ipfs"]).toBe(0)
        expect(gauges["service_port_open:postgres"]).toBe(1)
        expect(gauges["service_port_open:omniprotocol"]).toBe(1)
        expect(gauges["service_port_open:ipfs_api"]).toBe(0)
    })
})
