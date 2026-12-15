import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test"
import { cloneDefaultForkConfig, type ForkConfigByName } from "@/forks/forkConfig"
import { getSharedState } from "@/utilities/sharedState"
import { PoolBusyError } from "@/libs/blockchain/validation/txValidatorPool.errors"
import { GCRMain } from "@/model/entities/GCRv2/GCR_Main"
import { UnifiedCrypto, uint8ArrayToHex } from "@kynesyslabs/demosdk/encryption"

mock.module("src/utilities/logger", () => ({
    __esModule: true,
    default: { debug: () => {}, info: () => {}, warn: () => {}, warning: () => {}, error: () => {}, only: () => {} },
}))
mock.module("@kynesyslabs/demosdk/xm-localsdk", () => ({
    XRPL: {},
    EVM: {},
    IBC: {},
    TON: {},
    SOLANA: {},
    MULTIVERSX: {},
    NEAR: {},
    BTC: {},
    APTOS: {},
}))

let verifyCalls = 0
let verifyUnlessBusyCalls = 0
let verifyImpl: (signed: any) => Promise<boolean> = async () => true

mock.module("@/libs/blockchain/validation/txValidatorPool", () => ({
    __esModule: true,
    default: {
        getInstance: () => ({
            verify: async (signed: any) => {
                verifyCalls++
                return verifyImpl(signed)
            },
            verifyUnlessBusy: async (signed: any) => {
                verifyUnlessBusyCalls++
                return verifyImpl(signed)
            },
        }),
    },
}))

const { txShapeRefusal } = await import("@/libs/blockchain/validation/txShapeRules")
const { default: IdentityManager } = await import("../identityManager")
const { applyPqcIdentityAdd } = await import("./pqcRoutines")
const { indexedValues, unstorableColumn, unstorableRow } = await import("../../storableRows")
const { default: handleIdentityRequest } = await import(
    "@/libs/network/routines/transactions/handleIdentityRequest"
)

const SENDER = "0x" + "11".repeat(32)
const SIG_HEX = "0x" + "22".repeat(64)

function pqcTx(payload: unknown) {
    return {
        content: {
            type: "identity",
            from: SENDER,
            from_ed25519_address: SENDER,
            to: SENDER,
            amount: 0,
            nonce: 1,
            data: [
                "identity",
                {
                    context: "pqc",
                    method: "pqc_identity_assign",
                    payload,
                },
            ],
        },
    }
}

function account(pqc: Record<string, any[]> = {}): any {
    return {
        pubkey: SENDER,
        identities: { xm: {}, web2: {}, pqc, ud: [] },
    }
}

function edit(data: unknown) {
    return {
        type: "identity",
        context: "pqc",
        operation: "add",
        account: SENDER,
        data,
        isRollback: false,
        txhash: "tx-pqc",
    }
}

let savedForkConfig: ForkConfigByName
let savedTip: number

function setTxShapeBinding(activationHeight: number | null) {
    const config = cloneDefaultForkConfig()
    config.txShapeBinding = { activationHeight }
    getSharedState.forkConfig = config
    getSharedState.lastBlockNumber = 100
}

beforeEach(() => {
    savedForkConfig = getSharedState.forkConfig
    savedTip = getSharedState.lastBlockNumber
    verifyCalls = 0
    verifyUnlessBusyCalls = 0
    verifyImpl = async () => true
    setTxShapeBinding(0)
})

afterEach(() => {
    getSharedState.forkConfig = savedForkConfig
    getSharedState.lastBlockNumber = savedTip
})

describe("txShapeRefusal for pqc_identity_assign", () => {
    it("accepts valid falcon and ml-dsa payloads", () => {
        const tx = pqcTx([
            { algorithm: "falcon", address: "0x" + "aa".repeat(897), signature: SIG_HEX },
            { algorithm: "ml-dsa", address: "0x" + "bb".repeat(1952), signature: SIG_HEX },
        ])
        expect(txShapeRefusal(tx)).toBeNull()
    })

    it("refuses unknown algorithms, oversized fields, and out-of-range entry counts", () => {
        expect(txShapeRefusal(pqcTx([]))).not.toBeNull()
        expect(
            txShapeRefusal(
                pqcTx(
                    Array.from({ length: 5 }, (_, i) => ({
                        algorithm: "falcon",
                        address: `0x${i.toString(16).padStart(64, "0")}`,
                        signature: SIG_HEX,
                    })),
                ),
            ),
        ).not.toBeNull()
        expect(
            txShapeRefusal(
                pqcTx([{ algorithm: "unknown-pqc", address: "0x" + "aa".repeat(32), signature: SIG_HEX }]),
            ),
        ).not.toBeNull()
        expect(
            txShapeRefusal(
                pqcTx([{ algorithm: "falcon", address: "a".repeat(4097), signature: SIG_HEX }]),
            ),
        ).not.toBeNull()
        expect(
            txShapeRefusal(
                pqcTx([{ algorithm: "falcon", address: "0x" + "aa".repeat(32), signature: "b".repeat(257) }]),
            ),
        ).not.toBeNull()
    })
})

