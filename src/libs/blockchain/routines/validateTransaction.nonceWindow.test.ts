/**
 * The nonce window at confirm time. Once `nonceIntegrity` is active the pool
 * refuses a nonce more than MEMPOOL_MAX_NONCE_AHEAD past the sender's, so
 * confirmation refuses it too instead of handing the client a validity it
 * cannot use. The SDK builds and signs the transactions; the chain, the GCR
 * reads, admission and the validity signature are replaced.
 */

import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test"

let tip = 100
const SENDER_HEX = "0x" + "11".repeat(32)
let confirmedNonce = 7
mock.module("src/utilities/logger", () => ({
    __esModule: true,
    default: {
        debug: () => {},
        info: () => {},
        warning: () => {},
        warn: () => {},
        error: () => {},
        only: () => {},
        custom: () => {},
    },
}))
mock.module("src/libs/blockchain/chain", () => ({
    __esModule: true,
    default: { getLastBlockNumber: async () => tip },
}))
mock.module("src/libs/blockchain/gcr/gcr", () => ({
    __esModule: true,
    default: {
        getAccountNonce: async (account: string) => {
            nonceKey = account
            return confirmedNonce
        },
        getAccountBalance: async () => 1_000_000n * 1_000_000_000n,
    },
}))
mock.module("src/libs/blockchain/validation/txAdmission", () => ({
    checkTxAdmissible: async () => ({ ok: true }),
}))
mock.module("src/libs/blockchain/validation/validityData", () => ({
    signValidityData: async (v: unknown) => v,
}))
// The subnet is loaded and the envelope decrypts to a funded transfer, so an
// envelope's validity rests on the nonce check alone.
mock.module("@/libs/l2ps/parallelNetworks", () => ({
    __esModule: true,
    default: { getInstance: () => ({ getL2PS: async () => ({}), loadL2PS: async () => ({}) }) },
}))
mock.module("@/libs/l2ps/innerTxDecrypt", () => ({
    INNER_TX_NOT_DOMAIN_SIGNED: "inner transaction is not domain-signed",
    decryptInnerTx: async () => ({ content: { from: SENDER_HEX } }),
}))
mock.module("@/libs/l2ps/balanceCheck", () => ({
    checkInnerTxBalance: async () => null,
}))

import { DemosTransactions } from "@kynesyslabs/demosdk/websdk"
import type { Transaction } from "@kynesyslabs/demosdk/types"
import type { ForkConfigByName } from "@/forks/forkConfig"
import { MEMPOOL_MAX_NONCE_AHEAD } from "@/utilities/constants"
import { getSharedState } from "@/utilities/sharedState"
import { PEER, SENDER, chainIs, demos, onTheWire, sdkSignsAt } from "src/libs/blockchain/validation/editBinding.fixtures"

const { confirmTransaction } = await import("./validateTransaction")

let nonceKey: string
const TOO_FAR = "Transaction nonce too far ahead"
const originalNonce = demos.getAddressNonce
let savedForks: ForkConfigByName

/** A native transfer signed by SENDER with `nonce`, as the RPC receives it. */
async function pay(nonce: number): Promise<Transaction> {
    demos.getAddressNonce = async () => nonce - 1
    try {
        const tx = onTheWire(await DemosTransactions.pay(PEER, 1_000_000_000n, demos))
        expect(tx.content.nonce).toBe(nonce)
        return tx
    } finally {
        demos.getAddressNonce = originalNonce
    }
}

const confirm = async (tx: Transaction) =>
    (await confirmTransaction(tx as never, SENDER)).data.message

function nonceIntegrity(height: number | null) {
    chainIs(true, 0)
    getSharedState.forkConfig.nonceIntegrity.activationHeight = height
    tip = 100
}

beforeEach(() => {
    savedForks = getSharedState.forkConfig
    confirmedNonce = 7
})

afterEach(() => {
    getSharedState.forkConfig = savedForks
    demos.getAddressNonce = originalNonce
})

describe("confirmTransaction and the signed reference block", () => {
    const REFUSED = "[REFERENCE BLOCK ERROR]"
    beforeEach(() => nonceIntegrity(0))
    afterEach(() => sdkSignsAt(100))

    /** A transfer signed against `height`, confirmed while the tip is 100. */
    async function signedAt(height: number) {
        sdkSignsAt(height)
        return confirmTransaction((await pay(confirmedNonce + 1)) as never, SENDER)
    }

    it("copies the signed value into the validity data", async () => {
        const result = await signedAt(99)
        expect(result.data.message).not.toContain(REFUSED)
        expect(result.data.reference_block).toBe(99)
    })

    it("refuses a value ahead of the node's head", async () => {
        const result = await signedAt(101)
        expect(result.data.valid).toBe(false)
        expect(result.data.message).toContain(`${REFUSED} content.reference_block 101 is outside the allowed window at block 100`)
    })

    it("refuses a value older than the window", async () => {
        const result = await signedAt(98)
        expect(result.data.valid).toBe(false)
        expect(result.data.message).toContain(REFUSED)
    })

    it("refuses a transaction signed without one, or with one that is not a height", async () => {
        for (const value of [undefined, "100", 99.5, -1]) {
            const tx = await pay(confirmedNonce + 1)
            ;(tx.content as { reference_block?: unknown }).reference_block = value
            const result = await confirmTransaction(tx as never, SENDER)
            expect(result.data.valid).toBe(false)
            expect(result.data.message).toContain(`${REFUSED} content.reference_block is missing or not a block height`)
        }
    })
})

