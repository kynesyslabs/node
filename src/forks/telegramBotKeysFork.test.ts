/**
 * Under `telegramBotKeys` a Telegram attestation counts only when one of the
 * bot keys the genesis lists signed it, and never when the account it links
 * signed it as the bot. Below the fork height any genesis account with 1000
 * DEM or more still counts as a bot, so old blocks replay the same way.
 */

import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test"
import { generateKeyPairSync, sign } from "node:crypto"
import { verifyWeb2Proof } from "@/libs/abstraction"
import TxValidatorPool from "@/libs/blockchain/validation/txValidatorPool"
import { DEFAULT_FORK_CONFIG, cloneDefaultForkConfig, type ForkConfigByName } from "@/forks/forkConfig"
import { ForkConfigValidationError, loadForkConfigFromGenesis } from "@/forks/loadForkConfig"
import { getSharedState } from "@/utilities/sharedState"
import template from "../../docs/mainnet/genesis.template.json"

function key() {
    const { publicKey, privateKey } = generateKeyPairSync("ed25519")
    const raw = Buffer.from(publicKey.export({ format: "jwk" }).x as string, "base64url")
    return {
        hex: "0x" + raw.toString("hex"),
        sign: (text: string) => sign(null, Buffer.from(text), privateKey).toString("hex"),
    }
}

const user = key()
const bot = key()
const rich = key()

/** The user's attestation, signed by `by` as the bot. */
function claim(signer: ReturnType<typeof key>, by: ReturnType<typeof key>) {
    const challenge = "demos-telegram-challenge"
    const payload = {
        telegram_user_id: "42",
        username: "alice",
        challenge,
        signature: signer.sign(challenge),
        public_key: signer.hex,
        timestamp: 1,
        bot_address: by.hex,
        group_membership: true,
    }
    return {
        context: "telegram",
        username: "alice",
        userId: "42",
        proof: { payload, signature: { type: "ed25519", data: by.sign(JSON.stringify(payload)) } },
    } as any
}

const forks = (height: number, bots?: string[]) => ({
    forks: {
        telegramSenderBinding: { activationHeight: 0 },
        telegramBotKeys: { activationHeight: height, ...(bots ? { bots } : {}) },
    },
})

describe("telegramBotKeys", () => {
    let saved: { forkConfig: ForkConfigByName; lastBlockNumber: number; genesisIdentities: Set<string> }
    let pool: ReturnType<typeof spyOn>

    beforeEach(() => {
        saved = {
            forkConfig: getSharedState.forkConfig,
            lastBlockNumber: getSharedState.lastBlockNumber,
            genesisIdentities: getSharedState.genesisIdentities,
        }
        getSharedState.forkConfig = cloneDefaultForkConfig()
        // Both hold 1000 DEM or more at genesis
        getSharedState.genesisIdentities = new Set([bot.hex, rich.hex])
        pool = spyOn(TxValidatorPool, "getInstance").mockReturnValue({
            verify: async () => {
                throw new Error("no workers available")
            },
        } as any)
    })

    afterEach(() => {
        pool.mockRestore()
        getSharedState.forkConfig = saved.forkConfig
        getSharedState.lastBlockNumber = saved.lastBlockNumber
        getSharedState.genesisIdentities = saved.genesisIdentities
    })

    it("ships dormant and is scheduled at 0 by the mainnet genesis template, with bot keys to fill", () => {
        expect(DEFAULT_FORK_CONFIG.telegramBotKeys.activationHeight).toBeNull()
        const entry = (template.forks as Record<string, { activationHeight: unknown; bots?: unknown }>).telegramBotKeys
        expect(entry.activationHeight).toBe(0)
        expect(Array.isArray(entry.bots)).toBe(true)
    })

    it("refuses a genesis account that signs its own link as the bot", async () => {
        const selfBot = claim(rich, rich)
        getSharedState.lastBlockNumber = 5
        loadForkConfigFromGenesis(forks(10, [bot.hex]))
        // Below the fork: the old rule still counts it as a bot
        expect((await verifyWeb2Proof(selfBot, rich.hex)).success).toBe(true)

        getSharedState.forkConfig = cloneDefaultForkConfig()
        loadForkConfigFromGenesis(forks(0, [bot.hex]))
        const r = await verifyWeb2Proof(selfBot, rich.hex)
        expect(r.success).toBe(false)
        expect(r.message).toContain("signed by the account it links")
    })

    it("refuses a genesis account that is not a listed bot key", async () => {
        loadForkConfigFromGenesis(forks(0, [bot.hex]))
        getSharedState.lastBlockNumber = 5
        const r = await verifyWeb2Proof(claim(user, rich), user.hex)
        expect(r.success).toBe(false)
        expect(r.message).toContain("not a Telegram bot key")
    })

    it("refuses a listed bot that signs its own link", async () => {
        loadForkConfigFromGenesis(forks(0, [bot.hex]))
        getSharedState.lastBlockNumber = 5
        const r = await verifyWeb2Proof(claim(bot, bot), bot.hex)
        expect(r.success).toBe(false)
        expect(r.message).toContain("signed by the account it links")
    })

    it("accepts a listed bot key in any spelling, and a bot outside the genesis balances", async () => {
        getSharedState.genesisIdentities = new Set()
        loadForkConfigFromGenesis(forks(0, [bot.hex.slice(2).toUpperCase()]))
        getSharedState.lastBlockNumber = 5
        expect((await verifyWeb2Proof(claim(user, bot), user.hex)).success).toBe(true)
    })

    it("accepts no Telegram link when scheduled without bot keys", async () => {
        loadForkConfigFromGenesis(forks(0))
        getSharedState.lastBlockNumber = 5
        expect((await verifyWeb2Proof(claim(user, bot), user.hex)).success).toBe(false)
    })

    it("refuses a genesis entry with malformed or repeated keys", () => {
        expect(() => loadForkConfigFromGenesis(forks(0, ["FILL: the bot key"]))).toThrow(ForkConfigValidationError)
        getSharedState.forkConfig = cloneDefaultForkConfig()
        expect(() => loadForkConfigFromGenesis(forks(0, [bot.hex, bot.hex.slice(2)]))).toThrow(ForkConfigValidationError)
    })
})
