/**
 * The REST Storage Program routes read the database like the RPC reads do,
 * so they run in the same node-wide read gate: with every slot and queue
 * place taken, by either kind of caller, a REST read gets a 503 to retry.
 */
import { beforeEach, describe, expect, it, jest } from "bun:test"

const logger = {
    __esModule: true,
    default: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), warning: jest.fn(), error: jest.fn(), only: jest.fn(), custom: jest.fn() },
}
jest.mock("src/utilities/logger", () => logger)
jest.mock("@/utilities/logger", () => logger)

const realDatasource = await import("src/model/datasource")
const datasource = {
    ...realDatasource,
    __esModule: true,
    default: { getInstance: async () => ({ getDataSource: () => ({ getRepository: () => ({}) }) }) },
}
jest.mock("src/model/datasource", () => datasource)
jest.mock("@/model/datasource", () => datasource)

let open: () => void = () => {}
let held = Promise.resolve()
let running = 0
const { GCRStorageProgramRoutines } = await import("src/libs/blockchain/gcr/gcr_routines/GCRStorageProgramRoutines")
;(GCRStorageProgramRoutines as any).getStorageProgramsByOwner = async () => {
    running++
    await held
    running--
    return []
}

const { registerStorageProgramRoutes } = await import("./routes")
const { runStorageRead, resetStorageReadGate, STORAGE_READS_BUSY } = await import("src/libs/network/utils/storageReadGate")
const { STORAGE_READS_MAX_CONCURRENT, STORAGE_READS_MAX_QUEUE } = await import("src/utilities/constants")

const routes = new Map<string, (req: Request) => Promise<Response>>()
registerStorageProgramRoutes({
    get(path: string, handler: any) {
        routes.set(path, handler)
        return this
    },
} as any)
const byOwner = () => routes.get("/storage-program/owner/*")!(new Request("http://node/storage-program/owner/0x" + "0a".repeat(32)))

beforeEach(() => {
    resetStorageReadGate()
    running = 0
    held = new Promise<void>(resolve => (open = resolve))
})

describe("REST storage reads", () => {
    it("run a few at once and turn the rest away with a 503", async () => {
        const total = STORAGE_READS_MAX_CONCURRENT + STORAGE_READS_MAX_QUEUE + 2
        const calls = Array.from({ length: total }, byOwner)
        await new Promise(resolve => setTimeout(resolve, 20))
        expect(running).toBe(STORAGE_READS_MAX_CONCURRENT)
        open()
        const statuses = (await Promise.all(calls)).map(r => r.status)
        expect(statuses.filter(s => s === 503)).toHaveLength(2)
        expect(statuses.filter(s => s === 200)).toHaveLength(total - 2)
    })

    it("share the gate with the RPC storage reads", async () => {
        const rpc = Array.from({ length: STORAGE_READS_MAX_CONCURRENT + STORAGE_READS_MAX_QUEUE }, () => runStorageRead(() => held))
        const busy = await byOwner()
        expect(busy.status).toBe(503)
        expect((await busy.json()).error).toBe(STORAGE_READS_BUSY)
        expect(busy.headers.get("Retry-After")).toBeTruthy()
        open()
        await Promise.all(rpc)
        expect((await byOwner()).status).toBe(200)
    })
})
