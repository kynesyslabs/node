/**
 * Both doors into the pool judge a transaction's type. Gossip carries only
 * what a client may author, whatever the fork schedule, since node-authored
 * transactions travel through the consensus merge. The merge refuses a type
 * the node does not implement under `txTypeAllowList`, and admits it as
 * before while the fork is dormant. Under `genesisTxBinding` genesis
 * transactions belong to block 0, so none is pooled, and a row a node stored
 * before a later activation height is left out of every round from the first
 * bound block on.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test"

import { installPoolStorageMocks, installPoolValidationMocks } from "./mempool.fixtures"
import { mockLogger } from "./testSupport/mockMempoolDeps"
import { stubValidatorSet } from "./testSupport/forkGates"
import { DemosTransactions } from "@kynesyslabs/demosdk/websdk"
import type { Transaction, ValidityData } from "@kynesyslabs/demosdk/types"
import { PEER, SENDER, chainIs, demos, handMade, onTheWire } from "./validation/editBinding.fixtures"
import { getSharedState } from "@/utilities/sharedState"
import { orderDeterministically } from "../consensus/v2/routines/deterministicOrder"
import { __resetMempoolLimits, __setMempoolLimits } from "./mempoolLimits"
import Mempool from "./mempool"
// An empty pool by usage: merges here are not held to the ceiling
Mempool.getUsage = async () => ({ count: 0, bytes: 0 })

const inserted = installPoolStorageMocks()
mockLogger("src/utilities/logger")
installPoolValidationMocks()

const { default: GCR } = await import("./gcr/gcr")
const { default: secretary } = (await import("../consensus/v2/types/secretaryManager")) as unknown as {
    default: { lastBlockRef: number }
}

const validators = stubValidatorSet(GCR)

const validity = (tx: Transaction): ValidityData =>
    ({ data: { valid: true, transaction: tx, reference_block: 100 } }) as unknown as ValidityData
/** A merged row: the merge reads the reference block from the signed content. */
const row = (tx: Transaction) => {
    ;(tx.content as unknown as { reference_block: number }).reference_block = 100
    return { ...tx, reference_block: 100, blockNumber: 100, status: "pending" } as unknown as Transaction
}

/** A message signed by SENDER as the signalling server builds one: no edits. */
const freeMessage = async (timestamp: number) => {
    const tx = onTheWire(await handMade("instantMessaging", { senderId: "a", targetId: "b", message: "m", timestamp }))
    tx.content.gcr_edits = []
    return tx
}
const escrow = async () => onTheWire(await handMade("escrow", { platform: "github", username: "u", amount: "5", operation: "deposit" }))
const pay = async () => onTheWire(await DemosTransactions.pay(PEER, 3n, demos))
const web2WithBody = async (data: string) => onTheWire(await handMade("web2Request", {
    message: {
        sessionId: "s", payload: "", authorization: "",
        web2Request: {
            raw: { url: "https://example.com/", method: "GET" },
            result: { status: 200, responseHash: "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824", data },
        },
    },
}))
/** The `genesis` transaction the tests judge. */
const genesisTx = async () => {
    const tx = onTheWire(await handMade("genesis", {}))
    tx.content.gcr_edits = []
    return tx
}

/** txTypeAllowList at `height`, instantMessagingBinding at `messageBinding`. */
function allowList(height: number | null, messageBinding: number | null = null) {
    chainIs(true, 0)
    const config = getSharedState.forkConfig as unknown as Record<string, { activationHeight: number | null }>
    config.txTypeAllowList = { activationHeight: height }
    config.instantMessagingBinding = { activationHeight: messageBinding }
}

const pool = Mempool as any
const originalRepo = pool.repo
const originalAdd = pool.addTransactionWithLock

beforeEach(() => {
    inserted.length = 0
    pool.repo = { find: async () => [] }
    pool.addTransactionWithLock = async () => ({ confirmationBlock: 101 })
})

afterEach(() => {
    pool.repo = originalRepo
    pool.addTransactionWithLock = originalAdd
})

describe("Mempool.ingestGossiped", () => {
    it("refuses a web2 result whose body does not match its signed response hash", async () => {
        allowList(0)
        const out = await Mempool.ingestGossiped(validity(await web2WithBody("admin")))
        expect(out.accepted).toBe(false)
        expect(out.reason).toContain("response hash")
    })

    it("admits a web2 result whose body matches its signed response hash", async () => {
        allowList(0)
        expect(await Mempool.ingestGossiped(validity(await web2WithBody("hello")))).toMatchObject({ accepted: true })
    })

    for (const height of [null, 0]) {
        const label = height === null ? "fork dormant" : "fork active"

        it(`refuses a type the node does not implement (${label})`, async () => {
            allowList(height)
            const out = await Mempool.ingestGossiped(validity(await escrow()))
            expect(out.accepted).toBe(false)
            expect(out.reason).toContain("is not accepted")
        })

        it(`refuses a node-only type, which never travels as gossip (${label})`, async () => {
            allowList(height)
            const out = await Mempool.ingestGossiped(validity(await freeMessage(1)))
            expect(out.accepted).toBe(false)
            expect(out.reason).toContain("authored by nodes only")
        })

        it(`admits an implemented type (${label})`, async () => {
            allowList(height)
            expect(await Mempool.ingestGossiped(validity(await pay()))).toMatchObject({ accepted: true })
        })
    }
})

