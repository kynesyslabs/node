import { AsyncLocalStorage } from "node:async_hooks"
import { READ_PAGE_MAX_BYTES, TX_REPLY_ROW_OVERHEAD_BYTES } from "src/utilities/constants"

// RPC block, header, previous-hash and block transaction lookups and the
// get_last_block and get_block_by_number MCP tools enter this scope.
// Nested lookups share a refusal even if a handler translates the exception.
export class BlockReadBudget {
    refused = false
    private remaining: number

    constructor(readonly limit = READ_PAGE_MAX_BYTES) {
        this.remaining = limit
    }

    needsReplyCheck(value: unknown): boolean {
        // Unmetered results have no size estimate. Otherwise reserve room
        // for the envelope and array separators between candidate transactions.
        const separators = Array.isArray(value) ? value.length : 0
        return this.remaining === this.limit ||
            this.remaining <= TX_REPLY_ROW_OVERHEAD_BYTES + separators
    }

    take(bytes: unknown): void {
        const size = typeof bytes === "string" && /^\d+$/.test(bytes)
            ? Number(bytes)
            : bytes
        if (typeof size !== "number" || !Number.isSafeInteger(size) ||
            size < 0 || size > this.remaining) {
            this.refused = true
            throw new Error("Block read exceeds page budget")
        }
        this.remaining -= size
    }
}

export const blockReadBudget = new AsyncLocalStorage<BlockReadBudget>()
