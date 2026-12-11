/**
 * The `telegramBotKeys` payload: `bots`, the ed25519 public keys of the
 * Telegram bots whose attestations link a Telegram account. Each is 32
 * bytes of hex, with or without 0x; the loader keeps them lowercase without
 * the prefix. Absent or empty, no Telegram attestation is accepted once the
 * fork applies.
 */

const BOT_KEY = /^(0x)?[0-9a-fA-F]{64}$/

/** A key in one spelling: lowercase hex without 0x. */
export function telegramBotKeyOf(key: string): string {
    return key.trim().replace(/^0x/i, "").toLowerCase()
}

export function telegramBotKeysProblems(entry: Record<string, unknown>): string[] {
    if (!Object.hasOwn(entry, "bots")) return []
    const bots = entry.bots
    if (!Array.isArray(bots)) return ["bots must be a list of ed25519 public keys"]
    const problems: string[] = []
    const seen = new Set<string>()
    bots.forEach((key, i) => {
        if (typeof key !== "string" || !BOT_KEY.test(key)) {
            problems.push(`bots[${i}] is not a 32-byte hex ed25519 public key`)
            return
        }
        const normal = telegramBotKeyOf(key)
        if (seen.has(normal)) problems.push(`bots[${i}] repeats ${normal}`)
        seen.add(normal)
    })
    return problems
}

export function telegramBotKeysParamsOf(entry: Record<string, unknown>): { bots: string[] } {
    return { bots: (entry.bots as string[]).map(telegramBotKeyOf) }
}
