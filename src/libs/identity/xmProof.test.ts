import { describe, it, expect, spyOn } from "bun:test"
import bs58 from "bs58"
import { WalletContractV4, WalletContractV5R1 } from "@ton/ton"
import {
    XM_PROOF_MAX_AGE_MS,
    canonicalWalletAddress,
    nearKeyBytes,
    checkAddressDerivedFromKey,
    checkXmDisplayAddress,
    checkXmSignedData,
    xmBoundProofMessage,
    XM_FIELD_MAX,
    xmFieldLengthRefusal,
} from "./xmProof"
import {
    aptosFixture,
    ibcFixture,
    nearFixture,
    tonFixture,
    xrplFixture,
    type ChainFixture,
} from "./testSupport/xmProofFixtures"
import { NEAR_RPC_DEFAULTS, nearRpcUrl } from "./nearAccessKey"

const SENDER = "0x" + "AB".repeat(32)
const NOW = 1_800_000_000_000

describe("xmBoundProofMessage", () => {
    it("names chain, address, sender and issuance", () => {
        expect(
            xmBoundProofMessage("xrpl", "rAbC", SENDER, NOW),
        ).toBe(`demos-xm:v1:xrpl:rAbC:${SENDER.toLowerCase()}:${NOW}`)
    })

    it("folds the case of evm and aptos addresses only", () => {
        expect(xmBoundProofMessage("evm", "0xAbC", SENDER, 1)).toContain(
            ":0xabc:",
        )
        expect(xmBoundProofMessage("aptos", "0xAbC", SENDER, 1)).toContain(
            ":0xabc:",
        )
        expect(xmBoundProofMessage("solana", "AbC", SENDER, 1)).toContain(
            ":AbC:",
        )
    })
})

describe("checkXmSignedData", () => {
    const base = {
        chain: "solana",
        targetAddress: "So1anaAddressXyz",
        sender: SENDER,
        now: NOW,
    }
    const signed = (issuedAt: number) =>
        xmBoundProofMessage(base.chain, base.targetAddress, SENDER, issuedAt)

    it("accepts the canonical message issued just now", () => {
        expect(checkXmSignedData({ ...base, signedData: signed(NOW - 1000) }))
            .toEqual({ ok: true })
    })

    it("refuses the legacy text (the sender's own address)", () => {
        const r = checkXmSignedData({ ...base, signedData: SENDER })
        expect(r.ok).toBe(false)
    })

    it("refuses an old signature by the wallet, such as a login message", () => {
        const r = checkXmSignedData({
            ...base,
            signedData: "Sign in to example.org\nnonce: 12345",
        })
        expect(r.ok).toBe(false)
    })

    it("refuses a proof older than the window", () => {
        const r = checkXmSignedData({
            ...base,
            signedData: signed(NOW - XM_PROOF_MAX_AGE_MS - 1),
        })
        expect(r).toEqual({
            ok: false,
            message: "xm proof is too old, sign a new one",
        })
    })

    it("accepts a proof right at the window edge", () => {
        expect(
            checkXmSignedData({
                ...base,
                signedData: signed(NOW - XM_PROOF_MAX_AGE_MS),
            }).ok,
        ).toBe(true)
    })

    it("refuses a proof issued in the future", () => {
        expect(
            checkXmSignedData({ ...base, signedData: signed(NOW + 5 * 60_000) })
                .ok,
        ).toBe(false)
    })

    it("refuses a proof made for another Demos account", () => {
        const other = xmBoundProofMessage(
            base.chain,
            base.targetAddress,
            "0x" + "cd".repeat(32),
            NOW,
        )
        expect(checkXmSignedData({ ...base, signedData: other }).ok).toBe(false)
    })

    it("refuses a proof made for another address or chain", () => {
        const otherAddress = xmBoundProofMessage(base.chain, "Other", SENDER, NOW)
        const otherChain = xmBoundProofMessage("evm", base.targetAddress, SENDER, NOW)
        expect(checkXmSignedData({ ...base, signedData: otherAddress }).ok).toBe(false)
        expect(checkXmSignedData({ ...base, signedData: otherChain }).ok).toBe(false)
    })

    it("refuses a non-numeric issuedAt", () => {
        const text = `demos-xm:v1:solana:${base.targetAddress}:${SENDER.toLowerCase()}:soon`
        expect(checkXmSignedData({ ...base, signedData: text }).ok).toBe(false)
    })
})

describe("checkXmDisplayAddress", () => {
    it("accepts an absent displayAddress", () => {
        expect(checkXmDisplayAddress("evm", "0xabc", undefined).ok).toBe(true)
        expect(checkXmDisplayAddress("evm", "0xabc", null).ok).toBe(true)
    })

    it("accepts the same address, ignoring case on evm", () => {
        expect(checkXmDisplayAddress("evm", "0xabc", "0xABC").ok).toBe(true)
    })

    it("refuses a different address", () => {
        expect(checkXmDisplayAddress("evm", "0xabc", "0xdef").ok).toBe(false)
    })

    it("is case-sensitive where the address format is", () => {
        expect(checkXmDisplayAddress("solana", "AbC", "abc").ok).toBe(false)
        expect(checkXmDisplayAddress("xrpl", "rAbC", "rabc").ok).toBe(false)
    })

    it("refuses an empty string as a different address", () => {
        expect(checkXmDisplayAddress("evm", "0xabc", "").ok).toBe(false)
    })
})

