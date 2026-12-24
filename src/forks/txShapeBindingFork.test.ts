/**
 * Under `txShapeBinding` a transaction's signed body has the shape the rules
 * that read it assume: a client transaction names `to` and `from` as strings
 * and carries an `amount` key and a safe-integer nonce; an identity
 * transaction's `context` is the one its `method` names; a d402 payment's
 * payload is `{ to, amount, memo? }`. Refused at pool admission, the
 * consensus merge and in the block pre-pass, judged from the tip like every
 * fork; RPC confirm and the identity check refuse them on every schedule.
 *
 * Transactions are signed by the real SDK signer; the malformed ones are the
 * bodies an attacker signs with it.
 */

import { describe, expect, it } from "bun:test"

import {
    chainTip,
    describeForkConfig,
    mainnetForks,
    mockChainAndLogger,
    restoreForkConfigAfterEach,
    stubBlockApply,
} from "@/libs/blockchain/testSupport/forkGates"
import { DemosTransactions } from "@kynesyslabs/demosdk/websdk"
import type { Transaction } from "@kynesyslabs/demosdk/types"
import { OS, PEER, SENDER, demos, handMade, onTheWire } from "@/libs/blockchain/validation/editBinding.fixtures"

mockChainAndLogger()

const handleGCR = (await import("@/libs/blockchain/gcr/handleGCR")).default
const { featureGateRefusal, verifyAdmissionEdits } = await import("@/libs/blockchain/validation/editBinding")
const { txShapeRefusal, IDENTITY_METHOD_CONTEXT, D402_MEMO_MAX } = await import(
    "@/libs/blockchain/validation/txShapeRules"
)
const { default: handleIdentityRequest } = await import(
    "@/libs/network/routines/transactions/handleIdentityRequest"
)

restoreForkConfigAfterEach()

const forks = (height: number | null) => mainnetForks({ txShapeBinding: height })

/** A native send of 3 DEM to PEER, signed after `reshape` changes its body. */
async function send(reshape: (content: any) => void = () => {}): Promise<Transaction> {
    const tx = DemosTransactions.empty()
    tx.content.type = "native" as never
    tx.content.to = PEER
    tx.content.amount = (3n * OS) as never
    tx.content.nonce = 8
    tx.content.timestamp = Date.now()
    tx.content.data = ["native", { nativeOperation: "send", args: [PEER, String(3n * OS)] }] as never
    reshape(tx.content)
    return onTheWire(await demos.sign(tx))
}

function objectTo(tx: Transaction): Transaction {
    (tx.content as any).to = { data: [1, 2] }
    return tx
}

function fractionalD402(tx: Transaction): Transaction {
    (tx.content.data as any)[1].amount = 1e-7
    return tx
}

const XM_REMOVE = { chain: "eth", subchain: "mainnet", targetAddress: "0x" + "ab".repeat(20), isEVM: true }
const identity = (context: string, method = "xm_identity_remove", payload: unknown = XM_REMOVE) =>
    handMade("identity", { context, method, payload }).then(onTheWire)
const d402 = (payload: unknown) => handMade("d402_payment", payload, PEER).then(onTheWire)
const unstakeExit = async (
    type: "validatorUnstake" | "validatorExit",
    data: unknown,
): Promise<Transaction> => {
    const tx =
        type === "validatorUnstake"
            ? await DemosTransactions.unstake(demos)
            : await DemosTransactions.validatorExit(demos)
    ;(tx.content as any).data = data
    return onTheWire(tx)
}
/** A stake or challenge body as an SDK builder ships it (built on unstake: those builders read the network). */
const seatTx = async (
    type: "validatorStake" | "validatorChallenge",
    payload: unknown,
): Promise<Transaction> => {
    const tx = await DemosTransactions.unstake(demos)
    ;(tx.content as any).type = type
    ;(tx.content as any).data = [type, payload]
    return onTheWire(tx)
}
const NFT = { mint: "M".repeat(44), owner: "O".repeat(44), proofTx: "P".repeat(88) }
const CHALLENGE = { validator: PEER, evidenceTx: "E".repeat(88), proofTx: "P".repeat(88) }
const STORE = "stor-" + "ab".repeat(20)
/**
 * A storage program create. The SDK signer cannot price some of these bodies
 * (binary data that is not a string); an attacker signs them without it, so
 * the body is changed after signing. The rules read the body, not the signature.
 */