describe("confirmTransaction behind nonceIntegrity", () => {
    beforeEach(() => nonceIntegrity(0))

    it("reads the canonical nonce key for an unprefixed signer", async () => {
        const tx = await pay(confirmedNonce + 1)
        tx.content.from_ed25519_address = SENDER.slice(2)
        nonceKey = ""
        await confirm(tx)
        expect(nonceKey).toBe(SENDER.toLowerCase())
    })

    it("accepts the last nonce inside the window", async () => {
        const message = await confirm(await pay(confirmedNonce + MEMPOOL_MAX_NONCE_AHEAD))
        expect(message).not.toContain(TOO_FAR)
        expect(message).not.toContain("NONCE ERROR")
    })

    it("refuses the first nonce past the window and names the highest it would take", async () => {
        const first = confirmedNonce + MEMPOOL_MAX_NONCE_AHEAD + 1
        const result = await confirmTransaction((await pay(first)) as never, SENDER)

        expect(result.data.valid).toBe(false)
        expect(result.data.message).toBe(
            `[Tx Validation] [NONCE ERROR] ${TOO_FAR}. Expected <=${confirmedNonce + MEMPOOL_MAX_NONCE_AHEAD}, got: ${first}`,
        )
    })

    it("measures the window from the sender's confirmed nonce", async () => {
        confirmedNonce = 40
        const message = await confirm(await pay(40 + MEMPOOL_MAX_NONCE_AHEAD))
        expect(message).not.toContain(TOO_FAR)
    })

    it("still refuses a spent nonce as before", async () => {
        const message = await confirm(await pay(confirmedNonce))
        expect(message).toContain("Transaction nonce error. Expected >=8")
    })

    it("removes a client fee quote before signing a stale-nonce refusal", async () => {
        const tx = await pay(confirmedNonce)
        tx.attrs = { reference_block: 0, total_fee: "0" } as never

        const result = await confirmTransaction(tx as never, SENDER)

        expect(result.data.valid).toBe(false)
        expect(result.data.message).toContain("NONCE ERROR")
        expect(result.data.transaction.attrs).toEqual({ reference_block: 0 })
    })
})

describe("confirmTransaction without nonceIntegrity", () => {
    it("takes any nonce ahead while the fork is dormant", async () => {
        nonceIntegrity(null)
        const message = await confirm(await pay(confirmedNonce + MEMPOOL_MAX_NONCE_AHEAD + 50))
        expect(message).not.toContain(TOO_FAR)
    })

    it("takes it on tip H when the fork activates at H + 1", async () => {
        nonceIntegrity(101)
        const message = await confirm(await pay(confirmedNonce + MEMPOOL_MAX_NONCE_AHEAD + 1))
        expect(message).not.toContain(TOO_FAR)
    })

    it("refuses it from tip H when the fork activates at H", async () => {
        nonceIntegrity(100)
        const message = await confirm(await pay(confirmedNonce + MEMPOOL_MAX_NONCE_AHEAD + 1))
        expect(message).toContain(TOO_FAR)
    })
})

describe("confirmTransaction and an L2PS envelope", () => {
    const savedFees = {
        networkFee: getSharedState.networkFee,
        rpcFee: getSharedState.rpcFee,
        additionalFee: getSharedState.additionalFee,
        feeDistribution: getSharedState.feeDistribution,
    }
    beforeEach(() => {
        nonceIntegrity(0)
        // The fee the fixture signer quotes and a primed distribution, so the
        // fee checks pass and the verdict is the nonce check's.
        getSharedState.networkFee = 1
        getSharedState.rpcFee = 0
        getSharedState.additionalFee = 0
        getSharedState.feeDistribution = {
            burnAddress: "0x" + "00".repeat(32),
            treasuryAddress: "0x" + "f7".repeat(32),
            networkFee: { burnPct: 50, treasuryPct: 50 },
            additionalFee: { burnPct: 25, treasuryPct: 75 },
            specialOps: { burnPct: 25, rpcPct: 50, treasuryPct: 25 },
        }
    })
    afterEach(() => Object.assign(getSharedState, savedFees))

    /** An l2psEncryptedTx envelope signed by SENDER with the transfer's L2PS nonce. */
    async function envelope(nonce: number): Promise<Transaction> {
        const outer = await demos.tx.prepare()
        Object.assign(outer.content, {
            type: "l2psEncryptedTx",
            to: PEER,
            amount: 0,
            data: ["l2psEncryptedTx", { l2ps_uid: "subnet_a", encrypted_data: "00", tag: "00", original_hash: "00" }],
            nonce,
            timestamp: Date.now(),
        })
        return onTheWire(await demos.sign(outer))
    }

    it("is not held to the L1 window: its nonce is the L2PS one", async () => {
        const result = await confirmTransaction(await envelope(confirmedNonce + MEMPOOL_MAX_NONCE_AHEAD + 1) as never, SENDER)
        expect(result.data.message).not.toContain("NONCE ERROR")
        expect(result.data.valid).toBe(true)
    })

    it("is not refused when the sender's L1 nonce is past its L2PS nonce", async () => {
        confirmedNonce = 40
        const result = await confirmTransaction(await envelope(1) as never, SENDER)
        expect(result.data.message).not.toContain("NONCE ERROR")
        expect(result.data.valid).toBe(true)
    })

    it("leaves a native transfer under the window", async () => {
        const message = await confirm(await pay(confirmedNonce + MEMPOOL_MAX_NONCE_AHEAD + 1))
        expect(message).toContain(TOO_FAR)
    })
})
