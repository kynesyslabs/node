/**
 * The `canonicalTxAmounts` fork ships dormant. After osDenomination the hash
 * serializer reads a DEM number as its OS string, while apply reads an
 * amount as written, so the same hash and signature cover a body with the OS
 * string and one with the DEM number. From the fork's height a block or a
 * synced body must already carry the canonical OS string; admission holds
 * every body to it whenever osDenomination applies.
 */

import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test"
import { createHash, generateKeyPairSync, sign as edSign } from "node:crypto"
import type { Block, Transaction as Tx } from "@kynesyslabs/demosdk/types"
import { isForkActive } from "@/forks/forkGates"
import { DEFAULT_FORK_CONFIG, cloneDefaultForkConfig, type ForkConfigByName } from "@/forks/forkConfig"
import { ForkConfigValidationError, loadForkConfigFromGenesis } from "@/forks/loadForkConfig"
import { getSharedState } from "@/utilities/sharedState"
import { serializeTxContent } from "@/libs/crypto/txContentSerializer"
import { txSignaturePreimage } from "@/libs/crypto/txSignaturePreimage"
import { validateTx } from "@/libs/blockchain/validation/txValidator"
import template from "../../docs/mainnet/genesis.template.json"

mock.module("@/libs/blockchain/validation/txValidatorPool", () => ({
    default: {
        getInstance: () => ({
            validate: (txs: Tx[], isPostFork: boolean, domain: any) =>
                Promise.all(txs.map(tx => validateTx(tx, null, isPostFork, domain))),
        }),
    },
}))

const { signatureRulesAt } = await import("@/libs/blockchain/validation/txSignatureRules")
const { verifyBlockTxSignatures } = await import("@/libs/blockchain/validation/verifyBlockTxSignatures")
const { default: Transaction } = await import("@/libs/blockchain/transaction")

const CHAIN_ID = 1337
const ACTIVATION = 100
const FEE_OS = "1000000000"

const { publicKey, privateKey } = generateKeyPairSync("ed25519")
const FROM = "0x" + publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("hex")

/** An honest post-fork transfer, and the same body with its fee re-encoded as the DEM number it hashes like. */
function pair(): { honest: Tx; reencoded: Tx } {
    const content = {
        type: "native",
        from: FROM,
        from_ed25519_address: FROM,
        to: "0x" + "ef".repeat(32),
        amount: FEE_OS,
        data: ["native", { nativeOperation: "send", args: ["0x" + "ef".repeat(32), FEE_OS] }],
        gcr_edits: [{ type: "balance", operation: "remove", account: FROM, amount: FEE_OS }],
        nonce: 1,
        timestamp: 1_760_000_000_000,
        transaction_fee: { network_fee: FEE_OS, rpc_fee: "0", additional_fee: "0", rpc_address: null },
    }
    const hash = createHash("sha256").update(serializeTxContent(content as never, true), "utf8").digest("hex")
    const signature = {
        type: "ed25519",
        data: edSign(null, Buffer.from(txSignaturePreimage(hash, CHAIN_ID, true)), privateKey).toString("hex"),
    }
    const honest = { hash, content, signature } as unknown as Tx
    const reencoded = structuredClone(honest) as any
    reencoded.content.transaction_fee.network_fee = 1
    return { honest, reencoded }
}

const blockOf = (number: number, txs: Tx[]) =>
    ({ number, content: { ordered_transactions: txs.map(t => t.hash) } }) as unknown as Pick<Block, "number" | "content">

const forks = (canonical: number | null) => ({
    properties: { id: CHAIN_ID },
    forks: {
        osDenomination: { activationHeight: 0 },
        signatureDomain: { activationHeight: 0 },
        canonicalTxAmounts: { activationHeight: canonical },
    },
})

describe("canonicalTxAmounts fork", () => {
    let saved: ForkConfigByName
    let savedChainId: number | null
    let savedTip: number

    beforeEach(() => {
        saved = getSharedState.forkConfig
        savedChainId = getSharedState.chainId
        savedTip = getSharedState.lastBlockNumber
        getSharedState.forkConfig = cloneDefaultForkConfig()
        getSharedState.chainId = CHAIN_ID
    })

    afterEach(() => {
        getSharedState.forkConfig = saved
        getSharedState.chainId = savedChainId
        getSharedState.lastBlockNumber = savedTip
    })

    it("is inactive by default and scheduled at 0 by the mainnet template", () => {
        expect(DEFAULT_FORK_CONFIG.canonicalTxAmounts.activationHeight).toBeNull()
        expect(isForkActive("canonicalTxAmounts", 1_000_000)).toBe(false)
        expect(signatureRulesAt(1_000_000).signatureDomain.canonicalAmounts).toBe(false)
        expect((template.forks as Record<string, { activationHeight: unknown }>).canonicalTxAmounts.activationHeight).toBe(0)
    })

    it("refuses a malformed activation height", () => {
        for (const activationHeight of [-1, 1.5, "0"]) {
            expect(() => loadForkConfigFromGenesis({ forks: { canonicalTxAmounts: { activationHeight } } })).toThrow(
                ForkConfigValidationError,
            )
        }
    })

    it("re-encoding a fee as its DEM number keeps the hash and the signature", async () => {
        const { honest, reencoded } = pair()
        const recomputed = createHash("sha256")
            .update(serializeTxContent(reencoded.content as never, true), "utf8")
            .digest("hex")
        expect(recomputed).toBe(honest.hash)
        const domain = { active: true, chainId: CHAIN_ID }
        expect((await validateTx(reencoded, null, true, domain)).valid).toBe(true)
        expect((await validateTx(reencoded, null, true, { ...domain, canonicalAmounts: true })).reason).toBe(
            "transaction_fee.network_fee is not a canonical OS decimal string",
        )
        expect((await validateTx(honest, null, true, { ...domain, canonicalAmounts: true })).valid).toBe(true)
        // Before osDenomination the body is hashed as written, so there is nothing to hold it to
        expect((await validateTx(reencoded, null, false, { ...domain, canonicalAmounts: true })).reason).toBe(
            "Transaction is not coherent",
        )
    })

    it("makes a block carrying the re-encoded body invalid from its height, and keeps an honest block valid", async () => {
        loadForkConfigFromGenesis(forks(ACTIVATION))
        const { honest, reencoded } = pair()
        const at = await verifyBlockTxSignatures(blockOf(ACTIVATION, [reencoded]), [reencoded])
        expect(at.valid).toBe(false)
        expect(at.reason).toContain("not a canonical OS decimal string")
        expect((await verifyBlockTxSignatures(blockOf(ACTIVATION - 1, [reencoded]), [reencoded])).valid).toBe(true)
        expect((await verifyBlockTxSignatures(blockOf(ACTIVATION, [honest]), [honest])).valid).toBe(true)
    })

    it("refuses the re-encoded body at RPC admission whenever osDenomination applies, dormant fork or not", () => {
        loadForkConfigFromGenesis(forks(null))
        getSharedState.lastBlockNumber = 10
        const { honest, reencoded } = pair()
        expect(Transaction.checkCoherence(honest)).toEqual({ coherent: true })
        expect(Transaction.checkCoherence(reencoded)).toEqual({
            coherent: false,
            reason: "transaction_fee.network_fee is not a canonical OS decimal string",
        })
    })
})
