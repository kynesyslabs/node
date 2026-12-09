// Module mocks shared by the transport tests. Import this before
// PeerConnection so the mocks are in place when it loads.
import { mock } from "bun:test"

mock.module("src/utilities/logger", () => ({
    __esModule: true,
    default: {
        debug: mock(() => {}),
        info: mock(() => {}),
        warn: mock(() => {}),
        warning: mock(() => {}),
        error: mock(() => {}),
        only: mock(() => {}),
        custom: mock(() => {}),
    },
}))
mock.module("src/utilities/sharedState", () => ({
    getSharedState: {
        genesisBlockHash: "d5".repeat(32),
        publicKeyHex: "0x" + "cd".repeat(32),
        getConnectionString: async () => "",
        version: "test",
        getInfo: async () => ({}),
    },
}))
