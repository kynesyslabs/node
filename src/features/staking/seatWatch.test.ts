/**
 * The seat watch: a seat whose recorded wallet no longer holds its NFT gets a
 * challenge filed by this node, once, with evidence the challenge rules
 * accept; held, unanswered and own seats are left alone.
 */
import { beforeEach, describe, expect, it, jest, mock } from "bun:test"

const SELF = new Uint8Array(32).fill(7)
const SELF_ADDR = "0x" + Buffer.from(SELF).toString("hex")
const SOLD = "0x" + "a".repeat(64)
const HELD = "0x" + "b".repeat(64)
const MINT = "7M7TxyCHoX3jmUNh68QxWWnUSbxJwEUTJoN5dHxTctGH"
const OWNER = "2edqWDWbFkTjkcTb4zzj3PwQBHJeXbFuiAynm4bj46yP"
const HOLDER_ATA = "HN7cABqLq46Es1jh92dQQisAq662SmxELLLsHHe4YWrH"
const PROOF = "5VERv8NMvzbJMEkV8xnrLkEaWRtSz9CosKDYjCJjBRnbJLgp8uirBgmQpjKhoR4tjF3ZpRzrFmBV6UjKdiSZkQUW"

const seat = (address: string, over: Record<string, unknown> = {}) => ({
    address,
    status: "2",
    nft_mint: MINT,
    nft_owner: OWNER,
    nft_proof_tx: PROOF,
    ...over,
})

let rows: ReturnType<typeof seat>[] = []
let holderActive = true
const shared = { syncStatus: true, keypair: { publicKey: SELF } }
const owner = jest.fn(async (..._a: unknown[]): Promise<unknown> => ({ status: "valid", slot: 1 }))
const evidence = jest.fn(async (..._a: unknown[]): Promise<string | null> => HOLDER_ATA)
const status = jest.fn(async (address: string): Promise<unknown> => rows.find(r => r.address === address) ?? null)
const pending = jest.fn(async (..._a: unknown[]) => false)
const built: any[] = []
const confirm = jest.fn(async (tx: unknown): Promise<unknown> => ({ data: { valid: true, transaction: tx, message: "" } }))
const submit = jest.fn(async (..._a: unknown[]): Promise<unknown> => ({ ok: true, confirmationBlock: 5 }))

mock.module("@/utilities/logger", () => ({
    __esModule: true,
    default: { debug: () => undefined, info: () => undefined, warning: () => undefined, error: () => undefined },
}))
mock.module("src/utilities/logger", () => ({
    __esModule: true,
    default: { debug: () => undefined, info: () => undefined, warning: () => undefined, error: () => undefined },
}))
mock.module("@/utilities/sharedState", () => ({ getSharedState: shared }))
mock.module("@/forks/seatHolderChallengeGate", () => ({ seatHolderChallengeAtTip: () => holderActive }))
mock.module("@/model/datasource", () => ({
    __esModule: true,
    default: { getInstance: async () => ({ getDataSource: () => ({ getRepository: () => ({ find: async () => rows }) }) }) },
}))
mock.module("@/libs/blockchain/gcr/gcr", () => ({ __esModule: true, default: { getGCRValidatorStatus: status } }))
mock.module("@/libs/blockchain/mempool", () => ({ __esModule: true, default: { hasPendingChallenge: pending } }))
mock.module("@/libs/blockchain/routines/nodeSignedTx", () => ({
    buildNodeSignedTx: async (body: { type: string; to: string; payload: (t: number) => Record<string, unknown> }) => {
        const tx = { hash: `0xch${built.length}`, content: { type: body.type, to: body.to, from: SELF_ADDR.slice(2), data: [body.type, body.payload(1)] } }
        built.push(tx)
        return tx
    },
}))
mock.module("@/libs/blockchain/routines/validateTransaction", () => ({ confirmTransaction: confirm }))
mock.module("@/libs/network/txSubmission", () => ({ submitValidatedTx: submit }))
mock.module("./solanaProof", () => ({ verifyCurrentOwner: owner, findChallengeEvidence: evidence }))

const { watchSeatsOnce, SEAT_WATCH_FILE_JITTER_MS } = await import("./seatWatch")

const waits: number[] = []
const noWait = async (ms: number) => {
    waits.push(ms)
}

