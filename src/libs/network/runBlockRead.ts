import type { RPCResponse } from "@kynesyslabs/demosdk/types"
import { PUBLIC_READ_PAGE_MAX_BYTES, READ_PAGE_MAX_BYTES } from "src/utilities/constants"
import { blockReadBudget, BlockReadBudget } from "../blockchain/blockReadBudget"
import { BUSY, pageReads } from "./routines/nodecalls/inFlightCap"

// A caller that is not a validator, this node or a whitelisted key gets at
// most the public reply size, as paged reads do. A block over it is refused
// as too large rather than busy, so a client fetches its transactions by
// hash instead of retrying.
const TOO_LARGE: RPCResponse = {
    result: 413,
    response: {
        error: "reply too large",
        message: "The block's reply exceeds the public read size; fetch its transactions by hash",
    },
    extra: { reason: "reply too large" },
    require_reply: false,
}

function blockReadLimit(key: string): number {
    return key.startsWith("trusted:") || key === "mcp" ? READ_PAGE_MAX_BYTES : PUBLIC_READ_PAGE_MAX_BYTES
}

export function runBlockRead(key: string, read: () => Promise<RPCResponse>) {
    return pageReads.run(key, async () => {
        const budget = new BlockReadBudget(blockReadLimit(key))
        const refusal = () => budget.limit < READ_PAGE_MAX_BYTES ? { ...TOO_LARGE } : { ...BUSY }
        try {
            const reply = await blockReadBudget.run(budget, read)
            if (budget.refused) return refusal()
            if (
                (reply.result !== 200 || budget.needsReplyCheck(reply.response)) &&
                Buffer.byteLength(JSON.stringify(reply)) > budget.limit
            ) {
                return refusal()
            }
            return reply
        } catch (error) {
            if (budget.refused) return refusal()
            throw error
        }
    })
}

export function readBlockValue(key: string, read: () => Promise<any>) {
    return runBlockRead(key, async () => ({
        result: 200,
        response: await read(),
        extra: null,
        require_reply: false,
    }))
}