async function storage(extra: Record<string, unknown>): Promise<Transaction> {
    const tx = await handMade(
        "storageProgram",
        { operation: "CREATE_STORAGE_PROGRAM", storageAddress: STORE, programName: "probe", data: { a: 1 } },
        STORE,
    )
    Object.assign((tx.content.data as any)[1], extra)
    return onTheWire(tx)
}
/** A storage program create the SDK signer builds as it is. */
const builtStorage = (extra: Record<string, unknown>) =>
    handMade(
        "storageProgram",
        { operation: "CREATE_STORAGE_PROGRAM", storageAddress: STORE, programName: "probe", data: { a: 1 }, ...extra },
        STORE,
    ).then(onTheWire)

function nested(levels: number): unknown {
    let value: unknown = 1
    for (let i = 0; i < levels; i++) value = { d: value }
    return value
}

/** Each malformed body, with the reason it is refused. */
async function malformed(): Promise<Array<[Transaction, string]>> {
    return [
        [await send(c => delete c.amount), "content.amount must be present"],
        // The SDK signer refuses an object `to`; an attacker hashes and signs
        // the body itself. The rules read the body, not the signature.
        [objectTo(await send()), "content.to must be a string"],
        [
            await identity("humanpassport"),
            "identity method xm_identity_remove stores under context \"xm\", not \"humanpassport\"",
        ],
        [await identity("points"), "identity method xm_identity_remove stores under context \"xm\", not \"points\""],
        // SDK 4.0.24 refuses to sign 1e-7; 4.0.25 and later sign it as 100 OS.
        [
            fractionalD402(await d402({ to: PEER, amount: 5 })),
            "d402 payload amount must be a positive whole number or a positive digit string of at most 38 digits",
        ],
        [
            await d402({ to: PEER, amount: "5", pad: "x".repeat(1000) }),
            "d402 payload carries an unknown field \"pad\"",
        ],
        [
            await d402({ to: PEER.toUpperCase(), amount: 5 }),
            "d402 payload to must be a lower-case 0x address of 64 hex digits",
        ],
        [
            await d402({ to: PEER, amount: 5, memo: "m".repeat(D402_MEMO_MAX + 1) }),
            `d402 payload memo must be a string of at most ${D402_MEMO_MAX} characters`,
        ],
        [
            await handMade("identity", { context: "zk", method: "zk_attestationadd", payload: [{ proof: "p" }] }).then(onTheWire),
            "zk attestation proof is not an object",
        ],
        [await storage({ metadata: { m: nested(64) } }), "storage metadata nests deeper than 64 levels"],
        [await storage({ encoding: "binary", data: { a: 1 } }), "binary storage data must be a base64 string"],
        [await storage({ encoding: "binary", data: nested(65) }), "binary storage data must be a base64 string"],
        [await storage({ data: nested(65) }), "storage data nests deeper than 64 levels"],
        [await storage({ metadata: ["a"] }), "storage program metadata must be an object"],
        [
            await storage({ data: { s: "x".repeat(700_000) }, metadata: { m: "y".repeat(400_000) } }),
            "storage data and metadata take 1100016 bytes, more than 1048576",
        ],
        [
            await unstakeExit("validatorUnstake", ["validatorUnstake", { pad: "x".repeat(1024) }]),
            'validatorUnstake payload carries an unknown field "pad"',
        ],
        [
            await unstakeExit("validatorExit", ["validatorExit", { extra: "y".repeat(1024) }]),
            'validatorExit payload carries an unknown field "extra"',
        ],
        [
            await unstakeExit("validatorUnstake", ["validatorUnstake", "x".repeat(1024)]),
            "validatorUnstake payload must be an object",
        ],
        [
            await unstakeExit("validatorExit", ["validatorExit", {}, "extra"]),
            'validatorExit data must be ["validatorExit", {}]',
        ],
        [
            await unstakeExit("validatorUnstake", ["other", {}]),
            'validatorUnstake data must be ["validatorUnstake", {}]',
        ],
        [
            await seatTx("validatorStake", { amount: "0", connectionUrl: "https://n.example", pad: "x".repeat(4096) }),
            'validatorStake payload carries an unknown field "pad"',
        ],
        [
            await seatTx("validatorStake", { amount: "0", connectionUrl: "https://" + "a".repeat(4 * 1024 * 1024) }),
            "validatorStake connectionUrl must be a string of at most 300 bytes",
        ],
        [
            await seatTx("validatorStake", { amount: "1".repeat(41), connectionUrl: "https://n.example" }),
            "validatorStake amount must be a string of 1 to 40 characters",
        ],
        [
            await seatTx("validatorStake", { amount: "0", connectionUrl: "https://n.example", nft: { ...NFT, pad: 1 } }),
            'validatorStake nft carries an unknown field "pad"',
        ],
        [
            await seatTx("validatorStake", { amount: "0", connectionUrl: "https://n.example", nft: { ...NFT, proofTx: "P".repeat(129) } }),
            "validatorStake nft.proofTx must be a string of 1 to 128 characters",
        ],
        [
            await seatTx("validatorChallenge", { ...CHALLENGE, evidenceTx: "E".repeat(4096) }),
            "validatorChallenge evidenceTx must be a string of 1 to 128 characters",
        ],
        [
            await seatTx("validatorChallenge", { ...CHALLENGE, validator: PEER.toUpperCase() }),
            "validatorChallenge validator must be a lowercase 0x-prefixed 32-byte address",
        ],
        [
            await seatTx("validatorChallenge", { ...CHALLENGE, note: "x" }),
            'validatorChallenge payload carries an unknown field "note"',
        ],
    ]
}

