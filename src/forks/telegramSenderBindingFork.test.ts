/**
 * Under `telegramSenderBinding` a Telegram attestation links only to the
 * account whose key signed its challenge. Before the fork any account could
 * submit an attestation issued to someone else; that stays true at heights
 * below the fork, so old blocks replay the same way.
 */

import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test"
import { generateKeyPairSync, sign } from "node:crypto"
import { verifyWeb2Proof } from "@/libs/abstraction"
import TxValidatorPool from "@/libs/blockchain/validation/txValidatorPool"
import { DEFAULT_FORK_CONFIG, cloneDefaultForkConfig, type ForkConfigByName } from "@/forks/forkConfig"
import { loadForkConfigFromGenesis } from "@/forks/loadForkConfig"
import { getSharedState } from "@/utilities/sharedState"
import template from "../../docs/mainnet/genesis.template.json"

/** An ed25519 key: its 0x hex public key and a signer over UTF-8 text. */
function key() {
    const { publicKey, privateKey } = generateKeyPairSync("ed25519")
    const raw = Buffer.from(publicKey.export({ format: "jwk" }).x as string, "base64url")
    return {
        hex: "0x" + raw.toString("hex"),
        sign: (text: string) => sign(null, Buffer.from(text), privateKey).toString("hex"),
    }
}

const owner = key()
const other = key()
const bot = key()
const OWNER = owner.hex
const BOT = bot.hex

/** An attestation the user `signer` signed, issued to `issuedTo`, signed by the bot. */
function claim(signer: ReturnType<typeof key>, issuedTo = signer.hex) {
    const challenge = "demos-telegram-challenge"
    const payload = {
        telegram_user_id: "42",
        username: "alice",
        challenge,
        signature: signer.sign(challenge),
        public_key: issuedTo,
        timestamp: 1,
        bot_address: BOT,
        group_membership: true,
    }
    return {
        context: "telegram",
        username: "alice",
        userId: "42",
        proof: { payload, signature: { type: "ed25519", data: bot.sign(JSON.stringify(payload)) } },
    } as any
}

describe("telegramSenderBinding", () => {
    let saved: {
        forkConfig: ForkConfigByName
        lastBlockNumber: number
        genesisIdentities: Set<string>
    }
    let pool: ReturnType<typeof spyOn>

    beforeEach(() => {
        saved = {
            forkConfig: getSharedState.forkConfig,
            lastBlockNumber: getSharedState.lastBlockNumber,
            genesisIdentities: getSharedState.genesisIdentities,
        }
        getSharedState.forkConfig = cloneDefaultForkConfig()
        getSharedState.genesisIdentities = new Set([BOT])
        // Apply re-checks a link: the verdict must not depend on this node's
        // worker pool, so a pool that cannot verify changes nothing.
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

    it("ships dormant and is scheduled at 0 by the mainnet genesis template", () => {
        expect(DEFAULT_FORK_CONFIG.telegramSenderBinding.activationHeight).toBeNull()
        expect(
            (template.forks as Record<string, { activationHeight: unknown }>)
                .telegramSenderBinding.activationHeight,
        ).toBe(0)
    })

    it("refuses an attestation issued to another account once active", async () => {
        loadForkConfigFromGenesis({ forks: { telegramSenderBinding: { activationHeight: 10 } } })
        getSharedState.lastBlockNumber = 10
        const r = await verifyWeb2Proof(claim(other), OWNER)
        expect(r.success).toBe(false)
        expect(r.message).toContain("not issued to the sender")
    })

    it("accepts the sender's own attestation once active, in any key spelling", async () => {
        loadForkConfigFromGenesis({ forks: { telegramSenderBinding: { activationHeight: 0 } } })
        getSharedState.lastBlockNumber = 5
        expect((await verifyWeb2Proof(claim(owner), OWNER)).success).toBe(true)
        expect((await verifyWeb2Proof(claim(owner, OWNER.slice(2).toUpperCase()), OWNER)).success).toBe(true)
    })

    it("keeps the old rule below the fork height", async () => {
        loadForkConfigFromGenesis({ forks: { telegramSenderBinding: { activationHeight: 10 } } })
        getSharedState.lastBlockNumber = 9
        expect((await verifyWeb2Proof(claim(other), OWNER)).success).toBe(true)
    })

    it("refuses a bad user or bot signature, pool or no pool", async () => {
        loadForkConfigFromGenesis({ forks: { telegramSenderBinding: { activationHeight: 0 } } })
        getSharedState.lastBlockNumber = 5
        const badUser = claim(owner)
        badUser.proof.payload.signature = other.sign("demos-telegram-challenge")
        badUser.proof.signature.data = bot.sign(JSON.stringify(badUser.proof.payload))
        const r1 = await verifyWeb2Proof(badUser, OWNER)
        expect(r1.success).toBe(false)
        expect(r1.message).toContain("User challenge signature")
        const badBot = claim(owner)
        badBot.proof.signature.data = other.sign(JSON.stringify(badBot.proof.payload))
        const r2 = await verifyWeb2Proof(badBot, OWNER)
        expect(r2.success).toBe(false)
        expect(r2.message).toContain("Bot signature")
    })

    it("refuses a link from a bot outside the genesis set before verifying any signature", async () => {
        loadForkConfigFromGenesis({ forks: { telegramSenderBinding: { activationHeight: 0 } } })
        getSharedState.lastBlockNumber = 5
        getSharedState.genesisIdentities = new Set()
        // Both signatures are junk: the verdict names the bot, so neither
        // signature was verified first
        const junk = claim(owner)
        junk.proof.payload.signature = "ab".repeat(64)
        junk.proof.signature.data = "cd".repeat(64)
        const r = await verifyWeb2Proof(junk, OWNER)
        expect(r.success).toBe(false)
        expect(r.message).toContain("Unauthorized bot")
    })
})
