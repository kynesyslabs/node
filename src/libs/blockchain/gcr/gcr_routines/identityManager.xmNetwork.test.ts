/**
 * Cross-chain identity links are checked by chain name against the configured
 * network lists (`chainIds.eth`, `chainProviders`, and allowed Cosmos Bech32
 * prefixes), independent of the client's `isEVM` flag.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, spyOn } from "bun:test"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { mockDatasource, mockLogger, mockXmLocalSdk } from "@/utilities/testSupport/coreMocks"
import { cloneDefaultForkConfig, type ForkConfigByName } from "@/forks/forkConfig"
import { genesisScheduleProblems } from "@/libs/blockchain/genesis/genesisPin"
import { getSharedState } from "@/utilities/sharedState"
import {
    evmFixture,
    ibcFixture,
    tonFixture,
    xrplFixture,
    type ChainFixture,
} from "@/libs/identity/testSupport/xmProofFixtures"
import { xmNetworkRefusal } from "@/libs/identity/xmProof"

mockDatasource({
    findOne: async () => null,
    findOneBy: async () => null,
})
mockLogger()
mockXmLocalSdk()

const IdentityManager = (await import("./identityManager")).default
const TxValidatorPool = (await import("@/libs/blockchain/validation/txValidatorPool")).default

// Worker-verified chains (EVM, Cosmos) need the pool running.
let savedIdentity: unknown
beforeAll(async () => {
    savedIdentity = getSharedState.identity
    getSharedState.identity = { masterSeed: new Uint8Array(128).fill(7) } as never
    await TxValidatorPool.getInstance().start(1)
})
afterAll(async () => {
    await TxValidatorPool.getInstance().stop()
    getSharedState.identity = savedIdentity as never
})

const SENDER = "0x" + "ab".repeat(32)

type Overrides = {
    chain?: string
    subchain?: string
    chainId?: unknown
    isEVM?: boolean
    targetAddress?: string
    displayAddress?: string
}

async function payloadFor(f: ChainFixture, o: Overrides = {}) {
    const targetAddress = o.targetAddress ?? f.targetAddress
    return {
        method: "identity_assign_from_signature",
        target_identity: {
            chain: o.chain ?? f.chain,
            subchain: o.subchain ?? f.subchain,
            chainId: "chainId" in o ? o.chainId : f.chain === "evm" ? 1 : undefined,
            isEVM: o.isEVM ?? f.isEVM,
            targetAddress,
            signedData: SENDER,
            signature: await f.sign(SENDER),
            publicKey: f.publicKey,
            displayAddress: o.displayAddress,
        },
    } as any
}

describe("IdentityManager xm network allow-list", () => {
    let savedForks: ForkConfigByName
    let savedTip: number
    let getIdsSpy: ReturnType<typeof spyOn>

    beforeEach(() => {
        savedForks = getSharedState.forkConfig
        savedTip = getSharedState.lastBlockNumber
        getSharedState.forkConfig = cloneDefaultForkConfig()
        getSharedState.lastBlockNumber = 100
        getIdsSpy = spyOn(IdentityManager, "getIdentities").mockResolvedValue({})
    })

    afterEach(() => {
        getIdsSpy.mockRestore()
        getSharedState.forkConfig = savedForks
        getSharedState.lastBlockNumber = savedTip
    })

    it("refuses an EVM link naming an unlisted subchain regardless of isEVM", async () => {
        const evm = evmFixture()
        const lowerAddr = evm.targetAddress.toLowerCase()

        for (const [isEVM, chainId] of [
            [false, undefined],
            [false, 1],
            [true, 1],
            [true, 999999],
        ] as const) {
            const payload = await payloadFor(evm, {
                subchain: "invented-evm-1",
                isEVM,
                chainId,
                targetAddress: lowerAddr,
            })
            const filtered = await IdentityManager.filterConnections(SENDER, payload)
            expect(filtered.success).toBe(false)

            const verified = await IdentityManager.verifyPayload(payload, SENDER)
            expect(verified.success).toBe(false)
        }
    })

    it("refuses EVM links with missing chainId, mismatched chainId or an unlisted network even when isEVM is false", async () => {
        const evm = evmFixture()
        const lowerAddr = evm.targetAddress.toLowerCase()

        const missingId = await payloadFor(evm, { isEVM: false, chainId: undefined, targetAddress: lowerAddr })
        expect((await IdentityManager.filterConnections(SENDER, missingId)).success).toBe(false)
        expect((await IdentityManager.verifyPayload(missingId, SENDER)).success).toBe(false)

        const mismatched = await payloadFor(evm, { subchain: "mainnet", chainId: 137, isEVM: false, targetAddress: lowerAddr })
        expect((await IdentityManager.filterConnections(SENDER, mismatched)).success).toBe(false)

        const invented = await payloadFor(evm, { subchain: "inventedNet", chainId: 999, isEVM: false, targetAddress: lowerAddr })
        expect((await IdentityManager.filterConnections(SENDER, invented)).success).toBe(false)

        const protoKey = await payloadFor(evm, { subchain: "toString", chainId: 1, isEVM: true, targetAddress: lowerAddr })
        expect((await IdentityManager.filterConnections(SENDER, protoKey)).success).toBe(false)
    })

    it("reports an absent EVM chainId as not provided and a supplied non-integer chainId as invalid", async () => {
        const evm = evmFixture()
        const lowerAddr = evm.targetAddress.toLowerCase()
        const notProvided = "Failed: EVM chainId not provided"
        const invalid =
            "Failed: EVM chainId must be a positive safe integer. Transaction not applied."

        for (const chainId of [undefined, null]) {
            const payload = await payloadFor(evm, { chainId, isEVM: true, targetAddress: lowerAddr })
            const filtered = await IdentityManager.filterConnections(SENDER, payload)
            expect(filtered.success).toBe(false)
            expect(filtered.message).toBe(notProvided)
        }

        const stringId = await payloadFor(evm, { chainId: "1", isEVM: true, targetAddress: lowerAddr })
        const filtered = await IdentityManager.filterConnections(SENDER, stringId)
        expect(filtered.success).toBe(false)
        expect(filtered.message).toBe(invalid)
        expect((await IdentityManager.verifyPayload(stringId, SENDER)).success).toBe(false)

        for (const chainId of ["1", 0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, Number.NaN, true]) {
            expect(xmNetworkRefusal({ ...stringId.target_identity, chainId })).toBe(invalid)
        }
    })

    it("accepts listed EVM networks, testnets included", async () => {
        const evm = evmFixture()
        for (const [subchain, chainId] of [
            ["sepolia", 11155111],
            ["holesky", 17000],
            ["mainnet", 1],
            ["arbitrumOne", 42161],
            ["arbitrumNova", 42170],
            ["base", 8453],
            ["polygon", 137],
        ] as const) {
            const payload = await payloadFor(evm, { subchain, chainId, isEVM: true })
            const filtered = await IdentityManager.filterConnections(SENDER, payload)
            expect({ subchain, ok: filtered.success }).toEqual({ subchain, ok: true })
            const verified = await IdentityManager.verifyPayload(payload, SENDER)
            expect({ subchain, ok: verified.success }).toEqual({ subchain, ok: true })
        }
    })

    it("refuses Cosmos and IBC links with unlisted Bech32 prefixes", async () => {
        const badAtom = await ibcFixture("atom", "invented")
        const badAtomWrongKnown = await ibcFixture("atom", "osmo")
        const badIbc = await ibcFixture("ibc", "invented")

        for (const f of [badAtom, badAtomWrongKnown, badIbc]) {
            const payload = await payloadFor(f)
            const filtered = await IdentityManager.filterConnections(SENDER, payload)
            expect({ chain: f.chain, addr: f.targetAddress, ok: filtered.success }).toEqual({
                chain: f.chain,
                addr: f.targetAddress,
                ok: false,
            })
            const verified = await IdentityManager.verifyPayload(payload, SENDER)
            expect(verified.success).toBe(false)
        }
    })

    it("accepts configured Cosmos and IBC prefixes and non-EVM networks", async () => {
        const valid = [
            await ibcFixture("atom", "cosmos"),
            await ibcFixture("ibc", "osmo"),
            await ibcFixture("ibc", "stars"),
            await ibcFixture("ibc", "cosmos"),
            tonFixture("mainnet"),
            tonFixture("testnet"),
            xrplFixture(),
        ]
        for (const f of valid) {
            const payload = await payloadFor(f)
            const filtered = await IdentityManager.filterConnections(SENDER, payload)
            expect({ chain: f.chain, subchain: f.subchain, ok: filtered.success }).toEqual({
                chain: f.chain,
                subchain: f.subchain,
                ok: true,
            })
            const verified = await IdentityManager.verifyPayload(payload, SENDER)
            expect({ chain: f.chain, subchain: f.subchain, ok: verified.success }).toEqual({
                chain: f.chain,
                subchain: f.subchain,
                ok: true,
            })
        }
    })

    it("refuses unlisted subchains on non-EVM chains and unsupported chains", async () => {
        const badTon = await payloadFor(tonFixture("mainnet"), { subchain: "invented" })
        expect((await IdentityManager.filterConnections(SENDER, badTon)).success).toBe(false)

        const badChain = await payloadFor(xrplFixture(), { chain: "invented", subchain: "mainnet" })
        expect((await IdentityManager.filterConnections(SENDER, badChain)).success).toBe(false)
    })

    // A refusal must never coerce caller input: `String({"toString":1})` throws
    // a TypeError.
    it("refuses a {toString:1} object in any target field with a refusal string, without throwing", async () => {
        const hostile = JSON.parse('{"toString":1}')
        const evm = (await payloadFor(evmFixture())).target_identity
        const atom = (await payloadFor(await ibcFixture("atom", "cosmos"))).target_identity
        expect(xmNetworkRefusal(evm)).toBeNull()
        expect(xmNetworkRefusal(atom)).toBeNull()

        for (const [base, field] of [
            [evm, "chain"],
            [atom, "chain"],
            [evm, "subchain"],
            [atom, "subchain"],
            [evm, "chainId"],
            [atom, "targetAddress"],
            [atom, "displayAddress"],
        ] as const) {
            let refusal: unknown
            expect(() => {
                refusal = xmNetworkRefusal({ ...base, [field]: hostile })
            }).not.toThrow()
            expect({ chain: base.chain, field, type: typeof refusal }).toEqual({
                chain: base.chain,
                field,
                type: "string",
            })
        }
        expect(xmNetworkRefusal({ ...evm, chain: hostile })).toBe("Unsupported chain: object")

        const payload = await payloadFor(evmFixture())
        payload.target_identity.chain = hostile
        const filtered = await IdentityManager.filterConnections(SENDER, payload)
        expect(filtered.success).toBe(false)
        expect(filtered.message).toBe("Unsupported chain: object")
    })

    // The allow-list is an admission check only: it adds no fork, so a mainnet
    // genesis published without an `xmNetworkAllowlist` entry still passes the
    // startup schedule check, both on a running node and on an empty database.
    it("needs no fork: a mainnet genesis without an xmNetworkAllowlist entry passes the schedule check", () => {
        const genesis = JSON.parse(
            readFileSync(resolve(import.meta.dir, "../../../../../docs/mainnet/genesis.template.json"), "utf8"),
        )
        delete genesis.forks.xmNetworkAllowlist
        const pin = "ab".repeat(32)
        expect(genesisScheduleProblems({ fileGenesisData: genesis, pin, blockPin: "" })).toEqual([])
        expect(
            genesisScheduleProblems({ fileGenesisData: genesis, storedGenesisData: genesis, pin, blockPin: pin }),
        ).toEqual([])
    })
})
