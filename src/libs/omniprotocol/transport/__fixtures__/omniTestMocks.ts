// Module mocks shared by the transport tests. Import this before
// PeerConnection so the mocks are in place when it loads.
import { mock } from "bun:test"

const logMethods = ["debug", "info", "warn", "warning", "error", "only", "custom"]
const silentLogger = Object.fromEntries(logMethods.map(name => [name, mock(() => {})]))

mock.module("src/utilities/logger", () => ({ __esModule: true, default: silentLogger }))
mock.module("src/utilities/sharedState", () => ({
    getSharedState: {
        genesisBlockHash: "d5".repeat(32),
        publicKeyHex: "0x" + "cd".repeat(32),
        getConnectionString: async () => "",
        version: "test",
        getInfo: async () => ({}),
    },
}))
