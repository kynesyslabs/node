import type { RPCResponse } from "@kynesyslabs/demosdk/types"
import { READ_PAGE_MAX_BYTES } from "src/utilities/constants"
import { blockReadBudget, BlockReadBudget } from "../blockchain/blockReadBudget"
import { BUSY, pageReads } from "./routines/nodecalls/inFlightCap"

export function runBlockRead(key: string, read: () => Promise<RPCResponse>) {
    return pageReads.run(key, async () => {
        const budget = new BlockReadBudget()
        try {
            const reply = await blockReadBudget.run(budget, read)
            if (budget.refused) return { ...BUSY }
            if (
                (reply.result !== 200 || budget.needsReplyCheck(reply.response)) &&
                Buffer.byteLength(JSON.stringify(reply)) > READ_PAGE_MAX_BYTES
            ) {
                return { ...BUSY }
            }
            return reply
        } catch (error) {
            if (budget.refused) return { ...BUSY }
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