describe("Mempool.receive", () => {
    it("refuses a type the node does not implement once the fork is active", async () => {
        allowList(0)
        const bad = await escrow()
        const good = await pay()
        await Mempool.receive([row(bad), row(good)], false)
        expect(inserted.map(r => r.hash)).toEqual([good.hash])
    })

    it("admits it as before while the fork is dormant", async () => {
        allowList(null)
        const bad = await escrow()
        await Mempool.receive([row(bad)], false)
        expect(inserted.map(r => r.hash)).toEqual([bad.hash])
    })

    it("refuses a merged web2 result whose body does not match its signed response hash", async () => {
        allowList(0)
        const forged = await web2WithBody("admin")
        const honest = await web2WithBody("hello")
        await Mempool.receive([row(forged), row(honest)], false)
        expect(inserted.map(r => r.hash)).toEqual([honest.hash])
    })
})

describe("Mempool.receive under instantMessagingBinding", () => {
    it("reads the validator set once for the whole merge", async () => {
        allowList(0, 0)
        validators.keys = [SENDER]
        const messages = [await freeMessage(1), await freeMessage(2), await freeMessage(3)]
        await Mempool.receive(messages.map(row), false)
        expect(inserted.map(r => r.hash)).toEqual(messages.map(m => m.hash))
        expect(validators.reads).toEqual([100])
    })

    it("fails the merge instead of dropping the messages when the validator set cannot be read", async () => {
        allowList(0, 0)
        validators.keys = [SENDER]
        validators.fails = true
        const messages = [await freeMessage(1), await pay()]
        await expect(Mempool.receive(messages.map(row), false)).rejects.toThrow("State read failed")
        expect(inserted).toEqual([])
    })

    it("does not read the validator set for a merge without such a message", async () => {
        allowList(0, 0)
        validators.fails = true
        const tx = await pay()
        await Mempool.receive([row(tx)], false)
        expect(inserted.map(r => r.hash)).toEqual([tx.hash])
        expect(validators.reads).toEqual([])
    })
})

describe("Mempool.receive under genesisTxBinding", () => {
    /** txTypeAllowList active, genesisTxBinding at `height`. */
    function genesisBinding(height: number | null) {
        allowList(0)
        const config = getSharedState.forkConfig as unknown as Record<string, { activationHeight: number | null }>
        config.genesisTxBinding = { activationHeight: height }
    }

    it("does not pool a genesis transaction and keeps the transaction beside it", async () => {
        genesisBinding(0)
        const genesis = await genesisTx()
        const good = await pay()
        const res = await Mempool.receive([row(genesis), row(good)], false)
        expect(res.success).toBe(true)
        expect(inserted.map(r => r.hash)).toEqual([good.hash])
    })

    it("behaves as before while the fork is dormant", async () => {
        genesisBinding(null)
        const genesis = await genesisTx()
        await Mempool.receive([row(genesis)], false)
        expect(inserted.map(r => r.hash)).toEqual([genesis.hash])
    })
})

/**
 * The fork scheduled above 0. The tip is 100 and the round is for block 101,
 * which a fork at 100 binds. The genesis row was stored one round earlier,
 * queued for block 100.
 */
