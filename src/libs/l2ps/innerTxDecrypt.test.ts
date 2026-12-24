/**
 * An L2PS inner transaction's signature is judged by the rule L1 applies to
 * the block it would land in. After signatureDomain activates an SDK client
 * signs `demos-tx:v1:<chainId>:<hash>`, which the node must accept on every
 * path that opens an envelope; admission refuses the legacy bare-hash form as
 * L1 does, and a signature for another chain is refused everywhere. Before
 * activation nothing changes. Envelopes are built and signed by the real SDK.
 */

import { afterEach, beforeEach, describe, expect, it, jest } from "bun:test"
import { mockLogger } from "@/utilities/testSupport/coreMocks"

mockLogger()

import type { L2PS } from "@kynesyslabs/demosdk/l2ps"
import type { L2PSTransaction, Transaction } from "@kynesyslabs/demosdk/types"
import { cloneDefaultForkConfig } from "@/forks/forkConfig"
import { getSharedState } from "@/utilities/sharedState"
import { l2psTxSignaturePreimage } from "@/libs/crypto/txSignaturePreimage"
import { validateTxSignature } from "@/libs/blockchain/validation/txValidator"
import { plainSend, sealed, settledTransfer, signer, subnet } from "./__fixtures__/chainSignedTransfer"

const { decryptInnerTx, innerTxSignatureDomain, INNER_TX_NOT_DOMAIN_SIGNED } = await import(
    "./innerTxDecrypt"
)
const { subnetDecryptor } = await import("./historyPayload")
const parallelNetworks = (await import("./parallelNetworks")).default

const CHAIN = 4242
const OTHER_CHAIN = 4243
const UID = "chain_id_subnet"

const saved = {
    forkConfig: getSharedState.forkConfig,
    lastBlockNumber: getSharedState.lastBlockNumber,
    chainId: getSharedState.chainId,
}

/** signatureDomain from `height` (null: never), chain tip at 100. */
function chain(height: number | null, chainId: number | null = CHAIN): void {
    getSharedState.forkConfig = cloneDefaultForkConfig()
    getSharedState.forkConfig.signatureDomain.activationHeight = height
    getSharedState.chainId = chainId
    getSharedState.lastBlockNumber = 100
}

let l2ps: L2PS
const domainSigner = () => signer({ domain: true, chainId: CHAIN })
const legacySigner = () => signer({ domain: false, chainId: CHAIN })
const foreignSigner = () => signer({ domain: true, chainId: OTHER_CHAIN })

/** `inner` signed again by `wallet` for subnet `uid` of chain `chainId` only. */
async function subnetSigned(wallet: any, inner: Transaction, uid = UID, chainId = CHAIN): Promise<Transaction> {
    const message = new TextDecoder().decode(l2psTxSignaturePreimage(inner.hash, chainId, uid))
    const signature = await wallet.signMessage(message, { algorithm: "ed25519" })
    return { ...inner, signature: { type: "ed25519", data: signature.data } } as Transaction
}

beforeEach(async () => {
    l2ps = await subnet(UID)
})

afterEach(() => {
    Object.assign(getSharedState, saved)
})

