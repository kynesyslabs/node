import { expect, test, spyOn } from "bun:test"
import Chain from "../../blockchain/chain"
import * as db from "../../blockchain/chainDb"
import {
    TRANSACTION_STATUS, READ_PAGE_MAX_BYTES, BLOCK_MAX_CONTENT_BYTES, PUBLIC_READ_PAGE_MAX_BYTES,
} from "src/utilities/constants"
import { getSharedState } from "src/utilities/sharedState"
import { txMap } from "../../consensus/v2/PoRBFT"
import { readBlockValue } from "../runBlockRead"
import { blockHandlers } from "./blockHandlers"
import { callerKey, pageReads } from "../routines/nodecalls/inFlightCap"
import { askTxsForBlock } from "../../blockchain/routines/Sync"
import { RateLimiter } from "../middleware/rateLimiter"

// No validator set to load here: every caller is an outsider to the caps.
spyOn(RateLimiter.prototype, "refreshValidatorKeys").mockResolvedValue(undefined)

const ok = { result: 200, response: null, extra: null, require_reply: false }
const call = (name: string, data: any = {}) =>
    blockHandlers[name](data, { ...ok }, "abc", "localhost")
const busy = {
    result: 503, response: { error: "busy", retryAfterSeconds: 1 },
    extra: { reason: "busy" }, require_reply: false,
}
// An outsider's block read over its byte limit: final, not busy.
const tooLarge = {
    result: 413,
    response: {
        error: "reply too large",
        message: "The block's reply exceeds the public read size; fetch its transactions by hash",
    },
    extra: { reason: "reply too large" }, require_reply: false,
}

test("a full page queue refuses block reads but leaves identity and finality available", async () => {
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const pending = Array.from({ length: 10 }, () =>
        pageReads.run(callerKey("", "localhost"), async () => {
            await gate
            return ok
        }),
    )
    const genesis = {
        number: 0,
        hash: "genesis",
        content: { extra: { genesisData: {} } },
    }
    const originalHash = getSharedState.genesisBlockHash
    const genesisRead = spyOn(Chain, "getGenesisBlock").mockResolvedValue(genesis as any)
    const headRead = spyOn(Chain, "getLastBlock").mockResolvedValue(genesis as any)
    try {
        getSharedState.genesisBlockHash = genesis.hash
        for (const name of [
            "getBlockTransactions", "getBlockByHash", "getBlockByNumber",
            "getBlockHeaderByNumber", "getBlockHeaderByHash", "getLastBlock",
            "getPreviousHashFromBlockNumber", "getPreviousHashFromBlockHash",
        ]) expect(await call(name)).toEqual(busy)

        const hash = await call("getGenesisDataHash")
        expect(hash.result).toBe(200)
        expect(hash.response).toBeString()
        expect(await call("getChainIdentity")).toMatchObject({
            result: 200,
            response: { genesisHash: genesis.hash, genesisDataHash: hash.response },
        })
        expect(await call("getFinalizedHead")).toMatchObject({
            result: 200,
            response: { number: 0, hash: genesis.hash },
        })
    } finally {
        getSharedState.genesisBlockHash = originalHash
        genesisRead.mockRestore()
        headRead.mockRestore()
        release()
        await Promise.all(pending)
    }
})

const block = { hash: "b", number: 1, content: { ordered_transactions: ["t"] } }
const data = { blockHash: "b", blockNumber: "1" }
let blockBytes = 100
let txBytes: unknown = 100
let loads = 0
const row = { hash: "t", signature: "{}", content: "{}" }
let rows = [row]
function repo(isBlock: boolean) {
    const query = {
        where: () => query, limit: () => query, clone: () => query,
        select: () => query, addSelect: () => query, orderBy: () => query,
        getRawOne: async () => ({ bytes: isBlock ? blockBytes : txBytes, id: 1 }),
        getOne: async () => block,
        getMany: async () => { loads++; return rows },
    }
    const repository = {
        createQueryBuilder: () => query,
        findOneBy: async () => block,
        find: query.getMany,
        manager: { transaction: async (_level: string, run: Function) =>
            run({ getRepository: () => repository }) },
    }
    return repository as any
}
spyOn(db, "getBlocksRepo").mockReturnValue(repo(true))
spyOn(db, "getTransactionsRepo").mockReturnValue(repo(false))

test("only complete transaction sets within the stored byte limit are loaded", async () => {
    for (txBytes of [READ_PAGE_MAX_BYTES + 1, null, "invalid", -1]) {
        expect(await call("getBlockTransactions", data)).toEqual(tooLarge)
    }
    expect(loads).toBe(0)
})

test("block lookups enforce stored bytes before returning a row", async () => {
    blockBytes = READ_PAGE_MAX_BYTES + 1
    try {
        expect(await call("getBlockByNumber", data)).toEqual(tooLarge)
        expect(await call("getBlockByHash", data)).toEqual(tooLarge)
    } finally {
        blockBytes = 100
    }
})

