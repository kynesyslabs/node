/**
 * The background fill of a seat's proof slot: read from two agreeing hosts,
 * written only to a row that still rests on that proof and has no slot.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it, spyOn } from "bun:test"
import "src/utilities/logger"
import { Connection } from "@solana/web3.js"
import { Config } from "src/config"
import { resetSolanaProofCacheForTesting } from "@/features/staking/solanaProof"
import { resetSolanaConnectionsForTesting } from "@/features/staking/solanaRpc"
import { backfillSeatProofSlots, nextRetryDelay } from "@/features/staking/seatProofSlots"
import Datasource from "@/model/datasource"

const SIG = "5VERv8NMvzbJMEkV8xnrLkEaWRtSz9CosKDYjCJjBRnbJLgp8uirBgmQpjKhoR4tjF3ZpRzrFmBV6UjKdiSZkQUW"
const PRUNED = "4uQeVj5tqViQh7yWWGStvkEG1Zmhx6uasJtWCJziofM9hxRbmg6uMLCpjxvBuHFTaN8wPBaDJVHxuN6Lw6dZZMCt"

let served: Record<string, unknown> = {}
const updates: Array<{ where: Record<string, unknown>; set: Record<string, unknown> }> = []
let rows: Array<{ address: string; nft_proof_tx: string }> = []
const fakeRepo = {
    find: async () => rows,
    update: async (where: Record<string, unknown>, set: Record<string, unknown>) => {
        updates.push({ where, set })
        return { affected: 1 }
    },
}

let txSpy: ReturnType<typeof spyOn>
let dsSpy: ReturnType<typeof spyOn>
const ENV_KEYS = ["VALIDATOR_SOLANA_RPCS", "SOLANA_RPC", "HELIUS_API_KEY"] as const
const savedEnv = Object.fromEntries(ENV_KEYS.map(name => [name, process.env[name]]))

beforeAll(() => {
    process.env.SOLANA_RPC = ""
    process.env.HELIUS_API_KEY = ""
    process.env.VALIDATOR_SOLANA_RPCS = "https://a.example,https://b.example"
    Config.resetInstance()
    txSpy = spyOn(Connection.prototype, "getParsedTransaction").mockImplementation((async (signature: string) =>
        served[signature] ?? null) as never)
    dsSpy = spyOn(Datasource, "getInstance").mockResolvedValue({
        getDataSource: () => ({ getRepository: () => fakeRepo }),
    } as never)
})

afterAll(() => {
    txSpy.mockRestore()
    dsSpy.mockRestore()
    for (const name of ENV_KEYS) {
        if (savedEnv[name] === undefined) delete process.env[name]
        else process.env[name] = savedEnv[name]
    }
    Config.resetInstance()
})

beforeEach(() => {
    resetSolanaProofCacheForTesting()
    resetSolanaConnectionsForTesting()
    updates.length = 0
})

describe("backfillSeatProofSlots", () => {
    it("writes the slot two hosts agree on, only to a row still on that proof without a slot", async () => {
        served = { [SIG]: { slot: 777, blockTime: 1, meta: { err: null }, transaction: { message: { accountKeys: [] } } } }
        rows = [{ address: "0xa", nft_proof_tx: SIG }, { address: "0xb", nft_proof_tx: PRUNED }]
        expect(await backfillSeatProofSlots()).toBe(1)
        expect(updates).toHaveLength(1)
        expect(updates[0].set).toEqual({ nft_proof_slot: 777 })
        expect(updates[0].where).toMatchObject({ address: "0xa", nft_proof_tx: SIG })
        expect(Object.keys(updates[0].where)).toContain("nft_proof_slot")
    })
})

describe("retrying unread proof slots", () => {
    it("retries while any slot is unread, doubling the wait up to ten minutes", () => {
        expect(nextRetryDelay(1, 5_000)).toBe(10_000)
        expect(nextRetryDelay(3, 10_000)).toBe(20_000)
        expect(nextRetryDelay(1, 8 * 60_000)).toBe(10 * 60_000)
        expect(nextRetryDelay(1, 10 * 60_000)).toBe(10 * 60_000)
    })

    it("stops retrying once every slot is read", () => {
        expect(nextRetryDelay(0, 40_000)).toBeNull()
    })
})