describe("after signatureDomain activation", () => {
    beforeEach(() => chain(0))

    it("a bare SDK decrypt refuses what an SDK client signs, which is the failure this fixes", async () => {
        const envelope = await sealed(l2ps, await settledTransfer(await domainSigner(), UID))
        await expect(l2ps.decryptTx(envelope)).rejects.toThrow("signature does not verify")
    })

    it.each(["admit", "stored"] as const)("%s opens a domain-signed settlement transfer", async use => {
        const inner = await settledTransfer(await domainSigner(), UID)
        const opened = await decryptInnerTx(l2ps, await sealed(l2ps, inner), use)
        expect(opened.hash).toBe(inner.hash)
        expect(opened.signature).toEqual(inner.signature)
    })

    it.each(["admit", "stored"] as const)("%s opens a domain-signed plain send", async use => {
        const inner = await plainSend(await domainSigner())
        expect((await decryptInnerTx(l2ps, await sealed(l2ps, inner), use)).hash).toBe(inner.hash)
    })

    it("admit refuses a legacy bare-hash signature, as L1 admission does", async () => {
        const envelope = await sealed(l2ps, await settledTransfer(await legacySigner(), UID))
        await expect(decryptInnerTx(l2ps, envelope, "admit")).rejects.toThrow(INNER_TX_NOT_DOMAIN_SIGNED)
        await expect(decryptInnerTx(l2ps, envelope)).rejects.toThrow(INNER_TX_NOT_DOMAIN_SIGNED)
    })

    it("stored still opens a row admitted with a legacy signature before activation", async () => {
        const inner = await settledTransfer(await legacySigner(), UID)
        expect((await decryptInnerTx(l2ps, await sealed(l2ps, inner), "stored")).hash).toBe(inner.hash)
    })

    it.each(["admit", "stored"] as const)("%s refuses a transaction signed for another chain", async use => {
        const envelope = await sealed(l2ps, await settledTransfer(await foreignSigner(), UID, { settlementChainId: CHAIN }))
        await expect(decryptInnerTx(l2ps, envelope, use)).rejects.toThrow("signature does not verify")
    })

    it("judges the block a transaction would land in: activation at the tip plus one already applies", async () => {
        chain(101)
        const envelope = await sealed(l2ps, await settledTransfer(await legacySigner(), UID))
        await expect(decryptInnerTx(l2ps, envelope, "admit")).rejects.toThrow(INNER_TX_NOT_DOMAIN_SIGNED)
        const inner = await settledTransfer(await domainSigner(), UID)
        expect((await decryptInnerTx(l2ps, await sealed(l2ps, inner), "admit")).hash).toBe(inner.hash)
    })

    it("fails closed when genesis declares no chain id", async () => {
        chain(0, null)
        const envelope = await sealed(l2ps, await settledTransfer(await domainSigner(), UID))
        await expect(decryptInnerTx(l2ps, envelope, "stored")).rejects.toThrow("properties.id")
    })
})

