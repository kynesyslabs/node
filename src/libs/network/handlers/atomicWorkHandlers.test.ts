/**
 * Atomic Work status and receipt reads are refused without storage or signing
 * work while the `atomicWork` fork is not active, and are bounded per caller
 * and node-wide once the fork is active.
 */

import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from "bun:test"
import { mockLogger, mockXmLocalSdk } from "@/utilities/testSupport/coreMocks"

mockXmLocalSdk()
mockLogger("src/utilities/logger")

const { mainnetForks, restoreForkConfigAfterEach } = await import(
    "@/libs/blockchain/testSupport/forkGates"
)
// The per-client cap on every public read is covered in publicReadCap tests;
// these tests hold the Work read cap under it.
mock.module("@/libs/network/publicReadCap", () => ({
    runPublicRead: (_sender: string, _ip: unknown, read: () => unknown) => read(),
}))
const { dataSource } = await import("@/model/datasource")
const { MempoolTx } = await import("@/model/entities/Mempool")
const { GCRAtomicWork } = await import("@/model/entities/GCRv2/GCR_AtomicWork")
const { GCRResourceSlot } = await import("@/model/entities/GCRv2/GCR_ResourceSlot")
const { Transactions } = await import("@/model/entities/Transactions")
const Chain = (await import("@/libs/blockchain/chain")).default
const Mempool = (await import("@/libs/blockchain/mempool")).default
const TxValidatorPool = (await import("@/libs/blockchain/validation/txValidatorPool")).default
const { PeerManager } = await import("@/libs/peer")
const { getSharedState } = await import("@/utilities/sharedState")
const { handlerRegistry } = await import("./index")
const { manageNodeCall } = await import("../manageNodeCall")
const { processPayload } = await import("../rpcDispatch")
const { handleNodeCall } = await import("@/libs/omniprotocol/protocol/handlers/control")
const { encodeNodeCallRequest, decodeNodeCallResponse } = await import(
    "@/libs/omniprotocol/serialization/control"
)
const { handleL2PSGeneric } = await import("@/libs/omniprotocol/protocol/handlers/l2ps")
const { encodeJsonRequest, decodeRpcResponse } = await import(
    "@/libs/omniprotocol/serialization/jsonEnvelope"
)
const { BUSY } = await import("../routines/nodecalls/inFlightCap")

restoreForkConfigAfterEach()

const emptyResponse = () =>
    ({ result: 200, response: null, require_reply: false, extra: null }) as any

const tick = () => new Promise(resolve => setTimeout(resolve, 0))

async function omniCall(method: string, params: unknown[], remoteAddress = "198.51.100.1") {
    const buf = await handleNodeCall({
        message: { payload: encodeNodeCallRequest({ method, params }) },
        context: { peerIdentity: "", isAuthenticated: false, remoteAddress },
    } as never)
    return decodeNodeCallResponse(buf)
}

async function omniL2psCall(operation: string, params: unknown, remoteAddress = "198.51.100.1") {
    const buf = await handleL2PSGeneric({
        message: { payload: encodeJsonRequest({ operation, params }) },
        context: { peerIdentity: "", isAuthenticated: false, remoteAddress },
    } as never)
    return decodeRpcResponse(buf)
}

