/**
 * The inner transaction of an L2PS transfer is a native send whose payload
 * names its subnet (`l2ps_uid`) and, once settled, carries its settlement
 * opening (`settlement`). It is accepted only through settlement: a node
 * refuses it as an L1 transaction at RPC and gossip intake whatever the
 * forks say, and under `l2psSettlementBinding` in pool admission, the
 * consensus merge and block apply. A settlement batch is not a native
 * transaction and applies as before.
 *
 * The transfers come from the real SDK builder and signer.
 */

import { describe, expect, it } from "bun:test"

import {
    SENDER_BALANCE,
    chainTip,
    describeForkConfig,
    mainnetForks,
    mockChainAndLogger,
    restoreForkConfigAfterEach,
    stubBlockApply,
} from "@/libs/blockchain/testSupport/forkGates"
import { DemosTransactions } from "@kynesyslabs/demosdk/websdk"
import { buildSettledL2PSTransfer } from "@kynesyslabs/demosdk/l2ps"
import type { Transaction } from "@kynesyslabs/demosdk/types"
import {
    admissionReads,
    editBindingState,
    loadAdmissionReads,
    settlementBoundForBlock,
    verifyAdmissionEdits,
    verifyRpcEdits,
} from "@/libs/blockchain/validation/editBinding"
import { clientTxTypeRefusal } from "@/libs/blockchain/validation/txTypes"
import { PEER, SENDER, demos, onTheWire } from "@/libs/blockchain/validation/editBinding.fixtures"
import { NATIVE_FEE, OS, RECEIVER, settledTransfer, signer } from "@/libs/l2ps/__fixtures__/chainSignedTransfer"

mockChainAndLogger()

const handleGCR = (await import("@/libs/blockchain/gcr/handleGCR")).default

restoreForkConfigAfterEach()

const REFUSAL = "a native transaction carrying L2PS settlement fields is accepted only through settlement"
const UID = "subnet_a"
const AMOUNT = 5n * OS

/** The SDK wallet of SENDER (the edit-binding fixtures' key), next L1 nonce 8. */
const sender = () => signer({ domain: false, chainId: 4242 }, "0x" + "11".repeat(32))

/** A settled transfer's inner transaction, as the SDK builds and signs it. */
const settled = async (): Promise<Transaction> =>
    onTheWire(await settledTransfer(await sender(), UID, { nonce: 8, amount: AMOUNT }))

/** An L2PS transfer's inner transaction without settlement, as the SDK builds it. */
const unsettled = async (): Promise<Transaction> =>
    onTheWire(
        await buildSettledL2PSTransfer(await sender(), {
            to: RECEIVER,
            amount: AMOUNT,
            l2psUid: UID,
            fee: NATIVE_FEE,
            nonce: 8,
            settle: false,
        }),
    )

/** A native send whose payload carries only a settlement opening. */
async function withSettlementOnly(): Promise<Transaction> {
    const tx = DemosTransactions.empty()
    tx.content.type = "native" as never
    tx.content.to = PEER
    tx.content.amount = AMOUNT as never
    tx.content.nonce = 8
    tx.content.timestamp = Date.now()
    tx.content.data = [
        "native",
        { nativeOperation: "send", args: [PEER, String(AMOUNT)], settlement: { fee: "1" } },
    ] as never
    return onTheWire(await demos.sign(tx))
}

const innerTxs = async () => [await settled(), await unsettled(), await withSettlementOnly()]
const pay = async (): Promise<Transaction> => onTheWire(await DemosTransactions.pay(PEER, 3n * OS, demos))

/** The mainnet forks, and l2psSettlementBinding at `guard`. */
const forks = (guard: number | null) => mainnetForks({ l2psSettlementBinding: guard })

describeForkConfig("l2psSettlementBinding")

describe("the SDK's inner transaction", () => {
    it("is a native send from SENDER whose payload names the subnet and the settlement", async () => {
        const tx = await settled()
        expect(tx.content.type).toBe("native")
        expect(tx.content.from).toBe(SENDER)
        expect(Object.keys((tx.content.data as any)[1]).sort()).toEqual(
            ["args", "l2ps_uid", "nativeOperation", "settlement"],
        )
        expect(Object.keys((await unsettled()).content.data[1] as object)).toContain("l2ps_uid")
    })
})

describe("RPC and gossip intake", () => {
    it("refuses a native transaction carrying L2PS settlement fields whatever the forks say", async () => {
        for (const guard of [null, 0]) {
            forks(guard)
            for (const tx of await innerTxs()) {
                expect(clientTxTypeRefusal(tx)).toBe(REFUSAL)
            }
        }
    })

    it("takes an ordinary native send and the L2PS envelope types as before", async () => {
        forks(null)
        expect(clientTxTypeRefusal(await pay())).toBeNull()
        const envelope = { content: { type: "l2psEncryptedTx", data: ["l2psEncryptedTx", { l2ps_uid: UID }] } }
        expect(clientTxTypeRefusal(envelope)).toBeNull()
    })
})

describe("pool admission and the consensus merge", () => {
    it("refuse them once active", async () => {
        forks(0)
        for (const tx of await innerTxs()) {
            expect(await verifyAdmissionEdits(tx)).toEqual({ ok: false, reason: REFUSAL })
            expect(await verifyRpcEdits(tx)).toEqual({ ok: false, reason: REFUSAL })
        }
    })

    it("still admit an ordinary native send", async () => {
        forks(0)
        expect(await verifyAdmissionEdits(await pay())).toEqual({ ok: true })
        expect(await verifyRpcEdits(await pay())).toEqual({ ok: true })
    })

    it("keep admission as it was while dormant", async () => {
        forks(null)
        expect(await verifyAdmissionEdits(await settled())).toEqual({ ok: true })
    })
})

