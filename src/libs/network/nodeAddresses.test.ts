/**
 * The node set a relay refuses: known peers online and offline, seeds,
 * validators at the head and this node, by every address their hosts have.
 */
import { beforeEach, describe, expect, it, mock } from "bun:test"

const peer = (url: string) => ({ connection: { string: url } })
const peerman = {
    getAll: () => [peer("http://45.13.233.189:53550")],
    getOfflinePeers: () => ({ k: peer("http://[2001:db8::7]:53550") }),
    getSeedPeers: () => [peer("https://203.0.114.9")],
}
mock.module("src/libs/peer", () => ({ PeerManager: { getInstance: () => peerman } }))
mock.module("src/utilities/sharedState", () => ({
    getSharedState: { lastBlockNumber: 12, exposedUrl: "http://198.51.99.4:53550" },
}))
let validatorRead: () => Promise<unknown[]> = async () => [{ connection_url: "http://45.13.233.188:53550" }]
mock.module("src/libs/blockchain/gcr/gcr", () => ({
    __esModule: true,
    default: { getGCRValidatorsAtBlockOrThrow: () => validatorRead() },
}))

const { __resetNetworkNodeAddresses, isNetworkNodeAddress, refreshNetworkNodeAddresses } = await import(
    "./nodeAddresses"
)

describe("network node addresses", () => {
    beforeEach(() => {
        __resetNetworkNodeAddresses()
        validatorRead = async () => [{ connection_url: "http://45.13.233.188:53550" }]
    })

    it("holds peers, offline peers, seeds, validators and this node", async () => {
        await refreshNetworkNodeAddresses()
        for (const address of ["45.13.233.189", "2001:0db8:0::7", "203.0.114.9", "45.13.233.188", "198.51.99.4", "::ffff:45.13.233.189"]) {
            expect(isNetworkNodeAddress(address)).toBe(true)
        }
        expect(isNetworkNodeAddress("93.184.216.34")).toBe(false)
        expect(isNetworkNodeAddress("example.com")).toBe(false)
    })

    it("holds every address this host's interfaces carry, advertised or not", async () => {
        const os = await import("node:os")
        await refreshNetworkNodeAddresses()
        const own = Object.values(os.networkInterfaces())
            .flatMap(entries => entries ?? [])
            .map(entry => entry.address.replace(/%.*$/, ""))
        expect(own.length).toBeGreaterThan(0)
        for (const address of own) expect(isNetworkNodeAddress(address)).toBe(true)
    })

    it("keeps the other sources when the validator read fails", async () => {
        validatorRead = async () => {
            throw new Error("db down")
        }
        await refreshNetworkNodeAddresses()
        expect(isNetworkNodeAddress("45.13.233.189")).toBe(true)
        expect(isNetworkNodeAddress("45.13.233.188")).toBe(false)
    })

    it("is reused within its lifetime and rebuilt after it", async () => {
        await refreshNetworkNodeAddresses(1_000_000)
        validatorRead = async () => [{ connection_url: "http://45.13.233.200:53550" }]
        await refreshNetworkNodeAddresses(1_000_001)
        expect(isNetworkNodeAddress("45.13.233.200")).toBe(false)
        await refreshNetworkNodeAddresses(Number.MAX_SAFE_INTEGER)
        expect(isNetworkNodeAddress("45.13.233.200")).toBe(true)
    })

    it("keeps what it knew when a source fails, and tries again a few seconds later", async () => {
        await refreshNetworkNodeAddresses(1_000_000)
        validatorRead = async () => {
            throw new Error("db down")
        }
        await refreshNetworkNodeAddresses(2_000_000)
        expect(isNetworkNodeAddress("45.13.233.188")).toBe(true)
        validatorRead = async () => [{ connection_url: "http://45.13.233.201:53550" }]
        await refreshNetworkNodeAddresses(2_000_001)
        expect(isNetworkNodeAddress("45.13.233.201")).toBe(false)
        await refreshNetworkNodeAddresses(2_010_000)
        expect(isNetworkNodeAddress("45.13.233.201")).toBe(true)
        expect(isNetworkNodeAddress("45.13.233.188")).toBe(false)
    })
})
