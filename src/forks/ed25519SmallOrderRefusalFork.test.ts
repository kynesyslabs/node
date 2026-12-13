/**
 * The `ed25519SmallOrderRefusal` fork ships dormant: it decides whether a
 * block's transaction signatures are judged with the ed25519 refusal of
 * src/libs/crypto/ed25519Refusal.ts (a key of small order, or S zero or not
 * below L). The mainnet genesis template and the devnet genesis schedule it
 * at 0. Below its height a block is judged as before.
 */

import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test"
import { once } from "node:events"
import { Worker } from "node:worker_threads"
import type { WorkerRequest } from "@/libs/blockchain/validation/types"
import { createHash, generateKeyPairSync, sign as edSign } from "node:crypto"
import type { Block, Transaction } from "@kynesyslabs/demosdk/types"
import { isForkActive } from "@/forks/forkGates"
import {
    DEFAULT_FORK_CONFIG,
    cloneDefaultForkConfig,
    type ForkConfigByName,
} from "@/forks/forkConfig"
import { ForkConfigValidationError, loadForkConfigFromGenesis } from "@/forks/loadForkConfig"
import { getSharedState } from "@/utilities/sharedState"
import { serializeTxContent } from "@/libs/crypto/txContentSerializer"
import { txSignaturePreimage } from "@/libs/crypto/txSignaturePreimage"
import { validateTx } from "@/libs/blockchain/validation/txValidator"
import { verifySystemRelayTx } from "@/libs/blockchain/validation/systemRelayTx"
import { BATCH_SIGNATURE_DOMAIN } from "@/libs/l2ps/constants"
import devnetGenesis from "../../testing/devnet/genesis.devnet.json"
import template from "../../docs/mainnet/genesis.template.json"

mock.module("@/libs/blockchain/validation/txValidatorPool", () => ({
    default: {
        getInstance: () => ({
            verifyRelayTx: (tx: Transaction, refuse: boolean) =>
                verifySystemRelayTx(JSON.parse(JSON.stringify(tx)), refuse),
            validate: (txs: Transaction[], isPostFork: boolean, domain: any) =>
                Promise.all(txs.map(tx => validateTx(tx, null, isPostFork, domain))),
        }),
    },
}))

const { verifyRelayTxInPool } = await import("@/libs/blockchain/validation/relayVerifyPool")
const { signatureRulesAt } = await import("@/libs/blockchain/validation/txSignatureRules")
const { verifyBlockTxSignatures } = await import(
    "@/libs/blockchain/validation/verifyBlockTxSignatures"
)
const { unifiedCrypto: ucrypto, hexToUint8Array } = await import(
    "../../node_modules/@kynesyslabs/demosdk/build/encryption/unifiedCrypto.js"
)

const CHAIN_ID = 1337
const ACTIVATION = 100
const IDENTITY_POINT = "0x01" + "00".repeat(31)
const ZERO_S = "01" + "00".repeat(63)

function txFrom(from: string, sign: (preimage: Uint8Array) => string, nonce = 1): Transaction {
    const content = {
        type: "native",
        from,
        from_ed25519_address: from,
        to: "0x" + "ef".repeat(32),
        amount: 1,
        data: ["native", {}],
        gcr_edits: [],
        nonce,
        timestamp: 1_760_000_000_000 + nonce,
        transaction_fee: { network_fee: 0, rpc_fee: 0, additional_fee: 0, rpc_address: null },
    }
    const hash = createHash("sha256")
        .update(serializeTxContent(content as any, true), "utf8")
        .digest("hex")
    return {
        hash,
        content,
        signature: { type: "ed25519", data: sign(txSignaturePreimage(hash, CHAIN_ID, true)) },
    } as unknown as Transaction
}

/** An `l2psBatch` relay tx, hashed and signed the way the batch aggregator does. */
function relayFrom(
    from: string,
    sign: (message: Uint8Array) => string,
    extra: Record<string, unknown> = {},
    fields: Partial<Record<"nonce" | "amount", null>> = {},
): Transaction {
    const content = {
        type: "l2psBatch",
        from,
        to: from,
        from_ed25519_address: from,
        amount: 0,
        timestamp: 1_760_000_000_123,
        nonce: 1_760_000_000_123,
        fee: 0,
        ...fields,
        data: ["l2psBatch", { block_number: 7, batch_hash: "ab".repeat(32), transaction_count: 3, ...extra }],
        transaction_fee: { network_fee: 0, rpc_fee: 0, additional_fee: 0, rpc_address: null },
    }
    const contentString = JSON.stringify(content)
    return {
        hash: createHash("sha256").update(contentString).digest("hex"),
        content,
        signature: {
            type: "ed25519",
            data: sign(new TextEncoder().encode(`${BATCH_SIGNATURE_DOMAIN}:${contentString}`)),
            domain: BATCH_SIGNATURE_DOMAIN,
        },
    } as unknown as Transaction
}

function honestKey() {
    const { publicKey, privateKey } = generateKeyPairSync("ed25519")
    const from =
        "0x" + publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("hex")
    const sign = (message: Uint8Array) =>
        edSign(null, Buffer.from(message), privateKey).toString("hex")
    return { from, sign }
}

