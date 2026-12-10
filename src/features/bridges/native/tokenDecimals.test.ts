import { describe, expect, it } from "bun:test"
import { readFileSync } from "fs"
import { decimalsFromConfig, decimalsMismatch, rawAmount } from "./tokenDecimals"

describe("token decimals per chain", () => {
    it("scales whole units by each token's decimals", () => {
        expect(rawAmount("100", 6n)).toBe(100_000_000n)
        expect(rawAmount("100", 18n)).toBe(100n * 10n ** 18n)
    })

    it("refuses every other spelling of an amount", () => {
        for (const amount of ["100.0", "0100", " 100", "+100", "0x64", "1e2", "0", "", 100]) {
            expect(() => rawAmount(amount, 6n)).toThrow("whole number")
        }
    })

    it("takes only a sane whole count from configuration", () => {
        expect(decimalsFromConfig(6)).toBe(6n)
        expect(decimalsFromConfig(18)).toBe(18n)
        for (const value of [undefined, null, "6", 6.5, -1, 37]) {
            expect(decimalsFromConfig(value)).toBeNull()
        }
    })

    it("does not start a tank whose configured decimals are missing or not the token's", () => {
        expect(decimalsMismatch("evm.bsc.mainnet", 18n, 18n)).toBeNull()
        expect(decimalsMismatch("evm.bsc.mainnet", 6n, 18n)).toContain("has 18 decimals, but 6 are configured")
        expect(decimalsMismatch("evm.bsc.mainnet", null, 18n)).toContain("no token decimals configured")
    })

    it("configures decimals for every chain with a configured token", () => {
        const tokens = JSON.parse(readFileSync("config/usdcContracts.json", "utf8")).usdc
        const decimals = JSON.parse(readFileSync("config/stablecoinDecimals.json", "utf8")).usdc
        expect(Object.keys(decimals).sort()).toEqual(Object.keys(tokens).sort())
        expect(decimals["evm.bsc.mainnet"]).toBe(18)
    })
})
