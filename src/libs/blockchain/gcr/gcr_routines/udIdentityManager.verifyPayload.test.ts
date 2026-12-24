import { afterEach, describe, expect, it, spyOn } from "bun:test"
import { Wallet, type HDNodeWallet } from "ethers"
import type { Transaction, UDIdentityAssignPayload, UnifiedDomainResolution } from "@kynesyslabs/demosdk/types"
import { UDIdentityManager } from "./udIdentityManager"
import handleIdentityRequest from "@/libs/network/routines/transactions/handleIdentityRequest"
import { checkIdentityAdmission } from "@/libs/blockchain/validation/identityAdmission"

const SENDER = "0x" + "ab".repeat(32)
const DOMAIN = "alice.crypto"

function resolutionFor(owner: string): UnifiedDomainResolution {
    return {
        domain: DOMAIN,
        network: "polygon",
        registryType: "UNS",
        authorizedAddresses: [
            {
                address: owner,
                recordKey: "crypto.ETH.address",
                signatureType: "evm",
            },
        ],
        metadata: {
            evm: {
                tokenId: "0x1",
                owner,
                resolver: "0x0000000000000000000000000000000000000001",
            },
        },
    }
}

async function makeAssignPayload(
    wallet: HDNodeWallet,
    signedData: string,
): Promise<UDIdentityAssignPayload> {
    const signature = await wallet.signMessage(signedData)
    return {
        context: "ud",
        method: "ud_identity_assign",
        payload: {
            domain: DOMAIN,
            signingAddress: wallet.address,
            signatureType: "evm",
            signature,
            publicKey: SENDER,
            timestamp: Date.now(),
            signedData,
            network: "polygon",
            registryType: "UNS",
        },
    } as unknown as UDIdentityAssignPayload
}

function wrapIdentityTx(payload: UDIdentityAssignPayload, sender: string): Transaction {
    return {
        content: {
            type: "identity",
            from: sender,
            from_ed25519_address: sender,
            to: sender,
            amount: 0,
            nonce: 1,
            timestamp: Date.now(),
            data: ["identity", payload],
            gcr_edits: [],
        },
        hash: "0x" + "11".repeat(32),
        signature: { type: "ed25519", data: "00" },
        status: "pending",
        blockNumber: null,
    } as unknown as Transaction
}

describe("UDIdentityManager.verifyPayload challenge validation", () => {
    const spies: Array<{ mockRestore(): void }> = []

    afterEach(() => {
        while (spies.length > 0) {
            spies.pop()!.mockRestore()
        }
    })

    function stubResolution(wallet: HDNodeWallet) {
        const resolveSpy = spyOn(UDIdentityManager, "resolveUDDomain").mockResolvedValue(
            resolutionFor(wallet.address),
        )
        const ownerSpy = spyOn(UDIdentityManager, "checkOwnerLinkedWallets").mockResolvedValue(true)
        spies.push(resolveSpy, ownerSpy)
        return { resolveSpy, ownerSpy }
    }

    it("verifies a valid standard UD link challenge", async () => {
        const wallet = Wallet.createRandom()
        stubResolution(wallet)
        const signedData =
            `Link ${wallet.address} to Demos identity ${SENDER}\n` +
            `Timestamp: ${Date.now()}\n` +
            `Nonce: 0123456789abcdef`
        const payload = await makeAssignPayload(wallet, signedData)

        const result = await UDIdentityManager.verifyPayload(payload, SENDER)
        expect(result.success).toBe(true)
    })

    it("verifies a valid UD link challenge without 0x prefix and with uppercase hex", async () => {
        const wallet = Wallet.createRandom()
        stubResolution(wallet)
        const signedData = `Link ${wallet.address} to Demos identity ${SENDER.slice(2).toUpperCase()}`
        const payload = await makeAssignPayload(wallet, signedData)

        const result = await UDIdentityManager.verifyPayload(payload, SENDER)
        expect(result.success).toBe(true)
    })

    it("refuses a long repeated-prefix challenge within bounded time", async () => {
        const wallet = Wallet.createRandom()
        const { resolveSpy } = stubResolution(wallet)
        const signedData = "Link ".repeat(15_000) + "x"
        const payload = await makeAssignPayload(wallet, signedData)

        const started = performance.now()
        const result = await UDIdentityManager.verifyPayload(payload, SENDER)
        const elapsedMs = performance.now() - started

        expect(result.success).toBe(false)
        expect(elapsedMs).toBeLessThan(100)
        expect(resolveSpy).not.toHaveBeenCalled()
    })

    it("refuses an oversized multiline challenge across RPC, gossip, and merge paths in bounded time", async () => {
        const wallet = Wallet.createRandom()
        const { resolveSpy } = stubResolution(wallet)
        const signedData =
            "Link ".repeat(15_000) + `\nLink ${wallet.address} to Demos identity ${SENDER}`
        const payload = await makeAssignPayload(wallet, signedData)
        const tx = wrapIdentityTx(payload, SENDER)

        const t0 = performance.now()
        const rpc = await handleIdentityRequest(tx, SENDER, { broadcast: true })
        const gossip = await checkIdentityAdmission(tx, 5_000, "gossip")
        const merge = await checkIdentityAdmission(tx, 5_000, "merge")
        const elapsedMs = performance.now() - t0

        expect(rpc.success).toBe(false)
        expect(gossip.ok).toBe(false)
        expect(merge.ok).toBe(false)
        expect(elapsedMs).toBeLessThan(100)
        expect(resolveSpy).not.toHaveBeenCalled()
    })
})