const asValidator = (name: string, data: any = {}) =>
    blockHandlers[name](data, { ...ok }, "validator", "localhost")

test("sync reads a complete block through the number and transaction handlers", async () => {
    const trusted = spyOn(RateLimiter.prototype, "isTrustedPeerKey")
        .mockImplementation((key: string) => key === "validator")
    const content = JSON.stringify({ payload: "x".repeat(BLOCK_MAX_CONTENT_BYTES / 16 - 14) })
    rows = Array.from({ length: 16 }, (_, i) => ({ ...row, hash: String(i), content }))
    block.content.ordered_transactions = rows.map(tx => tx.hash)
    txBytes = String(BLOCK_MAX_CONTENT_BYTES + 16 * 4096)
    try {
        const head = await call("getBlockByNumber", data)
        expect(head.result).toBe(200)
        const txs = await askTxsForBlock(head.response, {
            longCall: async ({ params: [request] }: any) => asValidator(request.message, request.data),
        } as any)
        expect(txs.map(tx => tx.hash)).toEqual(block.content.ordered_transactions)
        expect(txs.reduce((sum, tx) => sum + JSON.stringify(tx.content).length, 0))
            .toBe(BLOCK_MAX_CONTENT_BYTES)
    } finally {
        rows = [row]
        block.content.ordered_transactions = ["t"]
        txBytes = 100
        trusted.mockRestore()
    }
})

test("an outsider's single-block read stops at the public reply size; a validator's does not", async () => {
    const trusted = spyOn(RateLimiter.prototype, "isTrustedPeerKey")
        .mockImplementation((key: string) => key === "validator")
    txBytes = PUBLIC_READ_PAGE_MAX_BYTES + 1
    try {
        const before = loads
        expect(await call("getBlockTransactions", data)).toEqual(tooLarge)
        expect(loads).toBe(before)
        const reply = await asValidator("getBlockTransactions", data)
        expect(reply.result).toBe(200)
        expect(reply.response.map((tx: any) => tx.hash)).toEqual(["t"])
        blockBytes = PUBLIC_READ_PAGE_MAX_BYTES + 1
        expect(await call("getBlockByNumber", data)).toEqual(tooLarge)
        expect((await asValidator("getBlockByNumber", data)).result).toBe(200)
    } finally {
        txBytes = 100
        blockBytes = 100
        trusted.mockRestore()
    }
})

test("candidate and stored transactions share the same byte limit", async () => {
    const original = getSharedState.candidateBlock
    const previous = txMap.get("candidate")
    getSharedState.candidateBlock = {
        hash: "b", content: { ordered_transactions: ["candidate", "t"] },
    } as any
    txMap.set("candidate", { hash: "candidate", status: TRANSACTION_STATUS.CONFIRMED } as any)
    try {
        txBytes = READ_PAGE_MAX_BYTES
        const before = loads
        expect(await call("getBlockTransactions", data)).toEqual(tooLarge)
        expect(loads).toBe(before)
        txBytes = 100
        const reply = await call("getBlockTransactions", data)
        expect(reply.response.map((tx: any) => tx.hash)).toEqual(["candidate", "t"])
    } finally {
        getSharedState.candidateBlock = original
        if (previous) txMap.set("candidate", previous)
        else txMap.delete("candidate")
    }
})

test("block values fit the UTF-8 reply limit", async () => {
    expect(await readBlockValue("mcp", async () => "é".repeat(READ_PAGE_MAX_BYTES / 2)))
        .toEqual(busy)
    expect((await readBlockValue("mcp", async () => block)).response).toEqual(block)
})

test("a small stored block needs no reply stringify", async () => {
    const stringify = spyOn(JSON, "stringify")
    try {
        const reply = await readBlockValue("mcp", () => Chain.getBlockByNumber(1))
        const calls = stringify.mock.calls.length
        expect(reply.response).toEqual(block)
        expect(calls).toBe(0)
    } finally {
        stringify.mockRestore()
    }
})

test("a near-limit stored block still has to fit with its reply envelope", async () => {
    const original = block.content.ordered_transactions
    try {
        blockBytes = READ_PAGE_MAX_BYTES - 1
        block.content.ordered_transactions = ["é".repeat((READ_PAGE_MAX_BYTES - 100) / 2)]
        expect(await call("getBlockByNumber", data)).toEqual(tooLarge)
    } finally {
        block.content.ordered_transactions = original
        blockBytes = 100
    }
})

test("MCP block tools reject a refused read", async () => {
    const { createDemosNetworkTools } = await import("@/features/mcp/tools/demosTools")
    const tools = createDemosNetworkTools()
    try {
        blockBytes = READ_PAGE_MAX_BYTES + 1
        for (const name of ["get_last_block", "get_block_by_number"]) {
            const tool = tools.find(tool => tool.name === name)!
            await expect(tool.handler({ blockNumber: 1 })).rejects.toThrow("busy")
        }
    } finally {
        blockBytes = 100
    }
})