async function wellFormed(): Promise<Transaction[]> {
    return [
        await send(),
        onTheWire(await DemosTransactions.pay(PEER, 3n * OS, demos)),
        await identity("xm"),
        await d402({ to: PEER, amount: "5000000000", memo: "resourceId:r1" }),
        await d402({ to: PEER, amount: 5 }),
        await builtStorage({ data: nested(64), metadata: { m: nested(63) } }),
        await builtStorage({ encoding: "binary", data: "AAAA" }),
        onTheWire(await DemosTransactions.unstake(demos)),
        onTheWire(await DemosTransactions.validatorExit(demos)),
        await seatTx("validatorStake", { amount: "0", connectionUrl: "https://n.example:53550", nft: NFT }),
        await seatTx("validatorStake", { amount: "5000000000", connectionUrl: "https://n.example" }),
        await seatTx("validatorChallenge", CHALLENGE),
    ]
}

describeForkConfig("txShapeBinding")

describe("the shape rules", () => {
    it("refuse each malformed body with its reason", async () => {
        for (const [tx, reason] of await malformed()) {
            expect(txShapeRefusal(tx)).toBe(reason)
        }
    })

    it("take the bodies the SDK builds", async () => {
        for (const tx of await wellFormed()) expect(txShapeRefusal(tx)).toBeNull()
    })

    it("bind every identity method the SDK emits to one context", () => {
        for (const [method, context] of IDENTITY_METHOD_CONTEXT) {
            expect(method.startsWith(`${context}_`)).toBe(true)
        }
    })

    it("refuse a method no identity routine stores", () => {
        const tx = {
            content: {
                type: "identity",
                to: SENDER,
                from: SENDER,
                amount: 0,
                nonce: 8,
                data: ["identity", { context: "xm", method: "points_assign" }],
            },
        }
        expect(txShapeRefusal(tx)).toBe("identity method \"points_assign\" is not accepted")
    })

    it("refuse an identity envelope with extra elements or fields, and a removal naming nothing", () => {
        const idTx = (data: unknown) => ({
            content: { type: "identity", to: SENDER, from: SENDER, amount: 0, nonce: 8, data },
        })
        const env = { context: "ud", method: "ud_identity_remove", payload: { domain: "a.crypto" } }
        expect(txShapeRefusal(idTx(["identity", env]))).toBeNull()
        expect(txShapeRefusal(idTx(["identity", env, "x".repeat(1000)]))).toBe('identity data must be ["identity", payload]')
        expect(txShapeRefusal(idTx(["other", env]))).toBe('identity data must be ["identity", payload]')
        expect(txShapeRefusal(idTx(["identity", { ...env, padding: "x" }]))).toBe(
            'identity payload carries an unknown field "padding"',
        )
        for (const empty of [undefined, null, "", {}, []]) {
            expect(txShapeRefusal(idTx(["identity", { ...env, payload: empty }]))).toBe(
                "ud_identity_remove names no identity to remove",
            )
        }
        expect(
            txShapeRefusal(idTx(["identity", { context: "pqc", method: "pqc_identity_remove", payload: [] }])),
        ).toBe("pqc_identity_remove names no identity to remove")
    })

    it("leave a points award to its own rule", () => {
        const award = {
            content: {
                type: "identity",
                to: SENDER,
                from: SENDER,
                amount: 0,
                nonce: 8,
                data: ["awardPoints", [{ account: PEER, points: 1 }]],
            },
        }
        expect(txShapeRefusal(award)).toBeNull()
    })

    it("take a node-authored body in any shape", () => {
        expect(txShapeRefusal({ content: { type: "l2psBatch", to: { x: 1 } } })).toBeNull()
    })
})

