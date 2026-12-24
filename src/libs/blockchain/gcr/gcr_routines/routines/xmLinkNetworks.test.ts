/**
 * An xm link may name any configured network of a supported chain, mainnet
 * or testnet; block apply holds a link to the same list as admission. Wallet
 * points are paid, and taken back, only for links on listed mainnets: a
 * testnet or an invented network name earns nothing, and a Cosmos Hub
 * address linked under `ibc` earns only under `atom`.
 */

import { beforeEach, describe, expect, it, mock } from "bun:test"
import type { EditPlace } from "./removedIdentities"

mock.module("src/utilities/logger", () => ({
    __esModule: true,
    default: { debug: () => {}, info: () => {}, warn: () => {}, warning: () => {}, error: () => {}, only: () => {} },
}))

const linked: string[] = []
const unlinked: string[] = []
mock.module("../IncentiveManager", () => ({
    IncentiveManager: {
        walletLinked: async (_user: string, address: string, chain: string) => {
            linked.push(`${chain}:${address}`)
        },
        walletUnlinked: async (_user: string, address: string, chain: string) => {
            unlinked.push(`${chain}:${address}`)
        },
    },
}))
const realUtils = await import("./utils")
mock.module("./utils", () => ({ ...realUtils, isFirstConnection: async () => true }))

const { applyXmIdentityAdd, applyXmIdentityRemove, rollbackXmIdentityAdd, rollbackXmIdentityRemove } = await import(
    "./xmRoutines"
)
const place = (): EditPlace => ({ txhash: "h", position: 0, removed: new Map() })
const { xmNetworkListed, xmPointsNetwork } = await import("@/libs/identity/xmProof")
const { ibcFixture } = await import("@/libs/identity/testSupport/xmProofFixtures")

const ACCOUNT = "0x" + "11".repeat(32)
const ADDRESS = "0x" + "ab".repeat(20)
const account = (): any => ({ pubkey: ACCOUNT, identities: { xm: {}, web2: {} } })
const edit = (chain: string, subchain: string, targetAddress = ADDRESS) => ({
    account: ACCOUNT,
    type: "identity",
    txhash: "h",
    isRollback: false,
    data: { chain, subchain, isEVM: chain === "evm", targetAddress, signature: "s", signedData: "d", timestamp: 1 },
})

beforeEach(() => {
    linked.length = 0
    unlinked.length = 0
})

describe("xm link networks", () => {
    it("lists the configured networks of supported chains, testnets included", () => {
        for (const [chain, subchain] of [
            ["evm", "mainnet"], ["evm", "sepolia"], ["evm", "base"], ["solana", "mainnet"], ["solana", "devnet"],
            ["ton", "testnet"], ["aptos", "devnet"], ["atom", "mainnet"],
        ]) {
            expect({ chain, subchain, listed: xmNetworkListed(chain, subchain) }).toEqual({ chain, subchain, listed: true })
        }
        for (const [chain, subchain] of [
            ["evm", "inventedNet"], ["solana", "inventedNet"], ["eth", "mainnet"], ["filecoin", "mainnet"],
            ["evm", "toString"], ["evm", 1], [undefined, "mainnet"],
        ]) {
            expect({ chain, subchain, listed: xmNetworkListed(chain, subchain) }).toEqual({ chain, subchain, listed: false })
        }
    })

    it("pays points only on listed mainnets, and a Cosmos Hub address only under atom", async () => {
        const osmo = (await ibcFixture("ibc", "osmo")).targetAddress
        const cosmos = (await ibcFixture("ibc", "cosmos")).targetAddress
        expect(xmPointsNetwork("evm", "mainnet", ADDRESS)).toBe(true)
        expect(xmPointsNetwork("evm", "base", ADDRESS)).toBe(true)
        expect(xmPointsNetwork("solana", "mainnet", "addr")).toBe(true)
        expect(xmPointsNetwork("ibc", "mainnet", osmo)).toBe(true)
        expect(xmPointsNetwork("atom", "mainnet", cosmos)).toBe(true)
        expect(xmPointsNetwork("ibc", "mainnet", cosmos)).toBe(false)
        expect(xmPointsNetwork("evm", "sepolia", ADDRESS)).toBe(false)
        expect(xmPointsNetwork("solana", "devnet", "addr")).toBe(false)
        expect(xmPointsNetwork("evm", "inventedNet", ADDRESS)).toBe(false)
    })

    it("refuses at apply a link to an unlisted network and stores nothing", async () => {
        for (const [chain, subchain] of [["evm", "inventedNet"], ["solana", "inventedNet"], ["eth", "mainnet"]]) {
            const gcr = account()
            const result = await applyXmIdentityAdd(edit(chain, subchain), gcr)
            expect(result.success).toBe(false)
            expect(result.message).toBe(`Unsupported network: ${chain}/${subchain}`)
            expect(gcr.identities.xm).toEqual({})
        }
    })

    it("stores a testnet link without paying points, and takes none back on its removal", async () => {
        const gcr = account()
        const added = await applyXmIdentityAdd(edit("evm", "sepolia"), gcr)
        expect(added.success).toBe(true)
        expect(gcr.identities.xm.evm.sepolia).toHaveLength(1)
        await added.sideEffect?.()
        expect(linked).toEqual([])

        const at = place()
        const removed = await applyXmIdentityRemove(edit("evm", "sepolia"), gcr, at)
        expect(removed.success).toBe(true)
        await removed.sideEffect?.()
        expect(unlinked).toEqual([])
        const restored = await rollbackXmIdentityRemove({ ...edit("evm", "sepolia"), isRollback: true }, gcr, at)
        expect(restored.success).toBe(true)
        await restored.sideEffect?.()
        expect(linked).toEqual([])
        expect(gcr.identities.xm.evm.sepolia).toHaveLength(1)
        expect((await applyXmIdentityRemove(edit("evm", "sepolia"), gcr)).success).toBe(true)

        const again = await applyXmIdentityAdd(edit("evm", "sepolia"), gcr)
        const rolledBack = await rollbackXmIdentityAdd(edit("evm", "sepolia"), gcr)
        expect(again.success && rolledBack.success).toBe(true)
        await rolledBack.sideEffect?.()
        expect(unlinked).toEqual([])
    })

    it("pays and takes back points once per mainnet network", async () => {
        const gcr = account()
        for (const subchain of ["mainnet", "base"]) {
            const added = await applyXmIdentityAdd(edit("evm", subchain), gcr)
            expect(added.success).toBe(true)
            await added.sideEffect?.()
        }
        expect(linked).toEqual([`evm:${ADDRESS}`, `evm:${ADDRESS}`])

        const at = place()
        const removed = await applyXmIdentityRemove(edit("evm", "base"), gcr, at)
        await removed.sideEffect?.()
        expect(unlinked).toEqual([`evm:${ADDRESS}`])

        const restored = await rollbackXmIdentityRemove({ ...edit("evm", "base"), isRollback: true }, gcr, at)
        expect(restored.success).toBe(true)
        await restored.sideEffect?.()
        expect(linked).toEqual([`evm:${ADDRESS}`, `evm:${ADDRESS}`, `evm:${ADDRESS}`])
        expect(gcr.identities.xm.evm.base).toHaveLength(1)
    })
})