describe("IdentityManager.verifyPqcPayload and handleIdentityRequest", () => {
    it("refuses oversized or too-many payloads before calling the validator pool", async () => {
        const oversized = await IdentityManager.verifyPqcPayload(
            [{ algorithm: "falcon", address: "a".repeat(4097), signature: SIG_HEX }],
            SENDER,
        )
        expect(oversized.success).toBe(false)
        expect(verifyCalls).toBe(0)
        expect(verifyUnlessBusyCalls).toBe(0)

        const tooMany = await IdentityManager.verifyPqcPayload(
            Array.from({ length: 5 }, (_, i) => ({
                algorithm: "falcon" as const,
                address: `0x${i.toString(16).padStart(64, "0")}`,
                signature: SIG_HEX,
            })),
            SENDER,
        )
        expect(tooMany.success).toBe(false)
        expect(verifyCalls).toBe(0)
        expect(verifyUnlessBusyCalls).toBe(0)

        const badAlg = await IdentityManager.verifyPqcPayload(
            [{ algorithm: "rsa" as any, address: "0x" + "aa".repeat(32), signature: SIG_HEX }],
            SENDER,
        )
        expect(badAlg.success).toBe(false)
        expect(verifyCalls).toBe(0)
        expect(verifyUnlessBusyCalls).toBe(0)
    })

    it("verifies a valid PQC assign through verifyUnlessBusy", async () => {
        const crypto = UnifiedCrypto.getInstance()
        await crypto.generateIdentity("ed25519")
        const ed = await crypto.getIdentity("ed25519")
        const senderHex = uint8ArrayToHex(ed.publicKey as Uint8Array)
        const pqcAddress = "0x" + "cc".repeat(897)
        const signed = await crypto.sign("ed25519", new TextEncoder().encode(pqcAddress))
        const sigHex = uint8ArrayToHex(signed.signature)

        verifyImpl = async obj => crypto.verify(obj)

        const tx = {
            content: {
                type: "identity",
                from: senderHex,
                from_ed25519_address: senderHex,
                to: senderHex,
                amount: 0,
                nonce: 1,
                data: [
                    "identity",
                    {
                        context: "pqc",
                        method: "pqc_identity_assign",
                        payload: [{ algorithm: "falcon", address: pqcAddress, signature: sigHex }],
                    },
                ],
            },
        }
        const res = await handleIdentityRequest(tx as any, senderHex)
        expect(res.success).toBe(true)
        expect(verifyCalls).toBe(0)
        expect(verifyUnlessBusyCalls).toBe(1)
    })

    it("returns a retryable refusal when the validator pool is busy", async () => {
        verifyImpl = async () => {
            throw new PoolBusyError()
        }
        const res = await IdentityManager.verifyPqcPayload(
            [{ algorithm: "falcon", address: "0x" + "aa".repeat(32), signature: SIG_HEX }],
            SENDER,
        )
        expect(res.success).toBe(false)
        expect((res as any).retryable).toBe(true)
        expect(verifyCalls).toBe(0)
        expect(verifyUnlessBusyCalls).toBe(1)
    })

    it("stops verifying once the deadline passes", async () => {
        verifyImpl = () => new Promise(() => {})
        const res = await IdentityManager.verifyPqcPayload(
            [{ algorithm: "falcon", address: "0x" + "aa".repeat(32), signature: SIG_HEX }],
            SENDER,
            performance.now() + 25,
        )
        expect(res.success).toBe(false)
        expect((res as any).retryable).toBe(true)
        expect(verifyCalls).toBe(0)
        expect(verifyUnlessBusyCalls).toBe(1)
    })
})

