/**
 * A Telegram attestation larger than a real one is refused before any
 * signature is verified, and one whose signature failed is not verified
 * again when it is replayed.
 */

import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test"
import { generateKeyPairSync, sign } from "node:crypto"
import { verifyWeb2Proof } from "@/libs/abstraction"
import TxValidatorPool from "@/libs/blockchain/validation/txValidatorPool"
import { cloneDefaultForkConfig, type ForkConfigByName } from "@/forks/forkConfig"
import { loadForkConfigFromGenesis } from "@/forks/loadForkConfig"
import { getSharedState } from "@/utilities/sharedState"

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
const stranger = key()

function claim(by: ReturnType<typeof key>, extra: Record<string, unknown> = {}, challenge = "demos-telegram-challenge") {
    const payload = {
        telegram_user_id: "42",
        username: "alice",
        challenge,
        signature: user.sign(challenge),
        public_key: user.hex,
        timestamp: 1,
        bot_address: bot.hex,
        group_membership: true,
        ...extra,
    }
    return {
        context: "telegram",
        username: "alice",
        userId: "42",
        proof: { payload, signature: { type: "ed25519", data: by.sign(JSON.stringify(payload)) } },
    } as any
}

describe("Telegram attestation bounds", () => {
    let saved: { forkConfig: ForkConfigByName; lastBlockNumber: number }
    let pool: ReturnType<typeof spyOn>

    beforeEach(() => {
        saved = { forkConfig: getSharedState.forkConfig, lastBlockNumber: getSharedState.lastBlockNumber }
        getSharedState.forkConfig = cloneDefaultForkConfig()
        loadForkConfigFromGenesis({
            forks: {
                telegramSenderBinding: { activationHeight: 0 },
                telegramBotKeys: { activationHeight: 0, bots: [bot.hex] },
            },
        })
        getSharedState.lastBlockNumber = 5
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
    })

    it("links a real attestation", async () => {
        const r = await verifyWeb2Proof(claim(bot), user.hex)
        expect(r.success).toBe(true)
    })

    it("refuses a padded attestation before verifying any signature", async () => {
        const padded = claim(bot, { pad: "x".repeat(120 * 1024) })
        const r = await verifyWeb2Proof(padded, user.hex)
        expect(r.success).toBe(false)
        expect(r.message).toContain("bytes, more than")

        const long = await verifyWeb2Proof(claim(bot, {}, "c".repeat(4096)), user.hex)
        expect(long.success).toBe(false)
        expect(long.message).toContain("bytes, more than")
    })

    it("refuses an oversized bot signature before verifying it", async () => {
        const forged = claim(bot)
        forged.proof.signature.data = "ab".repeat(20_000)
        const r = await verifyWeb2Proof(forged, user.hex)
        expect(r.success).toBe(false)
        expect(r.message).toContain("too large")
    })

    it("verifies a forged bot signature once and refuses its replays from memory", async () => {
        const forged = claim(stranger)
        const first = await verifyWeb2Proof(forged, user.hex)
        expect(first.message).toBe("Bot signature verification failed")
        for (let i = 0; i < 4; i++) {
            const r = await verifyWeb2Proof(forged, user.hex)
            expect(r.success).toBe(false)
            expect(r.message).toContain("failed before")
        }
        // The real attestation for the same account is not caught by it
        expect((await verifyWeb2Proof(claim(bot), user.hex)).success).toBe(true)
    })
})
