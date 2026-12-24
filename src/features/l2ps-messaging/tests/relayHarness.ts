/**
 * The real messaging server and service with the database and the L2PS
 * pipeline faked, shared by the relay tests.
 *
 * Importing this module registers the module mocks, so it has to be imported
 * before anything that loads the service.
 */
import { jest, mock } from "bun:test"
import { generateKeyPairSync, sign, type KeyObject } from "node:crypto"

// ─── In-memory l2ps_messages ─────────────────────────────────────

export type Row = Record<string, any>
export const rows = new Map<string, Row>()
export const faults: {
    save: Error | null
    update: ((patch: Row) => Error | null) | null
    /** The write commits and the error still reaches the caller, as when the connection drops before the reply. */
    lostReply: boolean
} = { save: null, update: null, lostReply: false }
const tupleOf = (r: Row) => JSON.stringify([r.l2psUid, r.fromKey, r.toKey, r.messageHash])

const repo = {
    findOneBy: async (where: Row) =>
        [...rows.values()].find(r => Object.entries(where).every(([k, v]) => r[k] === v)) ?? null,
    save: async (row: Row) => {
        if (faults.save && !faults.lostReply) throw faults.save
        for (const r of rows.values()) {
            if (r.id !== row.id && tupleOf(r) === tupleOf(row)) {
                throw Object.assign(new Error("duplicate key"), { code: "23505" })
            }
        }
        rows.set(row.id, { ...row })
        if (faults.save) throw faults.save
        return row
    },
    update: async (criteria: string | string[] | Row, patch: Row) => {
        const fault = faults.update?.(patch)
        if (fault && !faults.lostReply) throw fault
        const matches = typeof criteria === "string" || Array.isArray(criteria)
            ? [criteria].flat().map(id => rows.get(id)).filter(Boolean) as Row[]
            : [...rows.values()].filter(r => Object.entries(criteria).every(([k, v]) => r[k] === v))
        for (const r of matches) Object.assign(r, patch)
        if (fault) throw fault
        return { affected: matches.length }
    },
    delete: async (id: string) => {
        rows.delete(id)
    },
    find: async (query?: { where?: unknown; take?: number }) => {
        if (Array.isArray(query?.where)) {
            return (query.where as Row[]).map(w => rows.get(w.id)).filter(Boolean).map(r => ({ ...r }))
        }
        if (query?.where && typeof query.where === "object") {
            const where = query.where as Row
            return [...rows.values()]
                .filter(r => Object.entries(where).every(([k, v]) => r[k] === v))
                .sort((a, b) => Number(a.timestamp) - Number(b.timestamp))
                .slice(0, typeof query?.take === "number" ? query.take : undefined)
                .map(r => ({ ...r }))
        }
        return []
    },
    count: async (query?: { where?: Row }) =>
        [...rows.values()].filter(r => Object.entries(query?.where ?? {}).every(([k, v]) => r[k] === v)).length,
}

function pageQuery() {
    let ids: string[] | undefined
    let sizing = false
    let source = historyRows
    let history = true
    let take = 0
    const qb = {
        where: (_sql: string, params: Row) => {
            if (_sql === "m.id = ANY(:ids)") {
                ids = params.ids
                sizeQueries.push(params.ids)
            }
            if (params.toKey) {
                history = false
                source = [...rows.values()].filter(r => r.toKey === params.toKey &&
                    r.l2psUid === params.l2psUid && r.status === "queued")
                    .sort((a, b) => Number(a.timestamp) - Number(b.timestamp))
            }
            return qb
        },
        andWhere: (_sql: string, params: Row) => {
            conditions.push(params)
            if (params.cursorTime) source = source.filter(r => {
                const order = Number(r.timestamp) - Number(params.cursorTime) || r.id.localeCompare(params.cursorId)
                return history ? order < 0 : order > 0
            })
            if (params.before) source = source.filter(r => Number(r.timestamp) < Number(params.before) ||
                (r.timestamp === params.before && params.beforeId && r.id < params.beforeId))
            return qb
        },
        orderBy: (column: string, dir: string) => {
            if (history) orderings.push(`${column} ${dir}`)
            return qb
        },
        addOrderBy: (column: string, dir: string) => qb.orderBy(column, dir),
        select: () => qb,
        addSelect: (sql: string) => {
            if (sql.includes("row_to_json")) sizing = true
            return qb
        },
        take: (n: number) => {
            take = n
            if (history) queryTake.push(n)
            return qb
        },
        getRawMany: async () => {
            if (sizing && ids) {
                return allRows().filter(row => ids!.includes(row.id)).reverse().map(row => ({
                    id: row.id, bytes: Buffer.byteLength(JSON.stringify(row)),
                }))
            }
            return source.slice(0, take).map(row => ({
                id: row.id, timestamp: row.timestamp,
                bytes: sizing ? Buffer.byteLength(JSON.stringify(row)) : undefined,
            }))
        },
    }
    return qb
}