describe("UD resolution pools under an anonymous lookup flood", () => {
    const spies: Array<{ mockRestore(): void }> = []
    afterEach(async () => {
        while (spies.length > 0) spies.pop()!.mockRestore()
        const { __resetUdResolutionGate } = await import("./udResolutionGate")
        __resetUdResolutionGate()
    })

    it("keeps merge, rebuild, gossip and RPC checks resolving while anonymous calls fill their pool", async () => {
        const wallet = Wallet.createRandom()
        const stalled: Array<() => void> = []
        const resolveSpy = spyOn(UDIdentityManager as any, "resolveUncached").mockImplementation(
            async (...args: unknown[]) => {
                const domain = args[0] as string
                if (domain === DOMAIN) return resolutionFor(wallet.address)
                await new Promise<void>(release => stalled.push(release))
                return resolutionFor(wallet.address)
            },
        )
        spies.push(resolveSpy, spyOn(UDIdentityManager, "checkOwnerLinkedWallets").mockResolvedValue(true))

        // One IP gets one lookup in flight; four IPs fill the anonymous pool.
        const flood = [0, 1, 2, 3].map(i =>
            UDIdentityManager.resolveUDDomain(`flood${i}.crypto`, { lane: "public", client: `10.0.0.${i}` }),
        )
        await expect(
            UDIdentityManager.resolveUDDomain("flood9.crypto", { lane: "public", client: "10.0.0.0" }),
        ).rejects.toThrow("in flight")
        await expect(
            UDIdentityManager.resolveUDDomain("flood9.crypto", { lane: "public", client: "10.0.0.9" }),
        ).rejects.toThrow("busy")

        const signedData =
            `Link ${wallet.address} to Demos identity ${SENDER}\n` +
            `Timestamp: ${Date.now()}\n` +
            `Nonce: 0123456789abcdef`
        const tx = wrapIdentityTx(await makeAssignPayload(wallet, signedData), SENDER)
        expect((await handleIdentityRequest(tx, SENDER, { broadcast: false })).success).toBe(true)
        for (const mode of ["gossip", "ingest", "merge", "rebuild"] as const) {
            expect((await checkIdentityAdmission(tx, 5_000, mode)).ok).toBe(true)
        }

        for (const release of stalled) release()
        await Promise.all(flood)
    })

    it("answers a resolved domain from memory for the anonymous call, and lets merge resolve past a remembered failure", async () => {
        let calls = 0
        let fail = true
        const resolveSpy = spyOn(UDIdentityManager as any, "resolveUncached").mockImplementation(async () => {
            calls++
            if (fail) throw new Error("rpc down")
            return resolutionFor("0x" + "cd".repeat(20))
        })
        spies.push(resolveSpy)
        const anon = { lane: "public", client: "10.0.0.1" } as const

        await expect(UDIdentityManager.resolveUDDomain(DOMAIN, anon)).rejects.toThrow("rpc down")
        await expect(UDIdentityManager.resolveUDDomain(DOMAIN, anon)).rejects.toThrow("rpc down")
        expect(calls).toBe(1)

        fail = false
        expect((await UDIdentityManager.resolveUDDomain(DOMAIN, { lane: "consensus" })).domain).toBe(DOMAIN)
        expect(calls).toBe(2)
        expect((await UDIdentityManager.resolveUDDomain(DOMAIN, anon)).domain).toBe(DOMAIN)
        expect((await UDIdentityManager.resolveUDDomain(DOMAIN, anon)).domain).toBe(DOMAIN)
        expect(calls).toBe(2)
    })

    it("does not let a failed merge check refuse other callers of the domain", async () => {
        let fail = true
        const resolveSpy = spyOn(UDIdentityManager as any, "resolveUncached").mockImplementation(async () => {
            if (fail) throw new Error("rpc blip")
            return resolutionFor("0x" + "cd".repeat(20))
        })
        spies.push(resolveSpy)
        await expect(UDIdentityManager.resolveUDDomain(DOMAIN, { lane: "consensus" })).rejects.toThrow("rpc blip")
        fail = false
        expect((await UDIdentityManager.resolveUDDomain(DOMAIN, { lane: "admission", client: SENDER })).domain).toBe(DOMAIN)
    })
})
