import { NativeBridge } from "@kynesyslabs/demosdk/bridge"
import { hexToUint8Array, ucrypto } from "@kynesyslabs/demosdk/encryption"
import Hashing from "@/libs/crypto/hashing"
import Chain from "@/libs/blockchain/chain"
import Mempool from "src/libs/blockchain/mempool_v2"
import { JsonConfig } from "@/utilities/JsonConfig"
import { getSharedState } from "@/utilities/sharedState"
import { EVMSmartContractManagement } from "./EVMSmartContractManagement"
import {
    BridgeBindingContext,
    bridgeBindingRefusal,
    depositKey,
    isDepositTxHash,
    normalizeKey,
} from "./depositBinding"

/**
 * Keys allowed to compile bridge operations: this node's own key and the
 * comma-separated `BRIDGE_COMPILER_KEYS`. Every shard member must list the
 * same keys, or members judge the same operation differently.
 */
export function trustedCompilerKeys(): Set<string> {
    const keys = new Set<string>()
    const own = normalizeKey(getSharedState.publicKeyHex)
    if (own) keys.add(own)
    for (const key of (process.env.BRIDGE_COMPILER_KEYS ?? "").split(",")) {
        const normalized = normalizeKey(key)
        if (normalized) keys.add(normalized)
    }
    return keys
}

function configuredToken(name: unknown, chain: unknown): string | null {
    if (typeof name !== "string" || typeof chain !== "string") return null
    try {
        return JsonConfig.getContractAddress(name as any, chain) ?? null
    } catch {
        return null
    }
}

function configuredDecimals(name: unknown, chain: unknown): bigint | null {
    if (typeof name !== "string" || typeof chain !== "string") return null
    try {
        return JsonConfig.getTokenDecimals(name as any, chain)
    } catch {
        return null
    }
}

function bindingContext(compiled: any, submitter: string): BridgeBindingContext {
    const operation = compiled?.content?.operation
    const source = operation?.from?.chain
    const tank =
        typeof source === "string"
            ? EVMSmartContractManagement.getInstance().getTankConfig(source)
            : null
    return {
        configuredToken: configuredToken(operation?.token?.name, source),
        configuredTank: tank?.address ?? null,
        sourceDecimals: configuredDecimals(operation?.token?.name, source),
        destinationDecimals: configuredDecimals(operation?.token?.name, operation?.to?.chain),
        trustedCompilerKeys: trustedCompilerKeys(),
        submitter,
    }
}

async function compiledSignatureValid(compiled: any): Promise<boolean> {
    if (!compiled?.signature?.data || !compiled?.rpcPublicKey) return false
    try {
        const contentHash = Hashing.sha256(JSON.stringify(compiled.content))
        return await ucrypto.verify({
            algorithm: compiled.signature.type,
            message: new TextEncoder().encode(contentHash),
            publicKey: hexToUint8Array(compiled.rpcPublicKey),
            signature: hexToUint8Array(compiled.signature.data),
        })
    } catch {
        return false
    }
}

const BACKERS_QUERY = (alias: string) =>
    `${alias}.content ->> 'type' = 'nativeBridge' AND lower(${alias}.content -> 'data' -> 1 ->> 'txHash') = :deposit AND ${alias}.hash != :own`

/** Whether a bridge transaction already in the chain is backed by the deposit. */
async function depositSpentOnChain(deposit: string, own: string): Promise<boolean> {
    if (!Chain.transactions) await Chain.setup()
    const count = await Chain.transactions
        .createQueryBuilder("tx")
        .where(BACKERS_QUERY("tx"), { deposit: depositKey(deposit), own })
        .getCount()
    return count > 0
}

async function depositHeldInPool(deposit: string, own: string): Promise<boolean> {
    const count = await Mempool.repo
        .createQueryBuilder("tx")
        .where(BACKERS_QUERY("tx"), { deposit: depositKey(deposit), own })
        .getCount()
    return count > 0
}

/**
 * Why the native bridge transaction `tx` may not back a payout, or null.
 * Run at admission (with `checkPool`) and again by every shard member before
 * it approves a withdrawal, so a member never trusts another node's
 * admission.
 */
export async function bridgeTxRefusal(
    tx: any,
    { checkPool }: { checkPool: boolean },
): Promise<string | null> {
    const payload = tx?.content?.data?.[1]
    const compiled = payload?.operation
    const deposit = payload?.txHash
    const submitter = tx?.content?.from

    const binding = bridgeBindingRefusal(
        compiled,
        deposit,
        bindingContext(compiled, submitter),
    )
    if (binding) return binding
    if (!(await compiledSignatureValid(compiled))) {
        return "the compiled operation's signature does not verify"
    }

    const expectedBridgeId = new NativeBridge(null, null as any).generateBridgeId(
        compiled.content.operation,
        deposit,
    )
    if (payload.bridgeId !== expectedBridgeId) {
        return "the bridge ID is not the one the operation and deposit give"
    }

    if (!isDepositTxHash(deposit)) return "the deposit transaction hash is invalid"
    if (await depositSpentOnChain(deposit, tx.hash)) {
        return `deposit ${deposit} already backs a bridge transaction in the chain`
    }
    if (checkPool && (await depositHeldInPool(deposit, tx.hash))) {
        return `deposit ${deposit} already backs a bridge transaction in the pool`
    }
    return null
}