const allRows = () => [...historyRows, ...rows.values()]
function pageRepository() {
    return {
        createQueryBuilder: pageQuery,
        update: repo.update,
        find: async ({ where }: { where: Row[] }) => {
            pageLoads.push(where.length)
            return allRows().filter(row => where.some(w => w.id === row.id)).reverse()
        },
    }
}
export const sizeQueries: string[][] = []
export const pageLoads: number[] = []
/** What the history query builder answers with; tests fill it. */
export const historyRows: Row[] = []
export const orderings: string[] = []
export const queryTake: unknown[] = []
export const conditions: unknown[] = []

const SUBNETS = new Set(["subnet_a", "subnet_b"])

jest.mock("@/model/datasource", () => ({
    __esModule: true,
    dataSource: {
        getRepository: () => repo,
        transaction: async (_level: string, run: (manager: unknown) => Promise<unknown>) =>
            run({ getRepository: pageRepository }),
    },
    default: { getInstance: async () => ({ getDataSource: () => ({ getRepository: () => repo }) }) },
}))
jest.mock("@/libs/l2ps/parallelNetworks", () => ({
    __esModule: true,
    default: { getInstance: () => ({ getL2PS: async (uid: string) => (SUBNETS.has(uid) ? {} : null) }) },
}))
jest.mock("@/libs/blockchain/transaction", () => ({ __esModule: true, default: class {} }))
jest.mock("@/libs/blockchain/l2ps_mempool", () => ({ __esModule: true, default: {} }))
jest.mock("@/libs/l2ps/L2PSTransactionExecutor", () => ({ __esModule: true, default: {} }))
/** The node's identity key; it signs the relay's `hello`. */
export const nodeIdentity = (() => {
    const { publicKey, privateKey } = generateKeyPairSync("ed25519")
    const raw = Buffer.from(publicKey.export({ format: "jwk" }).x as string, "base64url")
    return { publicKey: raw.toString("hex"), privateKey }
})()
mock.module("@/libs/blockchain/validation/txValidatorPool", () => ({
    __esModule: true,
    default: {
        getInstance: () => ({
            sign: async (_algorithm: string, message: Uint8Array) => ({
                signature: new Uint8Array(sign(null, Buffer.from(message), nodeIdentity.privateKey)),
            }),
        }),
    },
}))
/** The node's shared state; a test sets `forkConfig` and `lastBlockNumber` to put the relay under a fork. */
export const sharedState: Record<string, any> = { signingAlgorithm: "ed25519", publicKeyHex: nodeIdentity.publicKey }
jest.mock("@/utilities/sharedState", () => ({ getSharedState: sharedState }))

const { L2PSMessagingService } = await import("../L2PSMessagingService")
const { L2PSMessagingServer } = await import("../L2PSMessagingServer")
const { historyProofMessage, registerProofMessage } = await import("../proofs")

export const service = L2PSMessagingService.getInstance() as any
const OK = { success: true, txHash: "0xtx" }
/** What the stubbed L2PS submission answers; tests set `relay.submitResult` to steer it. */
export const relay: { submitResult: { success: boolean; txHash?: string; error?: string }; port: number; server: any } = {
    submitResult: OK,
    port: 0,
    server: null,
}
// The service is a process-wide singleton shared with other test files.
const spyOnSubmit = () => jest.spyOn(service, "submitToL2PS").mockImplementation(async () => relay.submitResult)
export let submitToL2PS: ReturnType<typeof spyOnSubmit>

// ─── Keys and sockets ────────────────────────────────────────────

export interface Identity {
    publicKey: string
    privateKey: KeyObject
}

export function identity(): Identity {
    const { publicKey, privateKey } = generateKeyPairSync("ed25519")
    const raw = Buffer.from(publicKey.export({ format: "jwk" }).x as string, "base64url")
    return { publicKey: raw.toString("hex"), privateKey }
}

