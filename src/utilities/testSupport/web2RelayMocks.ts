import { afterEach, mock } from "bun:test"
import type http from "node:http"
import { mockLogger } from "./coreMocks"

/**
 * Module mocks for tests that relay through the web2 Proxy to an origin on
 * loopback, which the relay refuses by design. Call at top level, before
 * importing the Proxy.
 */
export function mockLoopbackRelay(): void {
    const allowLoopback = () => ({
        __esModule: true,
        isPublicAddress: () => true,
        publicOnlyLookup: undefined,
        makePublicOnlyLookup: () => undefined,
        systemLookupAll: undefined,
    })
    mock.module("src/libs/network/nodeAddresses", () => ({
        refreshNetworkNodeAddresses: async () => {},
        isNetworkNodeAddress: () => false,
    }))
    // The relay's modules import these by both specifiers.
    for (const root of ["@/utilities", "src/utilities"]) {
        mockLogger(`${root}/logger`)
        mock.module(`${root}/outboundAddress`, allowLoopback)
    }
    mock.module("@/utilities/sharedState", () => ({
        __esModule: true,
        default: { getInstance: () => ({ PROD: false }) },
    }))
}

/** Origins and relays a test registers, closed after each test. */
export function relayCleanup(): { servers: http.Server[]; proxies: any[] } {
    const servers: http.Server[] = []
    const proxies: any[] = []
    afterEach(async () => {
        for (const p of proxies.splice(0)) {
            p._server?.closeAllConnections?.()
            await p.stopProxy()
        }
        for (const s of servers.splice(0)) {
            s.closeAllConnections?.()
            s.close()
        }
    })
    return { servers, proxies }
}