describe("applyPqcIdentityAdd bounds", () => {
    it("enforces algorithm, length, per-tx count, and per-account key cap under txShapeBinding", async () => {
        const gcr = account()

        const badAlg = await applyPqcIdentityAdd(
            edit([{ algorithm: "other", address: "0x1", signature: "0x2", timestamp: 1 }]),
            gcr,
        )
        expect(badAlg.success).toBe(false)

        const bigAddr = await applyPqcIdentityAdd(
            edit([{ algorithm: "falcon", address: "a".repeat(4097), signature: "0x2", timestamp: 1 }]),
            gcr,
        )
        expect(bigAddr.success).toBe(false)

        const bigSig = await applyPqcIdentityAdd(
            edit([{ algorithm: "falcon", address: "0x1", signature: "b".repeat(257), timestamp: 1 }]),
            gcr,
        )
        expect(bigSig.success).toBe(false)

        const tooMany = await applyPqcIdentityAdd(
            edit(
                Array.from({ length: 5 }, (_, i) => ({
                    algorithm: "falcon",
                    address: `0x${i}`,
                    signature: "0x2",
                    timestamp: 1,
                })),
            ),
            gcr,
        )
        expect(tooMany.success).toBe(false)

        // Add 16 falcon keys (4 batches of 4)
        for (let batch = 0; batch < 4; batch++) {
            const entries = Array.from({ length: 4 }, (_, j) => ({
                algorithm: "falcon",
                address: `0xfalcon_${batch}_${j}`,
                signature: SIG_HEX,
                timestamp: 100 + batch,
            }))
            const ok = await applyPqcIdentityAdd(edit(entries), gcr)
            expect(ok.success).toBe(true)
        }
        expect(gcr.identities.pqc.falcon).toHaveLength(16)

        // 17th falcon key is refused and leaves existing keys unchanged
        const seventeenth = await applyPqcIdentityAdd(
            edit([{ algorithm: "falcon", address: "0xfalcon_overflow", signature: SIG_HEX, timestamp: 200 }]),
            gcr,
        )
        expect(seventeenth.success).toBe(false)
        expect(gcr.identities.pqc.falcon).toHaveLength(16)

        // ml-dsa has its own independent 16-key cap
        const mldsa = await applyPqcIdentityAdd(
            edit([{ algorithm: "ml-dsa", address: "0x" + "dd".repeat(1952), signature: SIG_HEX, timestamp: 201 }]),
            gcr,
        )
        expect(mldsa.success).toBe(true)
        expect(gcr.identities.pqc["ml-dsa"]).toHaveLength(1)
    })

    it("keeps pre-fork apply behavior when txShapeBinding is dormant", async () => {
        setTxShapeBinding(null)
        const gcr = account()
        const res = await applyPqcIdentityAdd(
            edit([{ algorithm: "custom", address: "a".repeat(5000), signature: "0x1", timestamp: 1 }]),
            gcr,
        )
        expect(res.success).toBe(true)
    })
})

describe("unstorableColumn identities size cap", () => {
    const bigIdentities = (bytes: number) => ({
        xm: {},
        web2: {},
        pqc: { falcon: [{ address: "a".repeat(bytes), signature: "0x1", timestamp: 1 }] },
        ud: [],
    })

    it("refuses identities over 256 KiB under txShapeBinding and allows smaller ones", () => {
        const small = account({ falcon: [{ address: "0x" + "aa".repeat(897), signature: SIG_HEX, timestamp: 1 }] })
        expect(unstorableColumn(GCRMain, small)).toBeNull()

        const oversized = { pubkey: SENDER, identities: bigIdentities(270_000) }
        expect(unstorableColumn(GCRMain, oversized)).toBe("identities")
        expect(unstorableRow("accounts", oversized)).toBe("accounts.identities")
    })

    it("allows non-growing edits on an already oversized row while refusing growth", () => {
        const existing = { pubkey: SENDER, identities: bigIdentities(270_000) }
        const stored = indexedValues("accounts", existing)

        expect(unstorableRow("accounts", existing, stored)).toBeNull()
        const shrunk = { pubkey: SENDER, identities: bigIdentities(265_000) }
        expect(unstorableRow("accounts", shrunk, stored)).toBeNull()
        const grown = { pubkey: SENDER, identities: bigIdentities(270_100) }
        expect(unstorableRow("accounts", grown, stored)).toBe("accounts.identities")
    })

    it("does not enforce the identities size cap while txShapeBinding is dormant", () => {
        setTxShapeBinding(null)
        const oversized = { pubkey: SENDER, identities: bigIdentities(270_000) }
        expect(unstorableColumn(GCRMain, oversized)).toBeNull()
    })
})
