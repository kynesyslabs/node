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