describe("an inner transaction signed for its subnet only, after signatureDomain activation", () => {
    beforeEach(() => chain(0))

    // SDK 4.0.24 refuses the subnet form and 4.0.26 accepts it given a chain
    // id; 4.0.26 also refuses the legacy form given one. The node's rule must
    // not move with the pin, so each SDK behaviour is played here.
    const sdkThat = (behaviour: "refuses" | "accepts", inner: Transaction) => ({
        decryptTx: async (): Promise<Transaction> => {
            if (behaviour === "refuses") throw new Error("Decryption failed: Decrypted transaction signature does not verify")
            return structuredClone(inner)
        },
        decryptBytes: l2ps.decryptBytes.bind(l2ps),
    })

    it.each(["refuses", "accepts"] as const)(
        "is opened and recorded as subnet-signed whether the SDK %s it",
        async behaviour => {
            const wallet = await domainSigner()
            const inner = await subnetSigned(wallet, await settledTransfer(wallet, UID))
            const envelope = await sealed(l2ps, inner)
            for (const use of ["admit", "stored"] as const) {
                const opened = await decryptInnerTx(sdkThat(behaviour, inner), envelope, use)
                expect(opened.hash).toBe(inner.hash)
                expect(innerTxSignatureDomain(opened)).toEqual({ active: true, chainId: CHAIN, l2psUid: UID })
            }
        },
    )

    it.each(["refuses", "accepts"] as const)("a legacy row is judged alike whether the SDK %s it", async behaviour => {
        const inner = await settledTransfer(await legacySigner(), UID)
        const envelope = await sealed(l2ps, inner)
        expect((await decryptInnerTx(sdkThat(behaviour, inner), envelope, "stored")).hash).toBe(inner.hash)
        await expect(decryptInnerTx(sdkThat(behaviour, inner), envelope, "admit")).rejects.toThrow(
            INNER_TX_NOT_DOMAIN_SIGNED,
        )
    })

    it("stays closed when the SDK accepts a signature the node's rule does not", async () => {
        const wallet = await domainSigner()
        const inner = await subnetSigned(wallet, await settledTransfer(wallet, UID), "other_subnet")
        const envelope = await sealed(l2ps, inner)
        for (const behaviour of ["accepts", "refuses"] as const) {
            await expect(decryptInnerTx(sdkThat(behaviour, inner), envelope, "stored")).rejects.toThrow(
                "signature does not verify",
            )
        }
    })

    it.each(["admit", "stored"] as const)("%s opens it and reports the subnet domain", async use => {
        const wallet = await domainSigner()
        const inner = await subnetSigned(wallet, await settledTransfer(wallet, UID))
        const opened = await decryptInnerTx(l2ps, await sealed(l2ps, inner), use)
        expect(opened.hash).toBe(inner.hash)
        expect(opened.signature).toEqual(inner.signature)
        expect(innerTxSignatureDomain(opened)).toEqual({ active: true, chainId: CHAIN, l2psUid: UID })
    })

    it("verifies under that domain and under no L1 one", async () => {
        const wallet = await domainSigner()
        const opened = await decryptInnerTx(
            l2ps,
            await sealed(l2ps, await subnetSigned(wallet, await settledTransfer(wallet, UID))),
        )
        expect((await validateTxSignature(opened as any, null, innerTxSignatureDomain(opened)!)).valid).toBe(true)
        for (const domain of [{ active: true, chainId: CHAIN }, { active: false, chainId: 0 }]) {
            expect((await validateTxSignature(opened as any, null, domain)).valid).toBe(false)
        }
    })

    it.each([
        ["another subnet", "other_subnet", CHAIN],
        ["another chain", UID, OTHER_CHAIN],
    ] as const)("is refused when signed for %s", async (_name, uid, chainId) => {
        const wallet = await domainSigner()
        const envelope = await sealed(l2ps, await subnetSigned(wallet, await settledTransfer(wallet, UID), uid, chainId))
        for (const use of ["admit", "stored"] as const) {
            await expect(decryptInnerTx(l2ps, envelope, use)).rejects.toThrow("signature does not verify")
        }
    })

    it("is refused when its content no longer hashes to the signed hash", async () => {
        const wallet = await domainSigner()
        const inner = await subnetSigned(wallet, await settledTransfer(wallet, UID))
        const forged = { ...inner, content: { ...inner.content, amount: 1 } } as Transaction
        await expect(decryptInnerTx(l2ps, await sealed(l2ps, forged))).rejects.toThrow()
    })

    it("leaves an L1-signed transfer judged by the L1 rule", async () => {
        const opened = await decryptInnerTx(l2ps, await sealed(l2ps, await settledTransfer(await domainSigner(), UID)))
        expect(innerTxSignatureDomain(opened)).toBeUndefined()
    })
})

describe("before signatureDomain activation", () => {
    beforeEach(() => chain(null))

    it("refuses an inner transaction signed for its subnet only, as before", async () => {
        const wallet = await legacySigner()
        const envelope = await sealed(l2ps, await subnetSigned(wallet, await settledTransfer(wallet, UID)))
        await expect(decryptInnerTx(l2ps, envelope, "stored")).rejects.toThrow("signature does not verify")
    })

    it.each(["admit", "stored"] as const)(
        "%s opens a legacy-signed transfer itself, without the SDK's pure-JS verify",
        async use => {
            const inner = await settledTransfer(await legacySigner(), UID)
            const envelope = await sealed(l2ps, inner)
            const spy = jest.spyOn(l2ps, "decryptTx")
            try {
                expect((await decryptInnerTx(l2ps, envelope, use)).hash).toBe(inner.hash)
                expect(spy).not.toHaveBeenCalled()
            } finally {
                spy.mockRestore()
            }
        },
    )

    it.each(["admit", "stored"] as const)("%s refuses a domain-signed transfer, as L1 does before activation", async use => {
        const envelope = await sealed(l2ps, await settledTransfer(await domainSigner(), UID))
        await expect(decryptInnerTx(l2ps, envelope, use)).rejects.toThrow("signature does not verify")
    })

    it("activation scheduled two blocks ahead does not apply yet", async () => {
        chain(102)
        const inner = await settledTransfer(await legacySigner(), UID)
        expect((await decryptInnerTx(l2ps, await sealed(l2ps, inner), "admit")).hash).toBe(inner.hash)
    })
})

