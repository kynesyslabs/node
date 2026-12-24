/**
 * Each chain WORKER_XM_CHAINS verifies with the libraries under its SDK
 * class gives, in a validator worker, the verdict that SDK class's
 * verifyMessage gives on the main thread: verified or not, or the same
 * error text. Cases per chain: a valid signature, a wrong signature (another
 * key's), a wrong key, malformed signatures and a message that is not
 * well-formed UTF-16. The pool and its worker are the real ones.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test"
import bs58 from "bs58"
import nacl from "tweetnacl"
import { mockXmLocalSdk } from "@/utilities/testSupport/coreMocks"
import { getSharedState } from "@/utilities/sharedState"
import {
    aptosFixture,
    ibcFixture,
    nearFixture,
    tonFixture,
    xrplFixture,
    type ChainFixture,
} from "@/libs/identity/testSupport/xmProofFixtures"
import {
    WORKER_XM_CHAINS,
    verifyXmSignature,
    type XmSignatureCheck,
    type XmSignatureVerdict,
} from "./xmSignature"

mockXmLocalSdk()
const localsdk = (await import("@kynesyslabs/demosdk/xm-localsdk")) as Record<string, any>
const TxValidatorPool = (await import("@/libs/blockchain/validation/txValidatorPool")).default

const MESSAGE = "demos xm proof 0x" + "ab".repeat(32)
const PUBLIC_KEY_CHAINS = ["xrpl", "ton", "ibc", "atom", "near", "aptos"]
/** The SDK class identityManager.ts maps each chain to. */
const SDK_CLASS: Record<string, string> = {
    solana: "SOLANA",
    ton: "TON",
    xrpl: "XRPL",
    ibc: "IBC",
    atom: "IBC",
    near: "NEAR",
    aptos: "APTOS",
}

function solanaFixture(tag = 12): ChainFixture {
    const pair = nacl.sign.keyPair.fromSeed(new Uint8Array(32).fill(tag))
    return {
        chain: "solana",
        subchain: "mainnet",
        isEVM: false,
        targetAddress: bs58.encode(pair.publicKey),
        sign: async m =>
            Buffer.from(nacl.sign.detached(Buffer.from(m, "utf8"), pair.secretKey)).toString("base64"),
    }
}

/** The owner's wallet and another wallet of the same chain. */
const wallets: Record<string, [ChainFixture, ChainFixture]> = {
    solana: [solanaFixture(), solanaFixture(13)],
    ton: [tonFixture(), tonFixture("mainnet", 6)],
    xrpl: [xrplFixture(), xrplFixture()],
    ibc: [await ibcFixture("ibc"), await ibcFixture("ibc", "cosmos", 10)],
    atom: [await ibcFixture(), await ibcFixture("atom", "cosmos", 11)],
    near: [nearFixture(), nearFixture(9)],
    aptos: [aptosFixture(), aptosFixture(5)],
}

/** Signatures no chain's encoding reads as a valid one. */
const MALFORMED_SIGNATURES = ["", "!!", "0x1234", "AAAA", "0OIl", "ff".repeat(64) + "zz"]

function check(own: ChainFixture, signature: string, keyOf = own, signedData = MESSAGE): XmSignatureCheck {
    return {
        chainId: own.chain,
        signedData,
        signature,
        publicKey: keyOf.publicKey,
        targetAddress: keyOf.targetAddress,
    }
}

/** What the SDK class gives on this thread, as the worker reports it. */
async function sdkVerdict(c: XmSignatureCheck): Promise<XmSignatureVerdict> {
    const keyOrAddress = PUBLIC_KEY_CHAINS.includes(c.chainId) ? c.publicKey : c.targetAddress
    try {
        const chain = await localsdk[SDK_CLASS[c.chainId]].create(null)
        return { verified: Boolean(await chain.verifyMessage(c.signedData, c.signature, keyOrAddress)) }
    } catch (error) {
        return { error: String(error) }
    }
}

describe("xm signature checks in a worker against the SDK classes", () => {
    const pool = TxValidatorPool.getInstance()
    let savedIdentity: unknown

    beforeAll(async () => {
        savedIdentity = getSharedState.identity
        getSharedState.identity = { masterSeed: new Uint8Array(128).fill(7) } as never
        await pool.start(1)
    })

    afterAll(async () => {
        await pool.stop()
        getSharedState.identity = savedIdentity as never
    })

    it("moves the chains the SDK verifies with libraries the node depends on, and not egld", () => {
        expect(Object.keys(WORKER_XM_CHAINS).sort()).toEqual(
            ["aptos", "atom", "btc", "evm", "ibc", "near", "solana", "ton", "xrpl"],
        )
    })

    for (const chain of Object.keys(wallets)) {
        it(`gives the SDK class's verdict for ${chain}`, async () => {
            const [own, other] = wallets[chain]
            const good = await own.sign(MESSAGE)
            const cases: Array<[string, XmSignatureCheck]> = [
                ["valid", check(own, good)],
                ["wrong signature", check(own, await other.sign(MESSAGE))],
                ["wrong key", check(own, good, other)],
                ["valid, lone surrogate in the message", check(own, await own.sign("\ud800"), own, "\ud800")],
                ...MALFORMED_SIGNATURES.map(s => [`malformed signature ${JSON.stringify(s)}`, check(own, s)] as [string, XmSignatureCheck]),
            ]
            for (const [label, c] of cases) {
                const expected = await sdkVerdict(c)
                const inWorker = await pool.verifyXmSignatureUnlessBusy(c)
                expect({ label, verdict: inWorker }).toEqual({ label, verdict: expected })
            }
            // The cases reach both outcomes
            expect(await sdkVerdict(cases[0][1])).toEqual({ verified: true })
            expect(await sdkVerdict(cases[1][1])).toEqual({ verified: false })
            expect(await sdkVerdict(cases[2][1])).toEqual({ verified: false })
        }, 60_000)
    }

    it("finds no verifier under a prototype key, in the worker or here", async () => {
        for (const chainId of ["__proto__", "toString", "constructor"]) {
            const c = { ...check(wallets.near[0], "AAAA"), chainId }
            expect(await pool.verifyXmSignatureUnlessBusy(c)).toEqual({
                error: `Error: no ${chainId} verifier`,
            })
            await expect(verifyXmSignature(c)).rejects.toThrow(`no ${chainId} verifier`)
        }
    })

    it("returns false for non-string proof fields without decoding them", async () => {
        const arrayLike = { length: 1e8 } as unknown as string
        const ton = wallets.ton[0]
        const start = performance.now()
        for (const c of [
            { ...check(ton, arrayLike) },
            { ...check(ton, "AAAA"), signedData: arrayLike },
            { ...check(ton, "AAAA"), publicKey: arrayLike },
            { ...check(wallets.solana[0], "AAAA"), targetAddress: arrayLike },
        ]) {
            expect(await verifyXmSignature(c)).toBe(false)
            expect(await pool.verifyXmSignatureUnlessBusy(c)).toEqual({ verified: false })
        }
        expect(performance.now() - start).toBeLessThan(500)
    })
})
