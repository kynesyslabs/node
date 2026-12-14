/**
 * Storage Program reads run at most a few at a time across all callers, so
 * reads that match many ACLs cannot hold the database pool block apply
 * shares; past a short queue the caller is told the node is busy.
 */
import { beforeEach, describe, expect, it, mock } from "bun:test"

let open: () => void = () => {}
let gate = Promise.resolve()
let running = 0
let most = 0
const reply = { result: 200, response: "ok", require_reply: false, extra: null }
const read = mock(async () => {
    most = Math.max(most, ++running)
    await gate
    running--
    return reply
})
for (const name of [
    "getStorageProgram", "getStorageProgramAll", "getStorageProgramFieldType", "getStorageProgramFields",
    "getStorageProgramItem", "getStorageProgramValue", "getStorageProof", "getStorageProgramsByOwner",
    "hasStorageProgramField", "searchStoragePrograms",
]) {
    mock.module(`../routines/nodecalls/${name}`, () => ({ __esModule: true, default: read }))
}
mock.module("../routines/nodecalls/getStorageProgramLimits", () => ({ __esModule: true, default: async () => reply }))

const { storageProgramHandlers, resetStorageReadGate, STORAGE_READS_BUSY } = await import("./storageProgramHandlers")
const { STORAGE_READS_MAX_CONCURRENT, STORAGE_READS_MAX_QUEUE } = await import("src/utilities/constants")

beforeEach(() => {
    resetStorageReadGate()
    running = 0
    most = 0
    read.mockClear()
    gate = new Promise<void>(resolve => (open = resolve))
})

describe("storage read gate", () => {
    it("runs a few reads at once across every storage read, queues some and turns the rest away", async () => {
        const names = ["getStorageProgram", "searchStoragePrograms", "getStorageProof", "getStorageProgramsByOwner"]
        const total = STORAGE_READS_MAX_CONCURRENT + STORAGE_READS_MAX_QUEUE + 3
        const calls = Array.from({ length: total }, (_, i) =>
            storageProgramHandlers[names[i % names.length]]({ storageAddress: "stor-x" }, {} as never, ""),
        )
        await new Promise(resolve => setTimeout(resolve, 20))
        expect(running).toBe(STORAGE_READS_MAX_CONCURRENT)
        // The limits call reads no database and is never gated
        expect(await storageProgramHandlers.getStorageProgramLimits({}, {} as never, "")).toEqual(reply)
        open()
        const results = await Promise.all(calls)
        const busy = results.filter(r => r.result === 503)
        expect(busy).toHaveLength(3)
        expect(busy[0].response).toBe(STORAGE_READS_BUSY)
        expect(results.filter(r => r.result === 200)).toHaveLength(total - 3)
        expect(most).toBe(STORAGE_READS_MAX_CONCURRENT)
    })
})