describe("the paths that open an envelope through ParallelNetworks", () => {
    const networks = parallelNetworks.getInstance() as any
    const original = { getL2PS: networks.getL2PS, loadL2PS: networks.loadL2PS }
    beforeEach(() => {
        chain(0)
        networks.getL2PS = async () => l2ps
        networks.loadL2PS = async () => l2ps
    })
    afterEach(() => Object.assign(networks, original))

    it("decryptTransaction opens a domain-signed transfer and refuses a legacy one", async () => {
        const inner = await settledTransfer(await domainSigner(), UID)
        expect((await networks.decryptTransaction(UID, await sealed(l2ps, inner))).hash).toBe(inner.hash)
        const legacy = await sealed(l2ps, await settledTransfer(await legacySigner(), UID))
        await expect(networks.decryptTransaction(UID, legacy)).rejects.toThrow(INNER_TX_NOT_DOMAIN_SIGNED)
    })

    it("history opens domain-signed and legacy rows, and refuses another chain's", async () => {
        const decrypt = await subnetDecryptor(UID)
        const inner = await settledTransfer(await domainSigner(), UID)
        expect((await decrypt(await sealed(l2ps, inner)))?.hash).toBe(inner.hash)
        const legacy = await settledTransfer(await legacySigner(), UID)
        expect((await decrypt(await sealed(l2ps, legacy)))?.hash).toBe(legacy.hash)
        const foreign = await sealed(l2ps, await settledTransfer(await foreignSigner(), UID, { settlementChainId: CHAIN }))
        await expect(decrypt(foreign)).rejects.toThrow("signature does not verify")
    })
})

