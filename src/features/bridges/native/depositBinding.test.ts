import { describe, expect, it } from "bun:test"
import {
    BridgeBindingContext,
    bridgeBindingRefusal,
    firstPerDeposit,
} from "./depositBinding"

const TOKEN = "0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238"
const TANK = "0x9a3E1c4b2D0F6e8a7B5c3D1e9F0a2B4c6D8e0F1a"
const COMPILER = "ab".repeat(32)
const USER = "0x" + "cd".repeat(32)
const DEPOSIT = "0x" + "12".repeat(32)

function compiled(overrides: {
    token?: string
    tank?: string
    amount?: string
    amountToDeposit?: unknown
    amountToPay?: unknown
    signer?: string
    address?: string
} = {}) {
    return {
        content: {
            operation: {
                address: overrides.address ?? USER,
                from: { chain: "evm.eth.sepolia", address: "0x" + "01".repeat(20) },
                to: { chain: "evm.base.sepolia", address: "0x" + "02".repeat(20) },
                token: {
                    name: "usdc",
                    address: overrides.token ?? TOKEN,
                    amount: overrides.amount ?? "100",
                },
            },
            tankData: {
                type: "evm",
                tankAddress: overrides.tank ?? TANK,
                amountToDeposit:
                    "amountToDeposit" in overrides
                        ? overrides.amountToDeposit
                        : "100000000",
                amountToPay: "amountToPay" in overrides ? overrides.amountToPay : "100000000",
            },
            validUntil: 10,
        },
        signature: { type: "ed25519", data: "00" },
        rpcPublicKey: overrides.signer ?? COMPILER,
    }
}

const ctx: BridgeBindingContext = {
    configuredToken: TOKEN,
    configuredTank: TANK,
    sourceDecimals: 6n,
    destinationDecimals: 6n,
    trustedCompilerKeys: new Set([COMPILER]),
    submitter: USER,
}

