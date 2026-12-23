import { afterAll, beforeEach, describe, expect, it } from "bun:test"

import { OmniOpcode } from "src/libs/omniprotocol/protocol/opcodes"
import type { ReceiveContext } from "src/libs/omniprotocol/types/message"
import { getSharedState } from "src/utilities/sharedState"
import { GATEWAY_KEYS } from "./gatewayKeys"
import { omniNodeCallGated, omniOpcodeGated } from "./omniGate"

const GATED_CHAIN = 990_201
const keys = GATEWAY_KEYS as Record<number, readonly string[]>
keys[GATED_CHAIN] = ["aa".repeat(32)]
const savedChain = getSharedState.chainId

function sender(opts: { address?: string; authenticated?: boolean; validator?: boolean } = {}): ReceiveContext {
    return {
        peerIdentity: "0x" + "bb".repeat(32),
        remoteAddress: opts.address ?? "198.51.100.30",
        isAuthenticated: opts.authenticated ?? false,
        isProvenValidator: async () => opts.validator ?? false,
    }
}

const nodeCall = (message: string) => ({ method: "nodeCall", params: [{ message }] })

describe("Omni gateway gate", () => {
    beforeEach(() => {
        getSharedState.chainId = GATED_CHAIN
    })

    afterAll(() => {
        getSharedState.chainId = savedChain
        delete keys[GATED_CHAIN]
    })

    it("serves peer, sync, consensus and protocol opcodes to anyone", async () => {
        for (const opcode of [
            OmniOpcode.HELLO_PEER,
            OmniOpcode.NODE_CALL,
            OmniOpcode.GET_BLOCKS,
            OmniOpcode.PROPOSE_BLOCK_HASH,
            OmniOpcode.L2PS_GET_PARTICIPATION,
            OmniOpcode.PROTO_PING,
        ]) {
            expect(await omniOpcodeGated(opcode, sender())).toBe(false)
        }
    })

    it("refuses user opcodes from a client", async () => {
        for (const opcode of [
            OmniOpcode.EXECUTE,
            OmniOpcode.BRIDGE,
            OmniOpcode.GCR_GET_ADDRESS_INFO,
            OmniOpcode.WEB2_PROXY_REQUEST,
            OmniOpcode.L2PS_SUBMIT_ENCRYPTED_TX,
            OmniOpcode.GET_NODE_STATUS,
            OmniOpcode.GET_MEMPOOL,
        ]) {
            expect(await omniOpcodeGated(opcode, sender())).toBe(true)
        }
    })

    it("serves user opcodes to a verified validator and to this host only", async () => {
        expect(await omniOpcodeGated(OmniOpcode.EXECUTE, sender({ authenticated: true, validator: true }))).toBe(false)
        expect(await omniOpcodeGated(OmniOpcode.EXECUTE, sender({ authenticated: true }))).toBe(true)
        expect(await omniOpcodeGated(OmniOpcode.EXECUTE, sender({ validator: true }))).toBe(true)
        expect(await omniOpcodeGated(OmniOpcode.EXECUTE, sender({ address: "::ffff:127.0.0.1" }))).toBe(false)
    })

    it("gates a NODE_CALL by the method it carries", async () => {
        expect(await omniNodeCallGated(nodeCall("getBlocks"), sender())).toBe(false)
        expect(await omniNodeCallGated({ method: "consensus_routine", params: [] }, sender())).toBe(false)
        expect(await omniNodeCallGated(nodeCall("getAddressInfo"), sender())).toBe(true)
        expect(await omniNodeCallGated({ method: "execute", params: [] }, sender())).toBe(true)
        expect(
            await omniNodeCallGated({ method: "execute", params: [] }, sender({ authenticated: true, validator: true })),
        ).toBe(false)
    })

    it("is off on a network without gateway keys", async () => {
        getSharedState.chainId = 990_202
        expect(await omniOpcodeGated(OmniOpcode.EXECUTE, sender())).toBe(false)
        expect(await omniNodeCallGated(nodeCall("getAddressInfo"), sender())).toBe(false)
    })
})