const blockOf = (number: number, txs: Transaction[]) =>
    ({ number, content: { ordered_transactions: txs.map(t => t.hash) } }) as unknown as Pick<
        Block,
        "number" | "content"
    >

describe("ed25519SmallOrderRefusal fork", () => {
    let saved: ForkConfigByName
    let savedChainId: number | null

    beforeEach(() => {
        saved = getSharedState.forkConfig
        savedChainId = getSharedState.chainId
        getSharedState.forkConfig = cloneDefaultForkConfig()
        getSharedState.chainId = CHAIN_ID
    })

    afterEach(() => {
        getSharedState.forkConfig = saved
        getSharedState.chainId = savedChainId
    })

    it("is inactive by default", () => {
        expect(DEFAULT_FORK_CONFIG.ed25519SmallOrderRefusal.activationHeight).toBeNull()
        expect(isForkActive("ed25519SmallOrderRefusal", 1_000_000)).toBe(false)
        expect(signatureRulesAt(1_000_000).signatureDomain.ed25519SmallOrderRefusal).toBe(false)
    })

    it("is copied, not shared, by the default clone", () => {
        const a = cloneDefaultForkConfig()
        a.ed25519SmallOrderRefusal.activationHeight = 5
        expect(cloneDefaultForkConfig().ed25519SmallOrderRefusal.activationHeight).toBeNull()
    })

    it("is scheduled at 0 by the mainnet template and the devnet genesis", () => {
        const forks = template.forks as Record<string, { activationHeight: unknown }>
        expect(forks.ed25519SmallOrderRefusal.activationHeight).toBe(0)
        loadForkConfigFromGenesis(devnetGenesis)
        expect(isForkActive("ed25519SmallOrderRefusal", 0)).toBe(true)
    })

    it("refuses a malformed activation height", () => {
        for (const activationHeight of [-1, 1.5, "0"]) {
            expect(() =>
                loadForkConfigFromGenesis({
                    forks: { ed25519SmallOrderRefusal: { activationHeight } },
                }),
            ).toThrow(ForkConfigValidationError)
        }
    })

    it("sets the block rule from its height", () => {
        loadForkConfigFromGenesis({
            forks: { ed25519SmallOrderRefusal: { activationHeight: ACTIVATION } },
        })
        expect(signatureRulesAt(ACTIVATION - 1).signatureDomain.ed25519SmallOrderRefusal).toBe(
            false,
        )
        expect(signatureRulesAt(ACTIVATION).signatureDomain.ed25519SmallOrderRefusal).toBe(true)
    })

    it("makes a block carrying a small-order key's signature invalid from its height", async () => {
        loadForkConfigFromGenesis({
            properties: { id: CHAIN_ID },
            forks: {
                ed25519SmallOrderRefusal: { activationHeight: ACTIVATION },
                signatureDomain: { activationHeight: 0 },
            },
        })
        const forged = txFrom(IDENTITY_POINT, () => ZERO_S)

        const at = await verifyBlockTxSignatures(blockOf(ACTIVATION, [forged]), [forged])
        expect(at.valid).toBe(false)
        expect(at.reason).toContain("Transaction signature verification failed")

        // Below the height the verdict is the signature library's, as before.
        const library = await ucrypto.verify({
            algorithm: "ed25519",
            message: txSignaturePreimage(forged.hash, CHAIN_ID, true),
            publicKey: hexToUint8Array(IDENTITY_POINT),
            signature: hexToUint8Array(ZERO_S),
        })
        const below = await verifyBlockTxSignatures(blockOf(ACTIVATION - 1, [forged]), [forged])
        expect(below.valid).toBe(library)
    })

    it("keeps a block of ordinary signatures valid on both sides of its height", async () => {
        loadForkConfigFromGenesis({
            properties: { id: CHAIN_ID },
            forks: {
                ed25519SmallOrderRefusal: { activationHeight: ACTIVATION },
                signatureDomain: { activationHeight: 0 },
            },
        })
        const { publicKey, privateKey } = generateKeyPairSync("ed25519")
        const from =
            "0x" + publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("hex")
        const tx = txFrom(from, preimage =>
            edSign(null, Buffer.from(preimage), privateKey).toString("hex"),
        )
        for (const height of [ACTIVATION - 1, ACTIVATION, ACTIVATION + 1]) {
            expect(await verifyBlockTxSignatures(blockOf(height, [tx]), [tx])).toEqual({
                valid: true,
            })
        }
    })

    describe("system relay transactions", () => {
        it("ignores a legacy verifier callback supplied by a JavaScript caller", async () => {
            const { from, sign } = honestKey()
            const tx = relayFrom(from, sign)
            const verdict = await Reflect.apply(verifySystemRelayTx, undefined, [
                tx,
                true,
                async () => false,
            ])
            expect(verdict).toEqual({ hash: tx.hash, valid: true })
        })

        for (const [field, reason] of [
            ["nonce", "Transaction nonce is not an int8 Postgres reads"],
            ["amount", "Transaction amount is not an integer"],
        ] as const) {
            it(`refuses an overflowing relay ${field} before JSON turns it into null`, async () => {
                const { from, sign } = honestKey()
                const signed = relayFrom(from, sign, {}, { [field]: null })
                expect((await verifySystemRelayTx(signed, true)).valid).toBe(true)

                const wire = JSON.stringify(signed).replace(`"${field}":null`, `"${field}":1e400`)
                const tx = JSON.parse(wire)
                expect(tx.content[field]).toBe(Infinity)
                expect(await verifyRelayTxInPool(tx, true)).toEqual({
                    hash: signed.hash,
                    valid: false,
                    reason,
                })
            })
        }

        it("checks a signed relay and rejects a mismatched hash in a real worker", async () => {
            const { from, sign } = honestKey()
            const tx = relayFrom(from, sign, {
                nested: [[1, -0], ["雪🌍", "\ud800", "90071992547409931234567890"]],
                keys: { ["__proto__"]: "own", "10": "ten", "2": "two" },
            })
            const worker = new Worker(
                new URL("../libs/blockchain/validation/txValidatorWorker.ts", import.meta.url),
                { workerData: { masterSeed: new Uint8Array(64).fill(1) } },
            )
            async function verify(batch: Transaction) {
                const reply = once(worker, "message")
                const txJson = JSON.stringify(batch)
                expect(JSON.stringify(JSON.parse(txJson).content)).toBe(JSON.stringify(batch.content))
                worker.postMessage({
                    type: "verifyRelayTx",
                    requestId: batch.hash,
                    txJson,
                    refuseSmallOrderEd25519: true,
                } satisfies WorkerRequest)
                const [message] = await reply
                expect(message.type).toBe("verifyRelayTxResult")
                expect(message.requestId).toBe(batch.hash)
                expect(message.result).toEqual(await verifySystemRelayTx(batch, true))
                return message.result
            }

            try {
                const [ready] = await once(worker, "message")
                expect(ready.type).toBe("ready")
                expect(await verify(tx)).toEqual({ hash: tx.hash, valid: true })
                const hash = "00".repeat(32)
                expect(await verify({ ...tx, hash })).toEqual({
                    hash,
                    valid: false,
                    reason: "Transaction is not coherent",
                })
            } finally {
                await worker.terminate()
            }
        }, 15_000)

        const forged = () => relayFrom(IDENTITY_POINT, () => ZERO_S)

        it("refuses a small-order sender or zero S when asked, and leaves it to the library when not", async () => {
            const tx = forged()
            const refused = await verifySystemRelayTx(tx, true)
            expect(refused.valid).toBe(false)
            expect(refused.reason).toBe("system relay signature verification failed")

            // Not asked, the verdict is the signature library's, as before.
            const library = await ucrypto.verify({
                algorithm: "ed25519",
                message: new TextEncoder().encode(
                    `${BATCH_SIGNATURE_DOMAIN}:${JSON.stringify(tx.content)}`,
                ),
                publicKey: hexToUint8Array(IDENTITY_POINT),
                signature: hexToUint8Array(ZERO_S),
            })
            expect((await verifySystemRelayTx(tx, false)).valid).toBe(library)
        })

        it("makes a block carrying one invalid from the fork's height", async () => {
            loadForkConfigFromGenesis({
                forks: { ed25519SmallOrderRefusal: { activationHeight: ACTIVATION } },
            })
            const tx = forged()
            const library = (await verifySystemRelayTx(tx, false)).valid

            const below = await verifyBlockTxSignatures(blockOf(ACTIVATION - 1, [tx]), [tx])
            expect(below.valid).toBe(library)

            const at = await verifyBlockTxSignatures(blockOf(ACTIVATION, [tx]), [tx])
            expect(at.valid).toBe(false)
            expect(at.reason).toContain("system relay signature verification failed")
        })

        it("leaves block verdicts as before while the fork is off", async () => {
            const tx = forged()
            const library = (await verifySystemRelayTx(tx, false)).valid
            for (const height of [1, ACTIVATION, 1_000_000]) {
                expect((await verifyBlockTxSignatures(blockOf(height, [tx]), [tx])).valid).toBe(
                    library,
                )
            }
        })

        it("passes an honest relay tx with the fork on, off and at every height", async () => {
            const { from, sign } = honestKey()
            const tx = relayFrom(from, sign)
            expect(await verifySystemRelayTx(tx, true)).toEqual({ hash: tx.hash, valid: true })
            expect(await verifySystemRelayTx(tx, false)).toEqual({ hash: tx.hash, valid: true })
            for (const activationHeight of [null, ACTIVATION]) {
                getSharedState.forkConfig.ed25519SmallOrderRefusal.activationHeight =
                    activationHeight
                for (const height of [ACTIVATION - 1, ACTIVATION, ACTIVATION + 1]) {
                    expect(await verifyBlockTxSignatures(blockOf(height, [tx]), [tx])).toEqual({
                        valid: true,
                    })
                }
            }
        })
    })
})
