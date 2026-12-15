/**
 * Consensus signs and verifies on the least-loaded worker; every other
 * caller stays off slot 0, so a burst of gossip or RPC checks cannot queue
 * in front of a block signature.
 */

import { describe, expect, it, mock } from "bun:test"
import { mockLogger } from "@/utilities/testSupport/coreMocks"

mockLogger()
mock.module("./prefetchIdentities", () => ({ __esModule: true, default: async () => ({}) }))

const { default: TxValidatorPool, GENERAL_LANE_MAX_PENDING, GENERAL_LANE_RESERVED, XM_VERIFY_MAX_PENDING } = await import("./txValidatorPool")
const { PoolBusyError } = await import("./txValidatorPool.errors")

const xmCheck = { chainId: "evm", signedData: "message", signature: "0x00", targetAddress: "0x" + "00".repeat(20) }

/** Fake workers return only the responses a test supplies. */
function poolWith(workerCount: number) {
    const posted: number[] = []
    const messages: unknown[] = []
    const pool = new (TxValidatorPool as any)()
    pool.started = true
    pool.workers = Array.from({ length: workerCount }, (_, slot) => ({
        pending: new Map(),
        worker: {
            postMessage: (msg: unknown) => {
                posted.push(slot)
                messages.push(msg)
            },
        },
    }))
    return { pool, posted, messages }
}

const signed = { algorithm: "ed25519", message: new Uint8Array(1), signature: new Uint8Array(1), publicKey: new Uint8Array(1) }