describe("RPC confirm and the identity check", () => {
    it("refuse a malformed body whatever the forks say", async () => {
        for (const guard of [null, 0]) {
            forks(guard)
            for (const [tx, reason] of await malformed()) {
                expect(featureGateRefusal(tx, { l2psOff: false, tlsnOff: false, shapeBound: true })).toBe(reason)
            }
        }
    })

    it("refuse an identity context that is not its method's before any proof is read", async () => {
        forks(null)
        const tx = await identity("humanpassport", "xm_identity_assign", { target_identity: {} })
        expect(await handleIdentityRequest(tx as never, SENDER)).toEqual({
            success: false,
            message: "identity method xm_identity_assign stores under context \"xm\", not \"humanpassport\"",
        })
    })

    it("refuse a cross-chain remove naming a field longer than any link holds", async () => {
        forks(null)
        const remove = (targetAddress: string) =>
            identity("xm", "xm_identity_remove", { chain: "near", subchain: "mainnet", isEVM: false, targetAddress })
        expect(await handleIdentityRequest((await remove("ed25519:" + "2".repeat(80_000))) as never, SENDER)).toEqual({
            success: false,
            message: "targetAddress is longer than 256 characters",
        })
        expect((await handleIdentityRequest((await remove("a".repeat(64))) as never, SENDER)).success).toBe(true)
    })
})

describe("pool admission and the consensus merge", () => {
    it("refuse a malformed body once active", async () => {
        forks(0)
        for (const [tx, reason] of await malformed()) {
            expect(await verifyAdmissionEdits(tx)).toEqual({ ok: false, reason })
        }
    })

    it("admit the bodies the SDK builds", async () => {
        forks(0)
        expect(await verifyAdmissionEdits(await send())).toEqual({ ok: true })
        expect(await verifyAdmissionEdits(await identity("xm"))).toEqual({ ok: true })
    })

    it("refuse nothing for its shape while dormant", async () => {
        forks(null)
        for (const [tx, reason] of await malformed()) {
            expect((await verifyAdmissionEdits(tx)).reason).not.toBe(reason)
        }
    })
})

describe("block apply", () => {
    const block = stubBlockApply(handleGCR)

    it("refuses a malformed body in the pre-pass, next to one the block applies", async () => {
        forks(0)
        const bad = (await malformed()).map(([tx]) => tx)
        expect(await block.refused([...bad, await send()])).toEqual(bad.map(tx => tx.hash))
    })

    it("judges the fork from the tip the block is applied on, not the live tip", async () => {
        forks(101)
        const refusedAt = async (height: number, txs: Transaction[]) =>
            [...(await (handleGCR as any).refuseUnboundEdits(txs, false, height))]
        const [[tx]] = await malformed()
        // Live tip 100: block 101 is applied on tip 100, block 102 on tip 101.
        expect(await refusedAt(101, [tx])).toEqual([])
        expect(await refusedAt(102, [tx])).toEqual([tx.hash])
        // Live tip 101: block 101 is still applied on tip 100.
        chainTip.height = 101
        expect(await refusedAt(101, [tx])).toEqual([])
        // Pool admission judges the live tip, the one the next block is built on.
        expect((await verifyAdmissionEdits(tx)).ok).toBe(false)
    })

    it("keeps the pre-pass as it was while dormant", async () => {
        forks(null)
        const [[tx]] = await malformed()
        expect(await block.refused([tx])).toEqual([])
    })
})
