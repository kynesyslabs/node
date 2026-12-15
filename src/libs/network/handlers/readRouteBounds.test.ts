/**
 * Read routes refuse parameters that would make them read without a bound,
 * before any database work.
 */
import { describe, expect, it, spyOn } from "bun:test"
import { mainnetForks, restoreForkConfigAfterEach } from "@/libs/blockchain/testSupport/forkGates"
import Chain from "src/libs/blockchain/chain"
import getBlocks from "../routines/nodecalls/getBlocks"
import { atomicWorkHandlers } from "./atomicWorkHandlers"

const ok = () => ({ result: 200, response: null, require_reply: false, extra: null }) as any

describe("read route bounds", () => {
    restoreForkConfigAfterEach()

    it("getBlocks takes a positive whole limit and a whole start only", async () => {
        const read = spyOn(Chain, "getBlocks").mockResolvedValue([] as any)
        try {
            for (const [start, limit] of [[1, -5], [1, 0], [1, 1.5], [-1, 5], [1, Number.NaN], [1, "5"]] as any[]) {
                expect((await getBlocks({ start, limit })).result).toBe(400)
            }
            expect(read).not.toHaveBeenCalled()
            await getBlocks({ start: "latest", limit: 5 })
            await getBlocks({ start: 0, limit: 5 })
            expect(read).toHaveBeenCalledTimes(2)
        } finally {
            read.mockRestore()
        }
    })

    it("getAtomicWorkStatus refuses a malformed hash or an oversized workId unread", async () => {
        // While the fork is dormant the route answers before reading its input
        mainnetForks({ atomicWork: 0 })
        for (const data of [{ txHash: "%" }, { txHash: "0x" + "1".repeat(63) + "%" }, { workId: "w".repeat(131) }]) {
            const reply = await atomicWorkHandlers.getAtomicWorkStatus(data, ok(), "", "203.0.113.1")
            expect(reply.result).toBe(400)
        }
    })
})