describe("TxValidatorPool lanes", () => {
    it("sends complete relay verdict requests to a worker", async () => {
        const { pool, posted, messages } = poolWith(2)
        const tx = { hash: "0xbatch", content: { type: "l2psBatch" } }
        const verdict = pool.verifyRelayTx(tx, true)
        expect(posted).toEqual([0])
        expect(messages[0]).toMatchObject({
            type: "verifyRelayTx",
            txJson: JSON.stringify(tx),
            refuseSmallOrderEd25519: true,
        })
        expect(messages[0]).not.toHaveProperty("tx")
        pool.handleMessage(pool.workers[0], {
            type: "verifyRelayTxResult",
            requestId: (messages[0] as { requestId: string }).requestId,
            result: { hash: tx.hash, valid: true },
        })
        expect(await verdict).toEqual({ hash: tx.hash, valid: true })
    })

    it("keeps general signs and verifies off slot 0", () => {
        const { pool, posted } = poolWith(4)
        for (let i = 0; i < 30; i++) {
            void pool.verify(signed)
            void pool.sign("ed25519", new Uint8Array(1))
        }
        expect(posted).toHaveLength(60)
        expect(posted).not.toContain(0)
        expect(new Set(posted)).toEqual(new Set([1, 2, 3]))
    })

    it("sends consensus work to the least-loaded worker, slot 0 behind a general burst", () => {
        const { pool, posted } = poolWith(4)
        for (let i = 0; i < 30; i++) void pool.verify(signed)
        posted.length = 0
        void pool.sign("ed25519", new Uint8Array(1), "consensus")
        void pool.verify(signed, "consensus")
        expect(posted).toEqual([0, 0])
    })

    it("moves consensus work off slot 0 when slot 0 is the busy one", () => {
        const { pool, posted } = poolWith(3)
        for (let i = 0; i < 3; i++) void pool.verify(signed, "consensus")
        expect(posted).toEqual([0, 1, 2])
    })

    it("validates consensus batches on the least-loaded worker, not behind an outside burst", async () => {
        const { pool, posted } = poolWith(4)
        for (let i = 0; i < 30; i++) void pool.verifyUnlessBusy(signed)
        posted.length = 0
        const txs = Array.from({ length: 8 }, (_, i) => ({ hash: `0x${i}` }))
        void pool.validate(txs, true, undefined, "consensus")
        await new Promise(r => setTimeout(r, 0))
        expect(posted.length).toBeGreaterThan(0)
        expect(new Set(posted)).toEqual(new Set([0]))
        for (const handle of pool.workers) for (const req of handle.pending.values()) clearTimeout(req.timeout)
    })

    it("validates a peer's merge batch off slot 0, so consensus still finds slot 0 free", async () => {
        const { pool, posted } = poolWith(4)
        const txs = Array.from({ length: 512 }, (_, i) => ({ hash: `0x${i}` }))
        void pool.validate(txs, true, undefined, "merge")
        void pool.verifyRelayTx({ hash: "0xbatch", content: { type: "l2psBatch" } }, true, "merge")
        await new Promise(r => setTimeout(r, 0))
        expect(posted.length).toBeGreaterThan(1)
        expect(posted).not.toContain(0)
        expect(new Set(posted).size).toBeGreaterThan(1)
        posted.length = 0
        void pool.verify(signed, "consensus")
        void pool.sign("ed25519", new Uint8Array(1), "consensus")
        expect(posted).toEqual([0, 0])
        for (const handle of pool.workers) for (const req of handle.pending.values()) clearTimeout(req.timeout)
    })

    it("uses the only worker for the merge lane in a one-worker pool", () => {
        const { pool, posted } = poolWith(1)
        void pool.verifyRelayTx({ hash: "0xbatch", content: { type: "l2psBatch" } }, true, "merge")
        expect(posted).toEqual([0])
        for (const handle of pool.workers) for (const req of handle.pending.values()) clearTimeout(req.timeout)
    })

    it("uses the only worker for both lanes in a one-worker pool", () => {
        const { pool, posted } = poolWith(1)
        void pool.verify(signed)
        void pool.verify(signed, "consensus")
        expect(posted).toEqual([0, 0])
    })

    it("refuses outside verifies past the lane's cap and still takes everything else", async () => {
        const { pool, posted } = poolWith(4)
        for (let i = 0; i < GENERAL_LANE_MAX_PENDING; i++) void pool.verifyUnlessBusy(signed)
        expect(posted).toHaveLength(GENERAL_LANE_MAX_PENDING)
        await expect(pool.verifyUnlessBusy(signed)).rejects.toBeInstanceOf(PoolBusyError)
        expect(posted).toHaveLength(GENERAL_LANE_MAX_PENDING)
        void pool.verify(signed)
        void pool.sign("ed25519", new Uint8Array(1))
        void pool.verify(signed, "consensus")
        expect(posted).toHaveLength(GENERAL_LANE_MAX_PENDING + 3)
        expect(posted.at(-1)).toBe(0)
        for (const handle of pool.workers) for (const req of handle.pending.values()) clearTimeout(req.timeout)
    })

    it("checks xm proof signatures on the general lane only, off slot 0", () => {
        const { pool, posted } = poolWith(4)
        for (let i = 0; i < 30; i++) void pool.verifyXmSignatureUnlessBusy(xmCheck)
        expect(posted).toHaveLength(30)
        expect(new Set(posted)).toEqual(new Set([1, 2, 3]))
        void pool.verify(signed, "consensus")
        expect(posted.at(-1)).toBe(0)
        for (const handle of pool.workers) for (const req of handle.pending.values()) clearTimeout(req.timeout)
    })

    it("refuses xm proof checks past the general lane's cap, and still takes consensus work", async () => {
        const { pool, posted } = poolWith(4)
        for (let i = 0; i < GENERAL_LANE_MAX_PENDING; i++) void pool.verifyUnlessBusy(signed)
        await expect(pool.verifyXmSignatureUnlessBusy(xmCheck)).rejects.toBeInstanceOf(PoolBusyError)
        expect(posted).toHaveLength(GENERAL_LANE_MAX_PENDING)
        void pool.sign("ed25519", new Uint8Array(1), "consensus")
        expect(posted).toHaveLength(GENERAL_LANE_MAX_PENDING + 1)
        expect(posted.at(-1)).toBe(0)
        for (const handle of pool.workers) for (const req of handle.pending.values()) clearTimeout(req.timeout)
    })

    it("refuses xm proof checks past their own cap, leaves the rest of the lane to outside verifies, and frees a place per answer", async () => {
        const { pool, posted } = poolWith(4)
        expect(XM_VERIFY_MAX_PENDING).toBeLessThan(GENERAL_LANE_MAX_PENDING)
        for (let i = 0; i < XM_VERIFY_MAX_PENDING; i++) void pool.verifyXmSignatureUnlessBusy(xmCheck)
        expect(posted).toHaveLength(XM_VERIFY_MAX_PENDING)
        await expect(pool.verifyXmSignatureUnlessBusy(xmCheck)).rejects.toBeInstanceOf(PoolBusyError)
        expect(posted).toHaveLength(XM_VERIFY_MAX_PENDING)

        // The lane's other places still take outside verifies.
        for (let i = XM_VERIFY_MAX_PENDING; i < GENERAL_LANE_MAX_PENDING - 1; i++) void pool.verifyUnlessBusy(signed)
        expect(posted).toHaveLength(GENERAL_LANE_MAX_PENDING - 1)

        // An answered check gives its place back.
        const handle = pool.workers[1]
        const [requestId] = handle.pending.keys()
        pool.handleMessage(handle, { type: "verifyXmSignatureResult", requestId, result: { verified: true } })
        await new Promise(r => setTimeout(r, 0))
        void pool.verifyXmSignatureUnlessBusy(xmCheck)
        expect(posted).toHaveLength(GENERAL_LANE_MAX_PENDING)
        await expect(pool.verifyXmSignatureUnlessBusy(xmCheck)).rejects.toBeInstanceOf(PoolBusyError)
        for (const h of pool.workers) for (const req of h.pending.values()) clearTimeout(req.timeout)
    })

    it("refuses xm proof checks with PoolBusyError while the pool is not started", async () => {
        const pool = new (TxValidatorPool as any)()
        await expect(pool.verifyXmSignatureUnlessBusy(xmCheck)).rejects.toBeInstanceOf(PoolBusyError)
        await expect(pool.verifyXmSignature(xmCheck, "consensus")).rejects.toBeInstanceOf(PoolBusyError)
    })

    it("runs consensus-lane xm checks on slot 0 even when general lane and xm cap are saturated", async () => {
        const { pool, posted } = poolWith(4)
        for (let i = 0; i < XM_VERIFY_MAX_PENDING; i++) void pool.verifyXmSignatureUnlessBusy(xmCheck)
        for (let i = XM_VERIFY_MAX_PENDING; i < GENERAL_LANE_MAX_PENDING; i++) void pool.verifyUnlessBusy(signed)
        await expect(pool.verifyXmSignatureUnlessBusy(xmCheck)).rejects.toBeInstanceOf(PoolBusyError)

        void pool.verifyXmSignature(xmCheck, "consensus")
        expect(posted).toHaveLength(GENERAL_LANE_MAX_PENDING + 1)
        expect(posted.at(-1)).toBe(0)
        expect((pool as any).xmVerifyPending).toBe(XM_VERIFY_MAX_PENDING)
        for (const h of pool.workers) for (const req of h.pending.values()) clearTimeout(req.timeout)
    })

    it("keeps room past a full lane for requests that claim an exempt key, then refuses those too", async () => {
        const { pool, posted } = poolWith(4)
        for (let i = 0; i < GENERAL_LANE_MAX_PENDING; i++) void pool.verifyUnlessBusy(signed)
        await expect(pool.verifyUnlessBusy(signed)).rejects.toBeInstanceOf(PoolBusyError)

        for (let i = 0; i < GENERAL_LANE_RESERVED; i++) void pool.verifyUnlessBusy(signed, { reserved: true })
        expect(posted).toHaveLength(GENERAL_LANE_MAX_PENDING + GENERAL_LANE_RESERVED)
        await expect(pool.verifyUnlessBusy(signed, { reserved: true })).rejects.toBeInstanceOf(PoolBusyError)
        await expect(pool.verifyUnlessBusy(signed)).rejects.toBeInstanceOf(PoolBusyError)
        for (const handle of pool.workers) for (const req of handle.pending.values()) clearTimeout(req.timeout)
    })

    it("answers false for an algorithm the crypto library does not know, without a worker", async () => {
        const { pool, messages } = poolWith(2)
        for (const algorithm of ["rsa", "", undefined, "__proto__"]) {
            expect(await pool.verify({ ...signed, algorithm })).toBe(false)
        }
        expect(messages.length).toBe(0)
    })
})