describe("atomicWorkHandlers", () => {
    const spies: { mockRestore(): void }[] = []
    let savedHeight: number
    let savedKeypair: typeof getSharedState.keypair
    let savedAlgo: typeof getSharedState.signingAlgorithm
    let repoCalls = 0
    let mempoolCalls = 0
    let signCalls = 0
    let atomicWorkRow: Record<string, any> | null = null
    let txRow: Record<string, any> | null = null
    let slotRows: Array<{ record: Record<string, any> }> = []
    let onFindWork: (() => Promise<void>) | null = null

    beforeEach(() => {
        savedHeight = getSharedState.lastBlockNumber
        savedKeypair = getSharedState.keypair
        savedAlgo = getSharedState.signingAlgorithm
        getSharedState.lastBlockNumber = 10
        getSharedState.keypair = { publicKey: new Uint8Array(32).fill(0xaa) } as any
        getSharedState.signingAlgorithm = "ed25519"
        repoCalls = 0
        mempoolCalls = 0
        signCalls = 0
        atomicWorkRow = null
        txRow = null
        slotRows = []
        onFindWork = null

        const qb = {
            select: () => qb,
            where: () => qb,
            andWhere: () => qb,
            orderBy: () => qb,
            addOrderBy: () => qb,
            getOne: async () => null,
        }
        spies.push(
            spyOn(dataSource, "getRepository").mockImplementation((entity: unknown) => {
                repoCalls++
                if (entity === GCRAtomicWork) {
                    return {
                        findOneBy: async () => {
                            if (onFindWork) await onFindWork()
                            return atomicWorkRow
                        },
                    } as any
                }
                if (entity === Transactions) {
                    return {
                        findOneBy: async () => txRow,
                        createQueryBuilder: () => qb,
                    } as any
                }
                if (entity === MempoolTx) {
                    // The pending lookup is one query on the pool
                    return {
                        createQueryBuilder: () => {
                            mempoolCalls++
                            return qb
                        },
                    } as any
                }
                if (entity === GCRResourceSlot) {
                    return { findBy: async () => slotRows } as any
                }
                return { findOneBy: async () => null } as any
            }),
            spyOn(Mempool, "getMempool").mockImplementation(async () => {
                mempoolCalls++
                return []
            }),
            spyOn(Mempool, "findByHash").mockImplementation(async () => {
                mempoolCalls++
                return null
            }),
            spyOn(Chain, "getBlockByNumber").mockResolvedValue({
                number: 10,
                hash: "0x" + "11".repeat(32),
            } as any),
            spyOn(TxValidatorPool, "getInstance").mockReturnValue({
                sign: async () => {
                    signCalls++
                    return { signature: new Uint8Array(64).fill(7) }
                },
            } as any),
            spyOn(PeerManager, "getInstance").mockReturnValue({
                updatePeerLastSeen: () => {},
            } as any),
        )
    })

    afterEach(() => {
        spies.splice(0).forEach(s => s.mockRestore())
        getSharedState.lastBlockNumber = savedHeight
        getSharedState.keypair = savedKeypair
        getSharedState.signingAlgorithm = savedAlgo
    })

    it("refuses status and receipt reads before activation on every route without touching storage or signing", async () => {
        for (const activationHeight of [null, 20]) {
            mainnetForks({ atomicWork: activationHeight, l2psGate: null })
            getSharedState.lastBlockNumber = 10

            const directStatus = await handlerRegistry.getAtomicWorkStatus(
                { workId: "work-1" },
                emptyResponse(),
                "",
                "198.51.100.1",
            )
            expect(directStatus).toMatchObject({
                result: 503,
                extra: { reason: "not_active" },
            })

            const directReceipt = await handlerRegistry.getAtomicWorkReceipt(
                { workId: "work-1" },
                emptyResponse(),
                "",
                "198.51.100.1",
            )
            expect(directReceipt).toMatchObject({
                result: 503,
                extra: { reason: "not_active" },
            })

            const viaNodeCall = await manageNodeCall(
                { message: "getAtomicWorkStatus", data: { txHash: "a".repeat(64) }, muid: "" },
                "",
                "198.51.100.1",
            )
            expect(viaNodeCall).toMatchObject({
                result: 503,
                extra: { reason: "not_active" },
            })

            const viaHttpRpc = await processPayload(
                {
                    method: "nodeCall",
                    params: [{ message: "getAtomicWorkStatus", data: { workId: "work-1" }, muid: "" }],
                },
                "",
                "198.51.100.1",
            )
            expect(viaHttpRpc).toMatchObject({
                result: 503,
                extra: { reason: "not_active" },
            })

            const viaOmniWrapped = await omniCall("nodeCall", [
                { message: "getAtomicWorkStatus", data: { workId: "work-1" }, muid: "" },
            ])
            expect(viaOmniWrapped).toMatchObject({
                status: 503,
                extra: { reason: "not_active" },
            })

            const viaOmniDirect = await omniCall("getAtomicWorkStatus", [{ workId: "work-1" }])
            expect(viaOmniDirect).toMatchObject({
                status: 503,
                extra: { reason: "not_active" },
            })

            const viaOmniReceipt = await omniCall("getAtomicWorkReceipt", [{ workId: "work-1" }])
            expect(viaOmniReceipt).toMatchObject({
                status: 503,
                extra: { reason: "not_active" },
            })

            const viaOmniL2ps = await omniL2psCall("getAtomicWorkStatus", { workId: "work-1" })
            expect(viaOmniL2ps).toMatchObject({
                result: 503,
                extra: { reason: "not_active" },
            })

            const cap = await handlerRegistry.getAtomicWorkCapability(
                {},
                emptyResponse(),
                "",
                "198.51.100.1",
            )
            expect(cap).toMatchObject({ result: 200, response: { advertised: false } })
        }

        expect(repoCalls).toBe(0)
        expect(mempoolCalls).toBe(0)
        expect(signCalls).toBe(0)
    })

    it("serves signed status and receipt reads once the atomicWork fork is active", async () => {
        mainnetForks({ atomicWork: 10 })
        getSharedState.lastBlockNumber = 10

        const unknownStatus = await manageNodeCall(
            { message: "getAtomicWorkStatus", data: { workId: "missing" }, muid: "" },
            "",
            "198.51.100.2",
        )
        expect(unknownStatus.result).toBe(200)
        expect(unknownStatus.response).toMatchObject({
            statement: { workId: "missing", state: "unknown", observedAtHeight: 10 },
            attestation: { signer: getSharedState.publicKeyHex, algorithm: "ed25519" },
        })
        expect(repoCalls).toBeGreaterThan(0)
        expect(mempoolCalls).toBe(1)
        expect(signCalls).toBe(1)

        const viaOmni = await omniCall(
            "getAtomicWorkStatus",
            [{ txHash: "b".repeat(64) }],
            "198.51.100.2",
        )
        expect(viaOmni.status).toBe(200)
        expect(viaOmni.value).toMatchObject({
            statement: { txHash: "b".repeat(64), state: "unknown", observedAtHeight: 10 },
        })

        atomicWorkRow = {
            workId: "work-ok",
            txHash: "c".repeat(64),
            winnerAttemptId: "attempt-1",
            receipt: { profile: "dacs-purchase-v1", outcome: "committed" },
            receiptCommitment: "0x" + "22".repeat(32),
            operationReceiptRoot: "0x" + "33".repeat(32),
        }
        txRow = { hash: "c".repeat(64), blockNumber: 10, status: "confirmed", content: {} }

        const committed = await processPayload(
            {
                method: "nodeCall",
                params: [{ message: "getAtomicWorkStatus", data: { workId: "work-ok" }, muid: "" }],
            },
            "",
            "198.51.100.2",
        )
        expect(committed.result).toBe(200)
        expect(committed.response).toMatchObject({
            statement: {
                workId: "work-ok",
                state: "included-committed",
                txHash: "c".repeat(64),
                attemptId: "attempt-1",
                observedAtHeight: 10,
            },
        })

        const receipt = await manageNodeCall(
            { message: "getAtomicWorkReceipt", data: { workId: "work-ok" }, muid: "" },
            "",
            "198.51.100.2",
        )
        expect(receipt.result).toBe(200)
        expect(receipt.response).toMatchObject({ workId: "work-ok", txHash: "c".repeat(64) })

        const missingArg = await manageNodeCall(
            { message: "getAtomicWorkStatus", data: {}, muid: "" },
            "",
            "198.51.100.2",
        )
        expect(missingArg.result).toBe(400)
    })

    it("caps concurrent status and receipt reads per caller while serving other callers", async () => {
        mainnetForks({ atomicWork: 10 })

        let release!: () => void
        const gate = new Promise<void>(resolve => {
            release = resolve
        })
        let activeReads = 0
        let peakReads = 0
        onFindWork = async () => {
            activeReads++
            peakReads = Math.max(peakReads, activeReads)
            await gate
            activeReads--
        }

        const burst = Array.from({ length: 8 }, (_, i) =>
            manageNodeCall(
                { message: "getAtomicWorkStatus", data: { workId: `w-${i}` }, muid: "" },
                "",
                "198.51.100.10",
            ),
        )
        await tick()

        // 2 active + 4 waiting for this caller; the remaining 2 are refused at once
        expect(peakReads).toBe(2)
        const settled = await Promise.all(
            burst.map(p => Promise.race([p, tick().then(() => null)])),
        )
        expect(settled.filter(r => r?.result === 503)).toEqual([BUSY, BUSY])

        const extraReceipt = await manageNodeCall(
            { message: "getAtomicWorkReceipt", data: { workId: "w-receipt" }, muid: "" },
            "",
            "198.51.100.10",
        )
        expect(extraReceipt).toEqual(BUSY)

        // Another caller is not held up by the first caller's queue
        onFindWork = null
        const other = await manageNodeCall(
            { message: "getAtomicWorkStatus", data: { workId: "other-work" }, muid: "" },
            "",
            "198.51.100.11",
        )
        expect(other.result).toBe(200)

        release()
        const replies = await Promise.all(burst)
        expect(replies.filter(r => r.result === 200)).toHaveLength(6)
        expect(replies.filter(r => r.result === 503)).toHaveLength(2)
    })

    it("enforces the node-wide cap across distinct callers", async () => {
        mainnetForks({ atomicWork: 10 })

        let release!: () => void
        const gate = new Promise<void>(resolve => {
            release = resolve
        })
        let activeReads = 0
        let peakReads = 0
        onFindWork = async () => {
            activeReads++
            peakReads = Math.max(peakReads, activeReads)
            await gate
            activeReads--
        }

        // Fill all 8 active + 64 waiting slots across distinct IPs
        const filled = Array.from({ length: 72 }, (_, i) =>
            manageNodeCall(
                { message: "getAtomicWorkStatus", data: { workId: `global-${i}` }, muid: "" },
                "",
                `203.0.113.${i + 1}`,
            ),
        )
        await tick()

        expect(peakReads).toBe(8)
        const beforeOverflowRepos = repoCalls
        const beforeOverflowSigns = signCalls

        const overflow = await manageNodeCall(
            { message: "getAtomicWorkStatus", data: { workId: "overflow" }, muid: "" },
            "",
            "203.0.113.200",
        )
        expect(overflow).toEqual(BUSY)
        expect(repoCalls).toBe(beforeOverflowRepos)
        expect(signCalls).toBe(beforeOverflowSigns)

        release()
        const replies = await Promise.all(filled)
        expect(replies.every(r => r.result === 200)).toBe(true)
    })
})
