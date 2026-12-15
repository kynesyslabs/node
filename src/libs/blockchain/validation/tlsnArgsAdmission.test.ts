/**
 * A TLSNotary request or store apply refuses for its arguments alone is
 * stored in the block as a failed transaction, its fee unpaid. Admission
 * refuses it first, on every path (RPC, gossip, the consensus merge all go
 * through verifyAdmissionEdits), with the reason apply gives.
 */
import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test"

let tip = 100
mock.module("src/libs/blockchain/chain", () => ({
    __esModule: true,
    default: {
        getLastBlockNumber: async () => tip,
        getExistingTransactionHashes: async () => new Set<string>(),
    },
}))
mock.module("src/utilities/logger", () => ({
    __esModule: true,
    default: { debug: () => {}, info: () => {}, warning: () => {}, error: () => {}, only: () => {}, custom: () => {} },
}))

import type { Transaction } from "@kynesyslabs/demosdk/types"
import { getSharedState } from "@/utilities/sharedState"
import { chainIs, handMade, onTheWire } from "./editBinding.fixtures"
import { verifyAdmissionEdits } from "./editBinding"
import { prepareTlsnTransitions, tlsnArgsRefusal } from "@/libs/blockchain/gcr/tlsnTransitions"
import { tlsnVerifiedPayload } from "@/libs/blockchain/testSupport/tlsnVerifiedFixtures"

const TOKEN = "ab".repeat(32)

async function native(operation: string, args: unknown[]): Promise<Transaction> {
    // The builder prices a store by its proof, so it is built with a string
    // one and given the argument under test after
    const built = args.map(a => (typeof a === "string" ? a : "proof"))
    const tx = onTheWire(await handMade("native", { nativeOperation: operation, args: built })) as Transaction
    ;(tx.content.data as any)[1].args = args
    return tx
}

const refused: Array<[string, string, unknown[], string]> = [
    ["a request with no URL", "tlsn_request", ["x".repeat(1000)], "tlsn_request needs an https URL with a host"],
    ["a request over plain http", "tlsn_request", ["http://example.com/"], "tlsn_request needs an https URL with a host"],
    ["a store naming no request", "tlsn_store", ["bad", "proof", "onchain"], "tlsn_store must name a tlsn_request tx hash"],
    ["a store kept off chain", "tlsn_store", [TOKEN, "proof", "ipfs"], 'tlsn_store storage "ipfs" is refused; only onchain is stored'],
    ["a store with no proof", "tlsn_store", [TOKEN, 7, "onchain"], "tlsn_store carries no proof"],
]

let saved: { forkConfig: any; lastBlockNumber: number }

beforeEach(() => {
    saved = { forkConfig: getSharedState.forkConfig, lastBlockNumber: getSharedState.lastBlockNumber }
    chainIs(true, 0)
    const forks = getSharedState.forkConfig as any
    forks.tlsnVerified = { ...forks.tlsnVerified, activationHeight: 0, ...tlsnVerifiedPayload() }
    getSharedState.lastBlockNumber = 100
    tip = 100
})

afterEach(() => {
    getSharedState.forkConfig = saved.forkConfig
    getSharedState.lastBlockNumber = saved.lastBlockNumber
})

describe("TLSNotary arguments at admission", () => {
    for (const [name, operation, args, reason] of refused) {
        it(`refuses ${name}, as apply does`, async () => {
            const tx = await native(operation, args)
            expect(await verifyAdmissionEdits(tx)).toEqual({ ok: false, reason })

            const atApply: string[] = []
            prepareTlsnTransitions([tx], { height: 101, isRollback: false, refuse: (_, why) => atApply.push(why) })
            expect(atApply).toEqual([reason])
        })
    }

    it("passes a well-formed request and store on to the edit checks", async () => {
        expect(tlsnArgsRefusal(await native("tlsn_request", ["https://api.example.com/user"]))).toBeNull()
        expect(tlsnArgsRefusal(await native("tlsn_store", [TOKEN, "proof", "onchain"]))).toBeNull()
    })

    it("leaves other native transactions alone", async () => {
        const send = onTheWire(await handMade("native", { nativeOperation: "send", args: ["0x" + "cd".repeat(32), 1] }))
        expect(tlsnArgsRefusal(send as Transaction)).toBeNull()
    })

    it("does not judge the arguments while tlsnVerified is dormant, as apply does not", async () => {
        ;(getSharedState.forkConfig as any).tlsnVerified.activationHeight = null
        const verdict = await verifyAdmissionEdits(await native("tlsn_store", ["bad", "proof", "onchain"]))
        expect(verdict).not.toMatchObject({ reason: "tlsn_store must name a tlsn_request tx hash" })
    })
})
