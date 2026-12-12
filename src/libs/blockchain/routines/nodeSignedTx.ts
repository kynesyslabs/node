import Transaction from "@/libs/blockchain/transaction"
import Chain from "@/libs/blockchain/chain"
import GCR from "@/libs/blockchain/gcr/gcr"
import Mempool from "@/libs/blockchain/mempool"
import TxValidatorPool from "@/libs/blockchain/validation/txValidatorPool"
import { generateGcrEdits } from "@/libs/blockchain/validation/generateGcrEdits"
import { calculateFeeBreakdown } from "@/libs/blockchain/routines/calculateCurrentGas"
import { serializeTransactionContent, txSignaturePreimageForPendingBlock } from "@/forks"
import { getSharedState } from "@/utilities/sharedState"
import { Hashing, uint8ArrayToHex } from "@kynesyslabs/demosdk/encryption"

/** What a node-built transaction carries besides what every one of them gets. */
export interface NodeTxBody {
    type: Transaction["content"]["type"]
    /** Recipient; the node identity (self-directed) when absent. */
    to?: string
    /** The `data` tuple's second element, given the tx's own timestamp. */
    payload: (timestamp: number) => Record<string, unknown>
}

/**
 * A transaction signed by this node's identity, built the way an SDK client
 * builds one: the edits and fee a client would ship, hashed with the
 * fork-aware serializer at the tip and signed over the chain's signature
 * preimage. The SDK builders need a connected wallet and an RPC this process
 * never connects.
 */
export async function buildNodeSignedTx(body: NodeTxBody): Promise<Transaction> {
    const publicKey = getSharedState.keypair?.publicKey
    if (!(publicKey instanceof Uint8Array)) {
        throw new Error("the node identity is not loaded")
    }
    const identity = uint8ArrayToHex(publicKey).toLowerCase()

    const referenceBlock = await Chain.getLastBlockNumber()
    const nonce = await nextFreeNonce(identity)
    const timestamp = Date.now()

    const tx = new Transaction()
    tx.hash = ""
    tx.content = {
        ...tx.content,
        type: body.type,
        from: identity,
        from_ed25519_address: identity,
        to: body.to ?? identity,
        amount: 0,
        nonce,
        timestamp,
        data: [body.type, body.payload(timestamp)] as never,
        gcr_edits: [],
    }
    // Admission binds the shipped fee to this breakdown and regenerates the
    // edits from the body, so both come from the same functions it uses.
    const fee = await calculateFeeBreakdown(tx)
    tx.content.transaction_fee = {
        network_fee: fee.network_fee,
        rpc_fee: fee.rpc_fee,
        additional_fee: fee.additional_fee,
        rpc_address: null,
    }
    tx.content.gcr_edits = await generateGcrEdits(tx as never)

    // Signed with the rest of the content, as for a client's transaction.
    Object.assign(tx.content, { reference_block: referenceBlock })
    const serialized = serializeTransactionContent(tx.content as never, referenceBlock)
    tx.hash = Hashing.sha256(serialized)
    // The stored body is the wire shape the hash covers.
    tx.content = JSON.parse(serialized)
    const signature = await TxValidatorPool.getInstance().sign(
        getSharedState.signingAlgorithm,
        txSignaturePreimageForPendingBlock(tx.hash),
    )
    tx.signature = {
        type: getSharedState.signingAlgorithm,
        data: uint8ArrayToHex(signature.signature),
    } as never
    return tx
}

/**
 * The first nonce past the account nonce that no pending tx of this identity
 * holds. A node tx must not reuse a pooled nonce, and must not skip a free
 * one either: blocks take a sender's nonces in order, so a gap would hold
 * back this tx and every one after it.
 */
async function nextFreeNonce(identity: string): Promise<number> {
    const pooled = new Set<number>()
    for (const pending of await Mempool.listPendingBySenders([identity])) {
        const value = Number(pending.nonce)
        if (Number.isSafeInteger(value)) pooled.add(value)
    }
    let nonce = Number(await GCR.getAccountNonce(identity)) + 1
    while (pooled.has(nonce)) nonce++
    return nonce
}
