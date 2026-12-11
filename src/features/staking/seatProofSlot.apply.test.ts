/**
 * A seat row keeps the Solana slot of its proof when this node read the
 * proof, so a later challenge or rebind against the seat does not need the
 * proof back from transaction history.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it, mock, spyOn } from "bun:test"
import "src/utilities/logger"
import { VALIDATOR_STATUS_ACTIVE, VALIDATOR_STATUS_EXITED } from "@/features/staking/constants"
import { setNftAllowlistForTesting } from "@/features/staking/nftAllowlist"
import {
    rememberProofSlot,
    resetProvenProofSlotsForTesting,
    whenSeatProofSlotUnknown,
} from "@/features/staking/provenProofSlots"
import { cloneDefaultForkConfig, loadForkConfigFromGenesis } from "@/forks"
import Chain from "@/libs/blockchain/chain"
import Routines from "@/libs/blockchain/gcr/gcr_routines/GCRValidatorStakeRoutines"
import { getSharedState } from "@/utilities/sharedState"

const A = "a".repeat(64)
const MINT = "7M7TxyCHoX3jmUNh68QxWWnUSbxJwEUTJoN5dHxTctGH"
const OWNER = "35MxXW1w6WodorZqZxoZVpXaukNo2n6q2T8zwgamPL3e"
const SIG = "5VERv8NMvzbJMEkV8xnrLkEaWRtSz9CosKDYjCJjBRnbJLgp8uirBgmQpjKhoR4tjF3ZpRzrFmBV6UjKdiSZkQUW"
const SIG2 = "4uQeVj5tqViQh7yWWGStvkEG1Zmhx6uasJtWCJziofM9hxRbmg6uMLCpjxvBuHFTaN8wPBaDJVHxuN6Lw6dZZMCt"

type Row = Record<string, unknown> & { address: string }

function repo(seed: Row[] = []) {
    const rows = new Map(seed.map(r => [r.address, { ...r }]))
    return {
        rows,
        findOneBy: async ({ address }: { address: string }) => rows.get(address) ?? null,
        findBy: async ({ nft_mint }: { nft_mint: string }) => [...rows.values()].filter(r => r.nft_mint === nft_mint),
        find: async ({ where }: { where: { status: string } }) => [...rows.values()].filter(r => r.status === where.status),
        save: async (row: Row) => {
            rows.set(row.address, { ...row })
            return row
        },
        create: (row: Row) => ({ ...row }),
    }
}

const stake = (account: string, proofTx: string) => ({
    type: "validatorStake",
    isRollback: false,
    account,
    operation: "stake",
    amount: "0",
    connectionUrl: "https://v.example",
    nft: { mint: MINT, owner: OWNER, proofTx },
    txhash: "0xtx",
})

let tipSpy: ReturnType<typeof spyOn>
const saved = { params: getSharedState.networkParameters }

beforeAll(() => {
    tipSpy = spyOn(Chain, "getLastBlockNumber").mockResolvedValue(100)
    setNftAllowlistForTesting([MINT])
})

afterAll(() => {
    tipSpy.mockRestore()
    getSharedState.forkConfig = cloneDefaultForkConfig()
    getSharedState.networkParameters = saved.params
})

beforeEach(() => {
    resetProvenProofSlotsForTesting()
    getSharedState.forkConfig = cloneDefaultForkConfig()
    loadForkConfigFromGenesis({ forks: { nftValidatorGating: { activationHeight: 0 } } })
    if (!getSharedState.hasShardSize) getSharedState.setShardSizeFromGenesis(4)
    getSharedState.networkParameters = { ...((saved.params ?? {}) as object), minValidatorStake: "0" } as never
})

describe("a seat taken at apply", () => {
    it("keeps the slot of a proof this node read", async () => {
        const unknown = mock(() => {})
        whenSeatProofSlotUnknown(unknown)
        rememberProofSlot(SIG, 480_000_000)
        const r = repo()
        const result = await Routines.apply(stake(A, SIG) as never, r as never, 100)
        expect(result.success).toBe(true)
        expect(r.rows.get(A)).toMatchObject({ nft_proof_tx: SIG, nft_proof_slot: 480_000_000 })
        expect(unknown).not.toHaveBeenCalled()
    })

    it("leaves the slot empty for a proof it did not read, never the old proof's, and asks for it", async () => {
        const unknown = mock(() => {})
        whenSeatProofSlotUnknown(unknown)
        const r = repo([{
            address: A,
            status: VALIDATOR_STATUS_EXITED,
            staked_amount: "0",
            first_seen: 1,
            valid_at: 1,
            nft_mint: MINT,
            nft_owner: OWNER,
            nft_proof_tx: SIG,
            nft_proof_slot: 480_000_000,
        }])
        const result = await Routines.apply(stake(A, SIG2) as never, r as never, 100)
        expect(result.success).toBe(true)
        expect(r.rows.get(A)).toMatchObject({ status: VALIDATOR_STATUS_ACTIVE, nft_proof_tx: SIG2, nft_proof_slot: null })
        expect(unknown).toHaveBeenCalledTimes(1)
    })
})
