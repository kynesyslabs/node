import { expect, it } from "bun:test"
import type { LogCategory } from "./CategorizedLogger"
import { TUIManager } from "./TUIManager"

const manager = TUIManager.getInstance()

it("strips console tags and preserves untagged and multiline messages", () => {
    const cases: Array<[string, LogCategory, string]> = [
        ["[Peer]  connected", "PEER", "connected"],
        ["[missing]  connected", "CORE", "connected"],
        ["plain message", "CORE", "plain message"],
        ["[PEER] \nconnected", "PEER", "connected"],
        ["[PEER] connected\nagain", "CORE", "[PEER] connected\nagain"],
        ["[PEER]", "PEER", ""],
    ]
    for (const [message, category, cleanMessage] of cases) {
        expect(manager["extractCategoryFromMessage"](message)).toEqual({
            category,
            cleanMessage,
        })
    }
})

it("parses long console whitespace before a multiline body within 500 ms", () => {
    const message = "[console] " + " ".repeat(65536) + "x\ny"
    const start = performance.now()
    const result = manager["extractCategoryFromMessage"](message)
    expect(performance.now() - start).toBeLessThan(500)
    expect(result).toEqual({ category: "CORE", cleanMessage: message })
})
