import net from "node:net"

/** Wildcard bind addresses are not connectable; probe the local listener instead. */
export function probeHost(host: string | undefined): string {
    const h = (host ?? "").trim()
    if (h === "" || h === "0.0.0.0" || h === "::") return "127.0.0.1"
    return h
}

/**
 * True when a TCP connection to host:port opens within `timeoutMs`. Works the
 * same on bare metal and inside the node container: it needs no docker
 * binary, no docker socket and no ss/netstat.
 */
export function tcpReachable(
    host: string,
    port: number,
    timeoutMs: number,
): Promise<boolean> {
    if (!Number.isInteger(port) || port <= 0 || port > 65535) {
        return Promise.resolve(false)
    }
    return new Promise(resolve => {
        const sock = net.connect({ host: probeHost(host), port })
        let settled = false
        const done = (ok: boolean) => {
            if (settled) return
            settled = true
            clearTimeout(timer)
            sock.destroy()
            resolve(ok)
        }
        const timer = setTimeout(() => done(false), timeoutMs)
        sock.once("connect", () => done(true))
        sock.once("error", () => done(false))
    })
}