beforeEach(() => {
    rows = [seat(SOLD), seat(HELD, { status: "3" }), seat(SELF_ADDR)]
    holderActive = true
    shared.syncStatus = true
    built.length = 0
    waits.length = 0
    for (const fn of [owner, evidence, status, pending, confirm, submit]) fn.mockClear()
    owner.mockImplementation(async () => ({ status: "valid", slot: 1 }))
    evidence.mockImplementation(async () => HOLDER_ATA)
    pending.mockImplementation(async () => false)
    confirm.mockImplementation(async (tx: unknown) => ({ data: { valid: true, transaction: tx, message: "" } }))
    submit.mockImplementation(async () => ({ ok: true, confirmationBlock: 5 }))
})

/** The NFT of `sold` has left its wallet; every other seat holds. */
function soldSeat(sold: string): void {
    let call = 0
    owner.mockImplementation(async () => {
        const row = rows.filter(r => r.address !== SELF_ADDR)[call++]
        return row?.address === sold ? { status: "invalid", reason: "nft.owner no longer holds the NFT" } : { status: "valid", slot: 1 }
    })
}

describe("seat watch", () => {
    it("files one challenge naming the sold seat, its proof and the holder's token account", async () => {
        soldSeat(SOLD)
        const run = await watchSeatsOnce(noWait)
        expect(run).toEqual({ checked: 2, filed: 1 })
        expect(built).toHaveLength(1)
        expect(built[0].content).toMatchObject({
            type: "validatorChallenge",
            to: SOLD,
            data: ["validatorChallenge", { validator: SOLD, evidenceTx: HOLDER_ATA, proofTx: PROOF }],
        })
        expect(confirm).toHaveBeenCalledTimes(1)
        expect(submit).toHaveBeenCalledTimes(1)
        expect(waits[0]).toBeGreaterThanOrEqual(0)
        expect(waits[0]).toBeLessThan(SEAT_WATCH_FILE_JITTER_MS)
        expect(evidence).toHaveBeenCalledWith(MINT)
    })

    it("keeps judging the other seats when one seat's reads throw", async () => {
        const other = "0x" + "77".repeat(32)
        rows = [seat(SOLD), seat(other), seat(SELF_ADDR)]
        owner.mockImplementation(async () => ({ status: "invalid", reason: "nft.owner no longer holds the NFT" }))
        let call = 0
        evidence.mockImplementation(async () => {
            if (call++ === 0) throw new Error("no two hosts agree")
            return HOLDER_ATA
        })
        expect(await watchSeatsOnce(noWait)).toEqual({ checked: 2, filed: 1 })
        expect(built).toHaveLength(1)
        expect(built[0].content).toMatchObject({ to: other })
    })

    it("reads every seat but its own, and files nothing while each holds or is unanswered", async () => {
        owner.mockImplementation(async () => ({ status: "unreachable", reason: "split" }))
        expect(await watchSeatsOnce(noWait)).toEqual({ checked: 2, filed: 0 })
        expect(owner.mock.calls.length).toBe(2)
        owner.mockImplementation(async () => ({ status: "valid", slot: 1 }))
        expect(await watchSeatsOnce(noWait)).toEqual({ checked: 2, filed: 0 })
        expect(built).toHaveLength(0)
    })

    it("does nothing before seatHolderChallenge or while the node is behind the chain", async () => {
        soldSeat(SOLD)
        holderActive = false
        expect(await watchSeatsOnce(noWait)).toEqual({ checked: 0, filed: 0 })
        holderActive = true
        shared.syncStatus = false
        expect(await watchSeatsOnce(noWait)).toEqual({ checked: 0, filed: 0 })
        expect(owner).not.toHaveBeenCalled()
    })

    it("files nothing when a challenge already waits, the seat changed meanwhile, or no host names a holder", async () => {
        soldSeat(SOLD)
        pending.mockImplementation(async () => true)
        expect((await watchSeatsOnce(noWait)).filed).toBe(0)

        soldSeat(SOLD)
        pending.mockImplementation(async () => false)
        status.mockImplementationOnce(async () => seat(SOLD, { nft_proof_tx: "other" }))
        expect((await watchSeatsOnce(noWait)).filed).toBe(0)

        soldSeat(SOLD)
        status.mockImplementationOnce(async () => seat(SOLD, { status: "4" }))
        expect((await watchSeatsOnce(noWait)).filed).toBe(0)

        soldSeat(SOLD)
        evidence.mockImplementation(async () => null)
        expect((await watchSeatsOnce(noWait)).filed).toBe(0)
        expect(built).toHaveLength(0)
    })

    it("does not submit a challenge its own judgement refuses", async () => {
        soldSeat(SOLD)
        confirm.mockImplementation(async (tx: unknown) => ({ data: { valid: false, transaction: tx, message: "Challenge evidence rejected" } }))
        expect((await watchSeatsOnce(noWait)).filed).toBe(0)
        expect(submit).not.toHaveBeenCalled()
    })
})
