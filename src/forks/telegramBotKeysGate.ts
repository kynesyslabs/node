import { isForkActive } from "./forkGates"
import { getSharedState } from "@/utilities/sharedState"
import { telegramBotKeyOf } from "./telegramBotKeysPayload"

/** Judged at the tip, like telegramSenderBinding: admission and apply alike. */
export function telegramBotKeysActive(): boolean {
    return isForkActive("telegramBotKeys", getSharedState.lastBlockNumber ?? 0)
}

/** Whether `key` is one of the Telegram bot keys the genesis lists. */
export function isTelegramBotKey(key: unknown): boolean {
    if (typeof key !== "string") return false
    const bots = getSharedState.forkConfig.telegramBotKeys?.bots ?? []
    return bots.includes(telegramBotKeyOf(key))
}