describe("checkAddressDerivedFromKey", () => {
    async function cases(): Promise<ChainFixture[]> {
        return [
            xrplFixture("ed25519"),
            xrplFixture("ecdsa-secp256k1"),
            tonFixture(),
            tonFixture("testnet"),
            await ibcFixture("atom", "cosmos"),
            await ibcFixture("ibc", "osmo"),
            nearFixture(),
            aptosFixture(),
        ]
    }

    it("accepts the address that the key controls, on every chain", async () => {
        for (const f of await cases()) {
            const r = checkAddressDerivedFromKey({
                chain: f.chain,
                subchain: f.subchain,
                publicKey: f.publicKey,
                targetAddress: f.targetAddress,
            })
            expect({ chain: f.chain, r }).toEqual({ chain: f.chain, r: { ok: true } })
        }
    })

    it("refuses another account's address for a key the signer owns", async () => {
        const victim: Record<string, ChainFixture> = {
            xrpl: xrplFixture("ed25519"),
            ton: tonFixture(),
            atom: await ibcFixture("atom", "cosmos", 21),
            ibc: await ibcFixture("ibc", "osmo", 22),
            near: nearFixture(),
            aptos: aptosFixture(),
        }
        const attackers: ChainFixture[] = [
            xrplFixture("ed25519"),
            { ...tonFixture(), ...{ publicKey: "07".repeat(32) } },
            await ibcFixture("atom", "cosmos", 31),
            await ibcFixture("ibc", "osmo", 32),
            { ...nearFixture(), publicKey: `ed25519:${bs58.encode(new Uint8Array(32).fill(8))}` },
            { ...aptosFixture(), publicKey: "0x" + "09".repeat(32) },
        ]
        for (const attacker of attackers) {
            const r = checkAddressDerivedFromKey({
                chain: attacker.chain,
                subchain: "mainnet",
                publicKey: attacker.publicKey,
                targetAddress: victim[attacker.chain].targetAddress,
            })
            expect({ chain: attacker.chain, ok: r.ok }).toEqual({
                chain: attacker.chain,
                ok: false,
            })
        }
    })

    it("refuses a missing or malformed key", () => {
        for (const chain of ["xrpl", "ton", "atom", "ibc", "near", "aptos"]) {
            expect(
                checkAddressDerivedFromKey({ chain, publicKey: undefined, targetAddress: "x" }).ok,
            ).toBe(false)
            expect(
                checkAddressDerivedFromKey({ chain, publicKey: "zz", targetAddress: "x" }).ok,
            ).toBe(false)
        }
    })

    it("derives the same TON wallet addresses as @ton/ton for v4r2 and v5r1", () => {
        for (let i = 1; i <= 8; i++) {
            const key = Buffer.alloc(32, i * 29)
            const v4 = WalletContractV4.create({ publicKey: key, workchain: 0 })
            const forms = (a: { toString: (o?: any) => string; toRawString: () => string }) => [
                a.toRawString(),
                a.toString(),
                a.toString({ urlSafe: true, bounceable: false }),
            ]
            for (const [subchain, networkGlobalId] of [
                ["mainnet", -239],
                ["testnet", -3],
            ] as const) {
                const v5 = WalletContractV5R1.create({
                    publicKey: key,
                    workchain: 0,
                    walletId: { networkGlobalId },
                })
                for (const target of [...forms(v4.address), ...forms(v5.address)]) {
                    expect(
                        checkAddressDerivedFromKey({
                            chain: "ton",
                            subchain,
                            publicKey: key.toString("hex"),
                            targetAddress: target,
                        }).ok,
                    ).toBe(true)
                }
            }
            const mainnetV5 = WalletContractV5R1.create({
                publicKey: key,
                workchain: 0,
                walletId: { networkGlobalId: -239 },
            })
            expect(
                checkAddressDerivedFromKey({
                    chain: "ton",
                    subchain: "testnet",
                    publicKey: key.toString("hex"),
                    targetAddress: mainnetV5.address.toString(),
                }).ok,
            ).toBe(false)
        }
    })

    it("refuses a NEAR named account, which a key cannot prove offline", () => {
        const f = nearFixture()
        const r = checkAddressDerivedFromKey({
            chain: "near",
            publicKey: f.publicKey,
            targetAddress: "alice.near",
        })
        expect(r.ok).toBe(false)
        expect((r as { message: string }).message).toContain("named accounts")
    })

    it("accepts a NEAR account given as the key string itself", () => {
        const f = nearFixture()
        expect(
            checkAddressDerivedFromKey({
                chain: "near",
                publicKey: f.publicKey,
                targetAddress: f.publicKey,
            }).ok,
        ).toBe(true)
    })

    it("refuses chains that have no key-bound proof here", () => {
        expect(
            checkAddressDerivedFromKey({ chain: "tron", publicKey: "00", targetAddress: "x" }).ok,
        ).toBe(false)
    })
})