describe("the inner signature check of an opened envelope", () => {
    beforeEach(() => chain(0))

    it("never reaches the library's pure-JS ed25519 verify, valid or not", async () => {
        const { Cryptography } = await import(
            "../../../node_modules/@kynesyslabs/demosdk/build/encryption/Cryptography.js"
        )
        const spy = jest.spyOn(Cryptography, "verify")
        try {
            const wallet = await domainSigner()
            const good = await settledTransfer(wallet, UID)
            const bad = { ...good, signature: { ...good.signature, data: "11".repeat(64) } } as Transaction
            for (const use of ["admit", "stored"] as const) {
                expect((await decryptInnerTx(l2ps, await sealed(l2ps, good), use)).hash).toBe(good.hash)
                await expect(decryptInnerTx(l2ps, await sealed(l2ps, bad), use)).rejects.toThrow(
                    "signature does not verify",
                )
            }
            expect(spy).not.toHaveBeenCalled()
        } finally {
            spy.mockRestore()
        }
    })

    /** `inner`'s envelope with `plaintext` sealed in place of the inner transaction's JSON. */
    async function resealed(inner: Transaction, plaintext: string): Promise<L2PSTransaction> {
        const envelope = structuredClone(await sealed(l2ps, inner))
        const bytes = await l2ps.encryptBytes(new TextEncoder().encode(plaintext))
        Object.assign((envelope.content.data as any)[1], {
            encrypted_data: bytes.ciphertext,
            tag: bytes.tag,
            nonce: bytes.nonce,
        })
        return envelope
    }

    it("refuses a sealed envelope it cannot open itself, never handing it to the library", async () => {
        const inner = await settledTransfer(await domainSigner(), UID)
        const deep = JSON.stringify(inner).replace(/\}$/, `,"x":${"[".repeat(5000)}${"]".repeat(5000)}}`)
        const spy = jest.spyOn(l2ps, "decryptTx")
        try {
            for (const plaintext of [deep, `\uFEFF${JSON.stringify(inner)}`]) {
                for (const use of ["admit", "stored"] as const) {
                    await expect(decryptInnerTx(l2ps, await resealed(inner, plaintext), use)).rejects.toThrow(
                        "Decryption failed",
                    )
                }
            }
            expect(spy).not.toHaveBeenCalled()
        } finally {
            spy.mockRestore()
        }
    })

    it("opens the same plaintext resealed, so the refusals above are the plaintext's", async () => {
        const inner = await settledTransfer(await domainSigner(), UID)
        const opened = await decryptInnerTx(l2ps, await resealed(inner, JSON.stringify(inner)), "admit")
        expect(opened.hash).toBe(inner.hash)
    })

    it("throws a full verify pool, which no caller may take as a refusal", async () => {
        const { default: TxValidatorPool } = await import("@/libs/blockchain/validation/txValidatorPool")
        const { PoolBusyError } = await import("@/libs/blockchain/validation/txValidatorPool.errors")
        const pool = TxValidatorPool.getInstance() as any
        const running = jest.spyOn(pool, "isRunning").mockReturnValue(true)
        const busy = jest.spyOn(pool, "verifyUnlessBusy").mockRejectedValue(new PoolBusyError())
        try {
            const inner = await settledTransfer(await domainSigner(), UID)
            const envelope = await sealed(l2ps, { ...inner, signature: { ...inner.signature, type: "falcon" } } as Transaction)
            for (let i = 0; i < 2; i++) {
                await expect(decryptInnerTx(l2ps, envelope, "admit")).rejects.toBeInstanceOf(PoolBusyError)
            }
        } finally {
            running.mockRestore()
            busy.mockRestore()
        }
    })

    it("throws a verify worker that does not answer as busy, never as a refusal", async () => {
        const { default: TxValidatorPool } = await import("@/libs/blockchain/validation/txValidatorPool")
        const { PoolBusyError } = await import("@/libs/blockchain/validation/txValidatorPool.errors")
        const pool = TxValidatorPool.getInstance() as any
        const running = jest.spyOn(pool, "isRunning").mockReturnValue(true)
        const timedOut = jest
            .spyOn(pool, "verifyUnlessBusy")
            .mockRejectedValue(new Error("validator request x timed out after 30000ms"))
        try {
            const inner = await settledTransfer(await domainSigner(), UID)
            const envelope = await sealed(l2ps, { ...inner, signature: { ...inner.signature, type: "falcon" } } as Transaction)
            for (let i = 0; i < 2; i++) {
                await expect(decryptInnerTx(l2ps, envelope, "admit")).rejects.toBeInstanceOf(PoolBusyError)
            }
            expect(timedOut).toHaveBeenCalledTimes(2)
        } finally {
            running.mockRestore()
            timedOut.mockRestore()
        }
    })

    it("opens nothing whose outer shape is not an envelope", async () => {
        const envelope = structuredClone(await sealed(l2ps, await settledTransfer(await domainSigner(), UID)))
        ;(envelope.content.data as any)[0] = "somethingElse"
        const opening = jest.spyOn(l2ps, "decryptBytes")
        try {
            for (const use of ["admit", "stored"] as const) {
                await expect(decryptInnerTx(l2ps, envelope, use)).rejects.toThrow()
            }
            expect(opening).not.toHaveBeenCalled()
        } finally {
            opening.mockRestore()
        }
    })

    it("admit refuses an envelope sealed without a per-call nonce before any decryption", async () => {
        const wallet = await domainSigner()
        const envelope = structuredClone(await sealed(l2ps, await settledTransfer(wallet, UID)))
        delete (envelope.content.data as any)[1].nonce
        const spy = jest.spyOn(l2ps, "decryptTx")
        try {
            await expect(decryptInnerTx(l2ps, envelope, "admit")).rejects.toThrow("without a per-call nonce")
            expect(spy).not.toHaveBeenCalled()
        } finally {
            spy.mockRestore()
        }
    })
})
