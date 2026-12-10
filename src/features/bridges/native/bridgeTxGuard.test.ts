/**
 * The guard every node runs on a native bridge transaction, at admission and
 * again before a shard member approves its withdrawal. Chain, pool, config,
 * signature and SDK are stubbed; the binding rules themselves are covered in
 * depositBinding.test.ts.
 *
 * Run this file in its own `bun test` process, because its `mock.module`
 * stubs last for the whole process.
 */
import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test"

const TOKEN = "0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238"
const TANK = "0x9a3E1c4b2D0F6e8a7B5c3D1e9F0a2B4c6D8e0F1a"
const COMPILER = "ab".repeat(32)
const OTHER_COMPILER = "ef".repeat(32)
const USER = "0x" + "cd".repeat(32)
const DEPOSIT = "0x" + "12".repeat(32)

type Row = { hash: string; deposit: string }
let chainRows: Row[] = []
let poolRows: Row[] = []
let signatureValid = true

function table(rows: () => Row[]) {
    return {
        createQueryBuilder() {
            let params: { deposit: string; own: string }
            return {
                where(_sql: string, p: typeof params) {
                    params = p
                    return this
                },
                async getCount() {
                    return rows().filter(
                        r => r.deposit.toLowerCase() === params.deposit && r.hash !== params.own,
                    ).length
                },
            }
        },
    }
}

mock.module("@/libs/blockchain/chain", () => ({
    default: { transactions: table(() => chainRows), setup: async () => {} },
}))
mock.module("src/libs/blockchain/mempool_v2", () => ({
    default: { repo: table(() => poolRows) },
}))
mock.module("@/utilities/JsonConfig", () => ({
    JsonConfig: { getContractAddress: () => TOKEN, getTokenDecimals: () => 6n },
}))
mock.module("@/utilities/sharedState", () => ({
    getSharedState: { publicKeyHex: COMPILER },
}))
mock.module("./EVMSmartContractManagement", () => ({
    EVMSmartContractManagement: {
        getInstance: () => ({ getTankConfig: () => ({ address: TANK }) }),
    },
}))
mock.module("@kynesyslabs/demosdk/bridge", () => ({
    NativeBridge: class {
        generateBridgeId(_operation: unknown, deposit: string) {
            return `bridge_${deposit}`
        }
    },
}))
mock.module("@kynesyslabs/demosdk/encryption", () => ({
    hexToUint8Array: () => new Uint8Array(),
    ucrypto: { verify: async () => signatureValid },
}))
mock.module("@/libs/crypto/hashing", () => ({
    default: { sha256: () => "hash" },
}))

const { bridgeTxRefusal } = await import("./bridgeTxGuard")

function bridgeTx(hash: string, overrides: { signer?: string; bridgeId?: string } = {}) {
    return {
        hash,
        content: {
            type: "nativeBridge",
            from: USER,
            data: [
                "nativeBridge",
                {
                    txHash: DEPOSIT,
                    bridgeId: overrides.bridgeId ?? `bridge_${DEPOSIT}`,
                    operation: {
                        content: {
                            operation: {
                                address: USER,
                                from: { chain: "evm.eth.sepolia", address: "0x" + "01".repeat(20) },
                                to: { chain: "evm.base.sepolia", address: "0x" + "02".repeat(20) },
                                token: { name: "usdc", address: TOKEN, amount: "100" },
                            },
                            tankData: { type: "evm", tankAddress: TANK, amountToDeposit: "100000000", amountToPay: "100000000" },
                            validUntil: 10,
                        },
                        signature: { type: "ed25519", data: "00" },
                        rpcPublicKey: overrides.signer ?? COMPILER,
                    },
                },
            ],
        },
    }
}

beforeEach(() => {
    chainRows = []
    poolRows = []
    signatureValid = true
    delete process.env.BRIDGE_COMPILER_KEYS
})

afterEach(() => {
    delete process.env.BRIDGE_COMPILER_KEYS
})

describe("a native bridge transaction judged by the bridge guard", () => {
    it("passes when it is bound and its deposit backs nothing else", async () => {
        expect(await bridgeTxRefusal(bridgeTx("0xaa"), { checkPool: true })).toBeNull()
    })

    it("is refused when its deposit already backs a transaction in the chain", async () => {
        chainRows = [{ hash: "0xbb", deposit: DEPOSIT.toUpperCase().replace("0X", "0x") }]
        expect(await bridgeTxRefusal(bridgeTx("0xaa"), { checkPool: false })).toContain(
            "already backs a bridge transaction in the chain",
        )
    })

    it("is refused at admission when its deposit backs another pooled transaction", async () => {
        poolRows = [{ hash: "0xbb", deposit: DEPOSIT }]
        expect(await bridgeTxRefusal(bridgeTx("0xaa"), { checkPool: true })).toContain(
            "in the pool",
        )
    })

    it("is not refused for its own pool row, nor by the pool when a member judges the batch", async () => {
        poolRows = [{ hash: "0xaa", deposit: DEPOSIT }]
        expect(await bridgeTxRefusal(bridgeTx("0xaa"), { checkPool: true })).toBeNull()
        poolRows = [{ hash: "0xbb", deposit: DEPOSIT }]
        expect(await bridgeTxRefusal(bridgeTx("0xaa"), { checkPool: false })).toBeNull()
    })

    it("is refused when the compiled operation's signature does not verify", async () => {
        signatureValid = false
        expect(await bridgeTxRefusal(bridgeTx("0xaa"), { checkPool: true })).toContain(
            "signature",
        )
    })

    it("is refused when its bridge ID is not the one the operation and deposit give", async () => {
        const tx = bridgeTx("0xaa", { bridgeId: "bridge_other" })
        expect(await bridgeTxRefusal(tx, { checkPool: true })).toContain("bridge ID")
    })

    it("trusts only its own key and the keys BRIDGE_COMPILER_KEYS lists", async () => {
        const tx = bridgeTx("0xaa", { signer: OTHER_COMPILER })
        expect(await bridgeTxRefusal(tx, { checkPool: true })).toContain(
            "trusted bridge compiler",
        )
        process.env.BRIDGE_COMPILER_KEYS = ` 0x${OTHER_COMPILER.toUpperCase()} ,`
        expect(await bridgeTxRefusal(tx, { checkPool: true })).toBeNull()
    })
})