describe("canonicalWalletAddress", () => {
    it("refuses what does not parse for the chain", () => {
        for (const [chain, address] of [
            ["ton", "EQ-not-an-address"],
            ["aptos", "0x" + "g".repeat(64)],
            ["atom", "cosmos1notbech32"],
            ["near", "Alice.near"],
            ["near", "a"],
            ["near", "ed25519:" + bs58.encode(new Uint8Array(31))],
            ["evm", "0x1234"],
            ["solana", "   "],
        ]) {
            expect({ chain, address, c: canonicalWalletAddress(chain, address) }).toEqual({
                chain,
                address,
                c: null,
            })
        }
    })

    it("keeps case-sensitive addresses as written, trimmed", () => {
        expect(canonicalWalletAddress("xrpl", " rAbC ")).toBe("rAbC")
        expect(canonicalWalletAddress("solana", "AbC")).toBe("AbC")
        expect(canonicalWalletAddress("near", "alice.near")).toBe("alice.near")
    })
})

describe("a NEAR key longer than any ed25519 key", () => {
    it("is refused before the quadratic base58 decode, with the result a decode gave", () => {
        const decode = spyOn(bs58, "decode")
        try {
            const long = "ed25519:" + "2".repeat(80_000)
            expect(canonicalWalletAddress("near", long)).toBeNull()
            expect(nearKeyBytes(long)).toBeNull()
            expect(decode).not.toHaveBeenCalled()
            // 32 zero bytes spell 32 "1"s; any 32-byte key fits in 44.
            expect(nearKeyBytes("ed25519:" + bs58.encode(new Uint8Array(32)))?.length).toBe(32)
            expect(nearKeyBytes("ed25519:" + bs58.encode(new Uint8Array(32).fill(255)))?.length).toBe(32)
        } finally {
            decode.mockRestore()
        }
    })
})

describe("NEAR RPC endpoint", () => {
    it("uses the fixed endpoint per network unless the operator overrides it", () => {
        const saved = process.env.NEAR_RPC_MAINNET_URL
        try {
            delete process.env.NEAR_RPC_MAINNET_URL
            expect(nearRpcUrl("mainnet")).toBe(NEAR_RPC_DEFAULTS.mainnet)
            process.env.NEAR_RPC_MAINNET_URL = "https://near.example.org"
            expect(nearRpcUrl("mainnet")).toBe("https://near.example.org")
            expect(nearRpcUrl("testnet")).toBe(NEAR_RPC_DEFAULTS.testnet)
        } finally {
            if (saved === undefined) delete process.env.NEAR_RPC_MAINNET_URL
            else process.env.NEAR_RPC_MAINNET_URL = saved
        }
    })
})

describe("xmFieldLengthRefusal", () => {
    const proof = () => ({
        chain: "solana",
        subchain: "mainnet",
        targetAddress: "4Nd1mBQtrMJVYVfKf2PJy9NZUZdTAsp7D4xWLs4gDB4T",
        publicKey: "4Nd1mBQtrMJVYVfKf2PJy9NZUZdTAsp7D4xWLs4gDB4T",
        signature: "5".repeat(88),
        signedData: `demos-xm:v1:solana:x:${SENDER.toLowerCase()}:${NOW}`,
    })

    it("refuses each field one character past its bound", () => {
        for (const [field, max] of Object.entries(XM_FIELD_MAX)) {
            const target: Record<string, unknown> = proof()
            target[field] = "1".repeat(max + 1)
            expect(xmFieldLengthRefusal(target)).toBe(`${field} is longer than ${max} characters`)
            target[field] = "1".repeat(max)
            expect(xmFieldLengthRefusal(target)).toBeNull()
        }
    })

    it("measures a non-string field as JSON", () => {
        const target: Record<string, unknown> = proof()
        target.signature = { data: Array(600).fill(255) }
        expect(xmFieldLengthRefusal(target)).toBe(`signature is longer than ${XM_FIELD_MAX.signature} characters`)
    })

    it("takes a real proof and refuses a target that is not an object", () => {
        expect(xmFieldLengthRefusal(proof())).toBeNull()
        expect(xmFieldLengthRefusal(undefined)).toBe("target_identity is not an object")
        expect(xmFieldLengthRefusal("x")).toBe("target_identity is not an object")
    })

    it("refuses a long base58 field in time", () => {
        const target: Record<string, unknown> = proof()
        target.publicKey = "z".repeat(1_000_000)
        const start = performance.now()
        expect(xmFieldLengthRefusal(target)).not.toBeNull()
        expect(performance.now() - start).toBeLessThan(50)
    })
})