describe("a genesis row stored before a later genesisTxBinding height", () => {
    type Row = Transaction & { blockNumber: number; reference_block: number }
    interface Member {
        /** The pool table: what the database holds, and so what a restart keeps. */
        stored: Row[]
        repo: unknown
    }
    type Schedule = number | null

    const queued = (tx: Transaction, blockNumber: number) => {
        ;(tx.content as unknown as { reference_block: number }).reference_block = 100
        return { ...tx, reference_block: 100, blockNumber, status: "pending" } as unknown as Row
    }
    const hashes = (txs: Array<{ hash: string }>) => txs.map(tx => tx.hash)
    const senderOf = (tx: Row) => String(tx.content.from).toLowerCase()

    /** The repository calls the pool makes, answered from `stored`. */
    function table(stored: Row[]) {
        const remove = (gone: (tx: Row) => boolean) => {
            const removed: string[] = []
            for (let i = stored.length - 1; i >= 0; i--) {
                if (gone(stored[i])) removed.push(...stored.splice(i, 1).map(tx => tx.hash))
            }
            return { affected: removed.length, raw: removed.map(hash => ({ hash })) }
        }
        return {
            find: async (options?: { where?: { blockNumber?: { value: number } } }) => {
                const through = options?.where?.blockNumber?.value
                return stored.filter(tx => through === undefined || tx.blockNumber <= through)
            },
            query: async (_sql: string, [senders]: [string[]]) =>
                stored
                    .filter(tx => senders.includes(senderOf(tx)))
                    .map(tx => ({
                        hash: tx.hash,
                        sender: senderOf(tx),
                        nonce: String(tx.content.nonce),
                        type: tx.content.type,
                    })),
            delete: async (where: { hash?: { value: string[] }; reference_block?: { value: number } }) =>
                remove(tx =>
                    where.hash
                        ? where.hash.value.includes(tx.hash)
                        : tx.reference_block < (where.reference_block?.value ?? -Infinity),
                ),
            createQueryBuilder: () => {
                let gone: (tx: Row) => boolean = () => true
                const builder = {
                    delete: () => builder,
                    from: () => builder,
                    returning: () => builder,
                    where: (sql: string, params: { type?: string }) => {
                        // By type; the age sweep finds nothing among fresh rows.
                        gone =
                            sql === "\"content\"->>'type' = :type"
                                ? tx => tx.content.type === params.type
                                : () => false
                        return builder
                    },
                    execute: async () => remove(gone),
                }
                return builder
            },
        }
    }

    function member(rows: Row[]): Member {
        const stored = [...rows]
        return { stored, repo: table(stored) }
    }
    /** The same table behind a new repository: the rows are all a restart keeps. */
    const restarted = (m: Member): Member => ({ stored: m.stored, repo: table(m.stored) })

    /** Runs `run` on `m`'s pool; the rows a merge inserts join its table. */
    async function on<T>(m: Member, run: () => Promise<T>): Promise<T> {
        pool.repo = m.repo
        inserted.length = 0
        const out = await run()
        for (const added of inserted as unknown as Row[]) {
            const at = m.stored.findIndex(tx => tx.hash === added.hash)
            if (at === -1) m.stored.push(added)
            else m.stored[at] = added
        }
        return out
    }

    /** blockCaps and txTypeAllowList on, as on mainnet; genesisTxBinding at `height`. */
    function scheduled(height: Schedule) {
        allowList(0)
        const config = getSharedState.forkConfig as unknown as Record<string, { activationHeight: number | null }>
        config.blockCaps.activationHeight = 0
        config.genesisTxBinding = { activationHeight: height }
    }
    /** The schedules under which block 101 is not bound. */
    const UNBOUND: Schedule[] = [null, 500]
    const when = (height: Schedule) => (height === null ? "while the fork is off" : "before the fork's height")

    /** A payment by SENDER signed with `nonce`. */
    async function payWith(amount: bigint, nonce = 8) {
        demos.getAddressNonce = async () => nonce - 1
        try {
            return onTheWire(await DemosTransactions.pay(PEER, amount, demos))
        } finally {
            demos.getAddressNonce = async () => 7
        }
    }

    let genesis: Transaction
    let first: Transaction
    let second: Transaction

    beforeEach(async () => {
        secretary.lastBlockRef = 101
        genesis = await genesisTx()
        first = await payWith(3n)
        second = await payWith(4n)
    })

    afterEach(() => {
        secretary.lastBlockRef = 100
        __resetMempoolLimits()
    })

    /** What the member offers a merging peer, for each kind of request. */
    async function offers(m: Member) {
        const reply = async (request: Row[]) => hashes((await on(m, () => Mempool.receive(request))).mempool)
        return {
            toAnEmptyRequest: await reply([]),
            toRowsItHolds: await reply([queued(first, 101)]),
            toNewRows: await reply([queued(second, 101)]),
        }
    }

    it("is not selected for a bound block", async () => {
        scheduled(100)
        const m = member([queued(genesis, 100), queued(first, 101)])
        expect(hashes(await on(m, () => Mempool.getMempool(101)))).toEqual([first.hash])
        // Block 100 is applied on tip 99, where the fork is not active yet.
        expect(hashes(await on(m, () => Mempool.getMempool(100)))).toEqual([genesis.hash])
    })

    it("is not offered in a merge", async () => {
        scheduled(100)
        const m = member([queued(genesis, 100), queued(first, 101)])
        expect(await offers(m)).toEqual({
            toAnEmptyRequest: [first.hash],
            toRowsItHolds: [],
            toNewRows: [first.hash],
        })
    })

    it("is neither selected nor offered after a restart, and the startup clean removes it", async () => {
        scheduled(100)
        const m = restarted(member([queued(genesis, 100), queued(first, 101)]))
        expect(hashes(await on(m, () => Mempool.getMempool(101)))).toEqual([first.hash])
        expect(hashes((await on(m, () => Mempool.receive([]))).mempool)).toEqual([first.hash])
        await on(m, () => Mempool.cleanMempool())
        expect(hashes(m.stored)).toEqual([first.hash])
    })

    const removals: Array<[string, () => Promise<unknown>]> = [
        ["the prune after block 100", () => Mempool.pruneAfterBlock(100, [])],
        ["the startup clean", () => Mempool.cleanMempool()],
        ["the start of the round for block 101", () => Mempool.dropGenesisRows(101)],
    ]
    for (const [name, removal] of removals) {
        it(`is removed by ${name}`, async () => {
            scheduled(100)
            const m = member([queued(genesis, 100), queued(first, 101)])
            await on(m, removal)
            expect(hashes(m.stored)).toEqual([first.hash])
        })

        for (const height of UNBOUND) {
            it(`is kept by ${name} ${when(height)}`, async () => {
                scheduled(height)
                const m = member([queued(genesis, 100), queued(first, 101)])
                await on(m, removal)
                expect(hashes(m.stored)).toEqual([genesis.hash, first.hash])
            })
        }
    }

    /**
     * The round for block 101 on two members, as mergeAndOrderMempools runs
     * it: each reads its pool, merges the other's, and orders what it holds.
     */
    async function round(a: Member, b: Member) {
        const start = (m: Member) =>
            on(m, async () => {
                await Mempool.dropGenesisRows(101)
                return await Mempool.getMempool(101)
            })
        const fromA = onTheWire(await start(a))
        const fromB = onTheWire(await start(b))
        await on(b, () => Mempool.receive(fromA))
        await on(a, () => Mempool.receive(fromB))
        const candidate = (m: Member) =>
            on(m, async () => hashes(orderDeterministically(await Mempool.getMempool(101))))
        return { a: await candidate(a), b: await candidate(b) }
    }

    it("a member that holds one and a member that does not build the same candidate", async () => {
        scheduled(100)
        const holder = member([queued(genesis, 100), queued(first, 101)])
        const other = member([queued(second, 101)])
        const built = await round(holder, other)
        expect(built.a).toEqual(built.b)
        expect([...built.a].sort()).toEqual([first.hash, second.hash].sort())
    })

    it("does not count toward its sender's cap in a merge", async () => {
        scheduled(100)
        __setMempoolLimits({ maxPerSender: 2 })
        // The genesis row is signed with nonce 8, so it ranks before both.
        const ninth = await payWith(5n, 9)
        const tenth = await payWith(6n, 10)
        expect([genesis.content.nonce, ninth.content.nonce, tenth.content.nonce]).toEqual([8, 9, 10])
        for (const m of [member([queued(genesis, 100)]), member([])]) {
            await on(m, () => Mempool.receive([queued(ninth, 101), queued(tenth, 101)], false))
            expect(inserted.map(r => r.hash)).toEqual([ninth.hash, tenth.hash])
        }
    })

    for (const height of UNBOUND) {
        describe(when(height), () => {
            it("is selected and offered as before", async () => {
                scheduled(height)
                const m = member([queued(genesis, 100), queued(first, 101)])
                expect(hashes(await on(m, () => Mempool.getMempool(101)))).toEqual([genesis.hash, first.hash])
                expect(await offers(m)).toEqual({
                    toAnEmptyRequest: [genesis.hash, first.hash],
                    toRowsItHolds: [genesis.hash],
                    toNewRows: [genesis.hash, first.hash],
                })
            })

            it("the two members merge it and build the same candidate as before", async () => {
                scheduled(height)
                const holder = member([queued(genesis, 100), queued(first, 101)])
                const other = member([queued(second, 101)])
                const built = await round(holder, other)
                expect(built.a).toEqual(built.b)
                expect([...built.a].sort()).toEqual([genesis.hash, first.hash, second.hash].sort())
            })

            it("counts toward its sender's cap in a merge as before", async () => {
                scheduled(height)
                __setMempoolLimits({ maxPerSender: 2 })
                const ninth = await payWith(5n, 9)
                const tenth = await payWith(6n, 10)
                const m = member([queued(genesis, 100)])
                await on(m, () => Mempool.receive([queued(ninth, 101), queued(tenth, 101)], false))
                expect(inserted.map(r => r.hash)).toEqual([ninth.hash])
            })
        })
    }
})

describe("Mempool.ingestGossiped envelope verdict", () => {
    it("refuses an envelope that does not approve its tx", async () => {
        const tx = await pay()
        const refusal = { data: { valid: false, transaction: tx, reference_block: 100 } } as unknown as ValidityData
        expect(await Mempool.ingestGossiped(refusal)).toMatchObject({ accepted: false })
    })
})