describe("a native bridge operation bound to its deposit and this node's configuration", () => {
    it("is accepted when token, tank, compiler, sender and amounts all match", () => {
        expect(bridgeBindingRefusal(compiled(), DEPOSIT, ctx)).toBeNull()
    })

    it("compares addresses and keys without regard to case or a 0x prefix", () => {
        const op = compiled({
            token: TOKEN.toLowerCase(),
            tank: TANK.toUpperCase().replace("0X", "0x"),
            signer: "0x" + COMPILER.toUpperCase(),
            address: USER.toUpperCase().replace("0X", "0x"),
        })
        expect(bridgeBindingRefusal(op, DEPOSIT, ctx)).toBeNull()
    })

    it("is refused when the token address is not the configured contract", () => {
        const op = compiled({ token: "0x" + "66".repeat(20) })
        expect(bridgeBindingRefusal(op, DEPOSIT, ctx)).toContain("token address")
    })

    it("is refused when the tank address is not the configured tank", () => {
        const op = compiled({ tank: "0x" + "66".repeat(20) })
        expect(bridgeBindingRefusal(op, DEPOSIT, ctx)).toContain("tank address")
    })

    it("is refused when the source chain has no configured token or tank", () => {
        expect(
            bridgeBindingRefusal(compiled(), DEPOSIT, { ...ctx, configuredToken: null }),
        ).toContain("token address")
        expect(
            bridgeBindingRefusal(compiled(), DEPOSIT, { ...ctx, configuredTank: null }),
        ).toContain("tank address")
    })

    it("is refused when a key this node does not trust compiled it", () => {
        const op = compiled({ signer: "ef".repeat(32) })
        expect(bridgeBindingRefusal(op, DEPOSIT, ctx)).toContain("trusted bridge compiler")
        expect(
            bridgeBindingRefusal(compiled(), DEPOSIT, { ...ctx, trustedCompilerKeys: new Set() }),
        ).toContain("trusted bridge compiler")
    })

    it("is refused when the operation names another account than its sender", () => {
        const op = compiled({ address: "0x" + "ee".repeat(32) })
        expect(bridgeBindingRefusal(op, DEPOSIT, ctx)).toContain("sender")
    })

    it("refuses every other spelling of the same amount, so one deposit has one bridge ID", () => {
        for (const amount of ["100.0", "0100", " 100", "100 ", "+100", "0x64", "1e2", "0", ""]) {
            expect(bridgeBindingRefusal(compiled({ amount }), DEPOSIT, ctx)).toContain(
                "whole number",
            )
        }
    })

    it("is refused when the amount to deposit is not the token amount", () => {
        expect(
            bridgeBindingRefusal(compiled({ amountToDeposit: "100000001" }), DEPOSIT, ctx),
        ).toContain("amount to deposit")
        expect(
            bridgeBindingRefusal(compiled({ amountToDeposit: "0x5f5e100" }), DEPOSIT, ctx),
        ).toContain("amount to deposit")
        expect(
            bridgeBindingRefusal(compiled({ amountToDeposit: 100000000n }), DEPOSIT, ctx),
        ).toBeNull()
    })

    it("scales the deposit by the source token's decimals and the payout by the destination's", () => {
        // An 18-decimal source token (BSC's USDC) paid out on a 6-decimal one
        const bsc = { ...ctx, sourceDecimals: 18n, destinationDecimals: 6n }
        const right = compiled({ amountToDeposit: (100n * 10n ** 18n).toString(), amountToPay: "100000000" })
        expect(bridgeBindingRefusal(right, DEPOSIT, bsc)).toBeNull()
        // The same raw number on both sides deposits 10^-12 of what it pays
        expect(bridgeBindingRefusal(compiled(), DEPOSIT, bsc)).toContain("amount to deposit")
        // A payout in the source token's units pays 10^12 times too much
        const overpaid = compiled({ amountToDeposit: (100n * 10n ** 18n).toString(), amountToPay: (100n * 10n ** 18n).toString() })
        expect(bridgeBindingRefusal(overpaid, DEPOSIT, bsc)).toContain("amount to pay")
    })

    it("is refused without an amount to pay, or with one that is not the token amount", () => {
        expect(bridgeBindingRefusal(compiled({ amountToPay: undefined }), DEPOSIT, ctx)).toContain("amount to pay")
        expect(bridgeBindingRefusal(compiled({ amountToPay: "100000001" }), DEPOSIT, ctx)).toContain("amount to pay")
    })

    it("is refused when either chain has no configured decimals", () => {
        expect(bridgeBindingRefusal(compiled(), DEPOSIT, { ...ctx, sourceDecimals: null })).toContain(
            "decimals are configured on evm.eth.sepolia",
        )
        expect(bridgeBindingRefusal(compiled(), DEPOSIT, { ...ctx, destinationDecimals: null })).toContain(
            "decimals are configured on evm.base.sepolia",
        )
    })

    it("is refused without a 32-byte deposit hash", () => {
        for (const hash of [undefined, "", "0x12", DEPOSIT + "00", DEPOSIT.slice(2)]) {
            expect(bridgeBindingRefusal(compiled(), hash, ctx)).toContain("deposit transaction hash")
        }
    })
})

describe("bridge transactions in one batch", () => {
    const tx = (hash: string, deposit: unknown) => ({ hash, deposit })

    it("keep the first transaction per deposit and refuse the later ones, whatever the case", () => {
        const txs = [
            tx("a", DEPOSIT),
            tx("b", DEPOSIT.toUpperCase().replace("0X", "0x")),
            tx("c", "0x" + "34".repeat(32)),
            tx("d", undefined),
            tx("e", DEPOSIT),
        ]
        const { first, refused } = firstPerDeposit(txs, t => t.deposit)
        expect(first.map(t => t.hash)).toEqual(["a", "c"])
        expect(refused.map(t => t.hash)).toEqual(["b", "d", "e"])
    })
})