/** A register proof for this relay: its node key and session, `l2psUid`, the key and `timestamp`. */
export function proofFor(id: Identity, timestamp: number, l2psUid = "subnet_a", session = relay.server.session): string {
    const message = registerProofMessage(sharedState.publicKeyHex, session, l2psUid, id.publicKey, timestamp)
    return sign(null, Buffer.from(message), id.privateKey).toString("hex")
}

/** A history proof for this relay, read on `l2psUid` with `peerKey`. */
export function historyProofFor(id: Identity, peerKey: string, timestamp: number, l2psUid = "subnet_a"): string {
    const message = historyProofMessage(sharedState.publicKeyHex, relay.server.session, l2psUid, peerKey, timestamp)
    return sign(null, Buffer.from(message), id.privateKey).toString("hex")
}

/** Port 0 lets the system pick a free one, so a busy port cannot fail the run. */
export function startRelayServer(): void {
    submitToL2PS = spyOnSubmit()
    const server = new L2PSMessagingServer(0)
    relay.server = server
    relay.port = (server as unknown as { server: { port: number } }).server.port
}

export function stopRelayServer(): void {
    relay.server.stop()
    submitToL2PS.mockRestore()
}

/** Back to an empty store, no injected faults and a submission that succeeds. */
export function resetRelay(): void {
    // Every test registers from the same loopback address.
    relay.server?.registerByAddress.clear()
    relay.server?.helloByAddress.clear()
    relay.server?.historyByKey.clear()
    relay.server?.historyByAddress.clear()
    relay.server?.historyVerifications.clear()
    relay.server?.registerVerifications.clear()
    relay.server?.proofSources.clear()
    relay.server?.rejectedHistoryProofs.clear()
    rows.clear()
    queryTake.length = 0
    pageLoads.length = 0
    sizeQueries.length = 0
    historyRows.length = 0
    orderings.length = 0
    conditions.length = 0
    faults.save = null
    faults.update = null
    faults.lostReply = false
    relay.submitResult = OK
    submitToL2PS.mockReset()
    submitToL2PS.mockImplementation(async () => relay.submitResult)
}

export class Client {
    private inbox: any[] = []
    private waiters: Array<() => void> = []
    constructor(readonly ws: WebSocket) {
        ws.addEventListener("message", e => {
            this.inbox.push(JSON.parse(e.data as string))
            this.waiters.splice(0).forEach(w => w())
        })
    }

    /** A socket to the relay; `query` is appended to its URL, e.g. `?hello=<nonce>`. */
    static async open(query = "", forwardedFor?: string): Promise<Client> {
        const ws = new WebSocket(`ws://localhost:${relay.port}/${query}`, {
            headers: forwardedFor ? { "x-forwarded-for": forwardedFor } : {},
        } as any)
        await new Promise((resolve, reject) => {
            ws.addEventListener("open", resolve)
            ws.addEventListener("error", reject)
        })
        return new Client(ws)
    }

    frame(type: string, payload: Record<string, unknown>, timestamp = Date.now(), requestId?: string): void {
        this.ws.send(JSON.stringify({ type, payload, timestamp, requestId }))
    }

    async next(type: string | string[], timeout = 2000): Promise<any> {
        const types = Array.isArray(type) ? type : [type]
        const deadline = Date.now() + timeout
        for (;;) {
            const i = this.inbox.findIndex(f => types.includes(f.type) || f.type === "error")
            if (i >= 0) return this.inbox.splice(i, 1)[0]
            if (Date.now() > deadline) throw new Error(`timeout waiting for ${type}`)
            await new Promise<void>(r => {
                this.waiters.push(r)
                setTimeout(r, 50)
            })
        }
    }

    has(type: string): boolean {
        return this.inbox.some(f => f.type === type)
    }

    close(): void {
        this.ws.close()
    }
}

export async function register(id: Identity, l2psUid = "subnet_a", timestamp = Date.now(), proof?: string) {
    const client = await Client.open()
    client.frame("register", { publicKey: id.publicKey, l2psUid, proof: proof ?? proofFor(id, timestamp, l2psUid) }, timestamp)
    return { client, reply: await client.next("registered") }
}

export const encrypted = { ciphertext: Buffer.from("quote").toString("base64"), nonce: Buffer.from("n").toString("base64") }

export async function sendAndWait(from: Client, to: Identity, messageHash: string) {
    from.frame("send", { to: to.publicKey, encrypted, messageHash })
    return from.next(["message_sent", "message_queued"])
}
