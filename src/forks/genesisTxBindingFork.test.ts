/**
 * Genesis transactions belong to block 0, which each node builds from its
 * genesis file. Under `genesisTxBinding` a node holds every later block to
 * that rule, at admission and at block apply.
 *
 * The transactions come from the real SDK signer.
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
import type { Transaction } from "@kynesyslabs/demosdk/types"
import { verifyAdmissionEdits } from "@/libs/blockchain/validation/editBinding"
import { PEER, SENDER, demos, handMade, onTheWire } from "@/libs/blockchain/validation/editBinding.fixtures"

mockChainAndLogger()

const handleGCR = (await import("@/libs/blockchain/gcr/handleGCR")).default

restoreForkConfigAfterEach()

const REFUSAL = "genesis transactions belong to block 0 only"

/** The `genesis` transaction the tests judge. */
async function genesisTx(): Promise<Transaction> {
    const tx = onTheWire(await handMade("genesis", {}))
    tx.content.gcr_edits = []
    return tx
}
const pay = async (): Promise<Transaction> => onTheWire(await DemosTransactions.pay(PEER, 3n, demos))

/** The mainnet forks, and genesisTxBinding at `binding`. */
const forks = (binding: number | null) =>
    mainnetForks({ txTypeAllowList: 0, genesisTxBinding: binding })

describeForkConfig("genesisTxBinding")

describe("admission", () => {
    it("refuses a genesis transaction once active", async () => {
        forks(0)
        expect(await verifyAdmissionEdits(await genesisTx())).toEqual({ ok: false, reason: REFUSAL })
    })

    it("still admits an ordinary transaction", async () => {
        forks(0)
        expect(await verifyAdmissionEdits(await pay())).toEqual({ ok: true })
    })

    it("keeps admission as it was while dormant", async () => {
        forks(null)
        expect(await verifyAdmissionEdits(await genesisTx())).toEqual({ ok: true })
    })
})

describe("block apply", () => {
    const block = stubBlockApply(handleGCR)

    it("keeps block apply as it was while dormant", async () => {
        forks(null)
        const tx = await genesisTx()
        const out = await block.apply([tx])

        expect(out.successfulTxs).toEqual([tx.hash])
        expect(block.caches.accounts.get(SENDER).nonce).toBe(7)
        expect(block.caches.accounts.get(SENDER).balance).toBe(SENDER_BALANCE)
    })

    it("once active, fails a genesis transaction in a block and changes nothing", async () => {
        forks(0)
        const tx = await genesisTx()
        const out = await block.apply([tx])

        expect(out.failedTxs).toEqual([tx.hash])
        expect(out.successfulTxs).toEqual([])
        expect(block.caches.accounts.get(SENDER).nonce).toBe(7)
        expect(block.caches.accounts.get(SENDER).balance).toBe(SENDER_BALANCE)
    })

    it("once active, still applies an ordinary transaction next to a refused one", async () => {
        forks(0)
        const tx = await genesisTx()
        const good = await pay()
        expect(await block.refused([tx, good])).toEqual([tx.hash])
    })

    it("judges the block from the tip, like the other apply gates", async () => {
        forks(101)
        const tx = await genesisTx()
        expect(await block.refused([tx])).toEqual([])
        chainTip.height = 101
        expect(await block.refused([tx])).toEqual([tx.hash])
    })
})
