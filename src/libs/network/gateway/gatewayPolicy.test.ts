import { describe, expect, it } from "bun:test"

import {
    STAKING_PAGE_PATH,
    STAKING_RELAY_PATH,
    STAKING_SUBMIT_PATH,
} from "src/features/staking/validationHandlers"
import { isStakingPageRoute, isUngatedGet, isUngatedRpc } from "./gatewayPolicy"

const nodeCall = (message: unknown) => ({ method: "nodeCall", params: [{ message }] })
const gcr = (method: unknown) => ({ method: "gcr_routine", params: [{ method }] })

describe("gateway policy", () => {
    it("lets peer and sudo methods through", () => {
        for (const method of ["hello_peer", "mempool", "consensus_routine", "ping", "awardPoints", "rate-limit/unblock"]) {
            expect(isUngatedRpc({ method, params: [] })).toBe(true)
        }
    })

    it("gates every user method", () => {
        for (const method of ["execute", "bridge", "nativeBridge", "web2ProxyRequest", "auth", "verifyProof", "peerlist", "unknown"]) {
            expect(isUngatedRpc({ method, params: [] })).toBe(false)
        }
    })

    it("lets through only the sync, discovery and L2PS sync node calls", () => {
        for (const message of ["getBlocks", "getTxsByHashes", "getPeerlist", "getGenesisDataHash", "getNetworkInfo", "getL2PSTransactions"]) {
            expect(isUngatedRpc(nodeCall(message))).toBe(true)
        }
        for (const message of ["getAddressInfo", "getTxByHash", "requestTLSNproxy", "getMempool", undefined, 7]) {
            expect(isUngatedRpc(nodeCall(message))).toBe(false)
        }
        expect(isUngatedRpc({ method: "nodeCall", params: [] })).toBe(false)
    })

    it("lets through only the validator sync pushes of gcr_routine", () => {
        expect(isUngatedRpc(gcr("syncNewBlock"))).toBe(true)
        expect(isUngatedRpc(gcr("updateSyncData"))).toBe(true)
        for (const method of ["getPoints", "getIdentities", "identity_assign", undefined]) {
            expect(isUngatedRpc(gcr(method))).toBe(false)
        }
    })

    it("lets through health, the public key and the genesis block on GET", () => {
        for (const path of ["/health", "/health/live", "/health/subsystems", "/publickey", "/genesisBlock"]) {
            expect(isUngatedGet(path)).toBe(true)
        }
        for (const path of ["/", "/info", "/genesis", "/peerlist", "/healthz", "/storage-program/x", "/publickey/x"]) {
            expect(isUngatedGet(path)).toBe(false)
        }
    })

    it("lets through the staking page routes, each by its own method only", () => {
        expect(isStakingPageRoute("GET", STAKING_PAGE_PATH)).toBe(true)
        expect(isStakingPageRoute("POST", STAKING_RELAY_PATH)).toBe(true)
        expect(isStakingPageRoute("POST", STAKING_SUBMIT_PATH)).toBe(true)
        for (const [method, path] of [
            ["POST", STAKING_PAGE_PATH],
            ["GET", STAKING_SUBMIT_PATH],
            ["POST", "/staking/x"],
            ["GET", "/staking/"],
            ["POST", "/"],
        ]) {
            expect(isStakingPageRoute(method, path)).toBe(false)
        }
    })
})