describe("block apply", () => {
    const block = stubBlockApply(handleGCR)
    const account = (key: string) => block.caches.accounts.get(key) as any

    it("keeps block apply as it was while dormant", async () => {
        forks(null)
        const tx = await settled()
        const out = await block.apply([tx])

        expect(out.successfulTxs).toEqual([tx.hash])
        expect(account(PEER).balance).toBe(AMOUNT)
        expect(account(SENDER).nonce).toBe(8)
    })

    it("once active, fails them in a block and changes nothing", async () => {
        forks(0)
        for (const tx of await innerTxs()) {
            const out = await block.apply([tx])

            expect(out.failedTxs).toEqual([tx.hash])
            expect(out.successfulTxs).toEqual([])
        }
        expect(account(PEER).balance).toBe(0n)
        expect(account(SENDER).balance).toBe(SENDER_BALANCE)
        expect(account(SENDER).nonce).toBe(7)
    })

    it("once active, still applies an ordinary native send next to a refused one", async () => {
        forks(0)
        const tx = await settled()
        const good = await pay()
        expect(await block.refused([tx, good])).toEqual([tx.hash])

        const out = await block.apply([tx, good])
        expect(out.failedTxs).toEqual([tx.hash])
        expect(out.successfulTxs).toEqual([good.hash])
        expect(account(PEER).balance).toBe(3n * OS)
    })

})

/**
 * Activation at H binds from the block applied on tip H, which is block
 * H + 1, as for every fork: admission and the merge judge the live tip the
 * next block is built on, block apply and sync the tip the block is applied
 * on (its height minus one).
 */
describe("the activation boundary, with the fork at 101", () => {
    const block = stubBlockApply(handleGCR)
    const account = (key: string) => block.caches.accounts.get(key) as any
    const target = handleGCR as any
    const applyBlock = (height: number, txs: Transaction[]) =>
        target.applyTransactions(txs, false, { height, timestampSec: 1 })
    const refusedAt = async (height: number, txs: Transaction[]) =>
        [...(await target.refuseUnboundEdits(txs, false, height))]

    /** The consensus merge: one set of reads for the batch, then each verdict. */
    async function merged(txs: Transaction[]): Promise<string[]> {
        const reads = admissionReads()
        await loadAdmissionReads(txs, reads)
        const kept: string[] = []
        for (const tx of txs) if ((await verifyAdmissionEdits(tx, reads)).ok) kept.push(tx.hash)
        return kept
    }

    /** Pool admission, RPC edits and the merge on the live tip. */
    async function admission(tx: Transaction) {
        return {
            pool: await verifyAdmissionEdits(tx),
            rpc: await verifyRpcEdits(tx),
            merge: await merged([tx]),
        }
    }

    it("takes it in block 101 (tip 100), as before the fork", async () => {
        forks(101)
        const tx = await settled()
        expect(await admission(tx)).toEqual({ pool: { ok: true }, rpc: { ok: true }, merge: [tx.hash] })

        const out = await applyBlock(101, [tx])
        expect(out.successfulTxs).toEqual([tx.hash])
        expect(account(PEER).balance).toBe(AMOUNT)
        expect(account(SENDER).nonce).toBe(8)
    })

    it("refuses it for block 102 (tip 101) on admission, merge and apply", async () => {
        forks(101)
        chainTip.height = 101
        const tx = await settled()
        const refused = { ok: false, reason: REFUSAL }
        expect(await admission(tx)).toEqual({ pool: refused, rpc: refused, merge: [] })

        const out = await applyBlock(102, [tx])
        expect(out.failedTxs).toEqual([tx.hash])
        expect(out.successfulTxs).toEqual([])
        expect(account(PEER).balance).toBe(0n)
        expect(account(SENDER).balance).toBe(SENDER_BALANCE)
        expect(account(SENDER).nonce).toBe(7)
    })

    it("judges a block on the tip it is applied on, not the live tip", async () => {
        forks(101)
        const tx = await settled()
        // Live tip 100, block 102: applied on tip 101.
        expect(await refusedAt(102, [tx])).toEqual([tx.hash])
        expect((await applyBlock(102, [tx])).failedTxs).toEqual([tx.hash])
        // Live tip 101, block 101: applied on tip 100.
        chainTip.height = 101
        expect(await refusedAt(101, [tx])).toEqual([])
    })

    it("takes it at every height with the fork off", async () => {
        forks(null)
        const tx = await settled()
        for (const tip of [100, 101, 102]) {
            chainTip.height = tip
            expect(await admission(tx)).toEqual({ pool: { ok: true }, rpc: { ok: true }, merge: [tx.hash] })
            expect(await refusedAt(tip + 1, [tx])).toEqual([])
        }
        expect((await applyBlock(102, [tx])).successfulTxs).toEqual([tx.hash])
        expect(account(PEER).balance).toBe(AMOUNT)
    })

    it("moves only l2psSettlementBinding to the block's tip", async () => {
        forks(101)
        const live = await editBindingState()
        expect(settlementBoundForBlock(live, undefined)).toBe(live)
        expect(settlementBoundForBlock(live, 101)).toEqual({ ...live, settlementBound: false })
        expect(settlementBoundForBlock(live, 102)).toEqual({ ...live, settlementBound: true })
    })
})
