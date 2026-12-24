/* LICENSE

© 2023 by KyneSys Labs, licensed under CC BY-NC-ND 4.0

Full license text: https://creativecommons.org/licenses/by-nc-nd/4.0/legalcode
Human readable license: https://creativecommons.org/licenses/by-nc-nd/4.0/

KyneSys Labs: https://www.kynesys.xyz/

*/

import { pki } from "node-forge"
import Chain from "src/libs/blockchain/chain"
import GCR from "src/libs/blockchain/gcr/gcr"
import calculateCurrentGas from "src/libs/blockchain/routines/calculateCurrentGas"
import Transaction from "src/libs/blockchain/transaction"
import { getSharedState } from "src/utilities/sharedState"
import log from "src/utilities/logger"
import { Operation, ValidityData } from "@kynesyslabs/demosdk/types"
import { forgeToHex } from "src/libs/crypto/forgeUtils"
import _ from "lodash"
import { signValidityData } from "../validation/validityData"
import { checkTxAdmissible } from "../validation/txAdmission"
import {
    isReferenceBlockAllowed,
    signedReferenceBlock,
} from "../referenceBlockWindow"
import { clientTxTypeRefusal } from "../validation/txTypes"
import { isForkActive } from "@/forks"
import { canonicalizeAmountToOs } from "@/forks/amountCanonical"
import { applyGasFeeSeparation } from "@/libs/blockchain/routines/applyGasFeeSeparation"
import ParallelNetworks from "@/libs/l2ps/parallelNetworks"
import { checkInnerTxBalance } from "@/libs/l2ps/balanceCheck"
import { decryptInnerTx } from "@/libs/l2ps/innerTxDecrypt"
import { hexAccountKey } from "../gcr/normalizePubkey"
import { normalizePubkey, withDerivedFeeEdits } from "../gcr/handleGCR"
import {
    derivedGasEdit,
    expectsNonceEdit,
    featureGateRefusal,
} from "../validation/editBinding"
import { legacyGasRetired } from "../validation/legacyGas"
import { l2psOff } from "@/forks/l2psGate"
import { tlsnDisabled } from "@/forks/tlsnDisabledGate"
import {
    nativeSendRefusal,
    nonCanonicalAddressRefusal,
} from "../validation/nativeValueRules"
import {
    nftGatingActive,
    SEAT_TX_TYPES,
} from "@/forks/nftValidatorGatingGate"
import {
    SEAT_INTAKE_BUSY,
    SOLANA_SEAT_TX_TYPES,
    recordSeatVerdict,
    refundSeatRate,
    seatRateRefusal,
} from "src/features/staking/seatAdmission"
import { MEMPOOL_MAX_NONCE_AHEAD } from "@/utilities/constants"
import { txFeatureDisabledMessage } from "src/libs/network/outboundSwitches"
import {
    demoScriptXmRefusal,
    xmScriptRefusal,
} from "src/features/multichain/xmScriptShape"

// INFO Cryptographically validate a transaction and calculate gas
// REVIEW is it overkill to write an interface for the return value?
function stripClientFeeQuote(tx: Transaction): void {
    // Only the node may supply a fee quote, including on early refusals.
    if (tx.attrs && typeof tx.attrs === "object" && "total_fee" in tx.attrs) {
        delete tx.attrs.total_fee
    }
}

function isNativeSend(tx: Transaction): boolean {
    return tx.content.type === "native" &&
        (tx.content.data?.[1] as { nativeOperation?: string } | undefined)?.nativeOperation === "send"
}

function requiresAmountOnlyBalanceCheck(tx: Transaction, amount: bigint): boolean {
    return amount > 0n && !isNativeSend(tx)
}

async function amountOnlyBalanceError(
    tx: Transaction,
    amount: bigint,
): Promise<string | null> {
    if (!requiresAmountOnlyBalanceCheck(tx, amount)) return null

    const from =
        typeof tx.content.from === "string"
            ? tx.content.from
            : forgeToHex(tx.content.from)

    const fromBalance = await GCR.getAccountBalance(from)
    if (fromBalance < amount) {
        return `[Tx Validation] [BALANCE ERROR] Insufficient balance: need ${amount} but have ${fromBalance}\n`
    }
    return null
}

async function nativeSendBalanceError(
    tx: Transaction,
    sendAmount: bigint,
    total: bigint,
): Promise<string | null> {
    // Apply prepends the derived distribution edits to the signed edits it
    // keeps. Their account fields can name different payers.
    const debits = new Map<string, bigint>()
    for (const edit of withDerivedFeeEdits(tx).content.gcr_edits ?? []) {
        if (edit.type !== "balance" || edit.operation !== "remove") continue
        const account = normalizePubkey(edit.account)
        debits.set(account, (debits.get(account) ?? 0n) + BigInt(edit.amount))
    }
    const signers = new Set([normalizePubkey(tx.content.from)])
    if (tx.content.from_ed25519_address) {
        signers.add(normalizePubkey(tx.content.from_ed25519_address))
    }
    // Only the signing accounts' balances are read.
    if (debits.size > 2 || [...debits.keys()].some(account => !signers.has(account))) {
        return "[Tx Validation] [BALANCE ERROR] debit from an account that does not sign this transaction\n"
    }
    for (const [account, required] of debits) {
        const balance = await GCR.getAccountBalance(account)
        if (balance < required) {
            return `[Tx Validation] [BALANCE ERROR] Insufficient balance for native send: amount ${sendAmount} plus quoted total fee ${total}; account ${account} required ${required} exceeds balance ${balance}\n`
        }
    }
    return null
}

function feeComponentRefusal(name: string, value: unknown): string | null {
    // OS amounts travel as digit strings.
    const readable = typeof value === "number"
        ? Number.isSafeInteger(value) && value >= 0
        : typeof value === "string" && /^\d+$/.test(value)
    return readable
        ? null
        : `[Tx Validation] [FEE ERROR] transaction_fee.${name} is not a non-negative integer\n`
}

async function quoteNativeSendFee(
    tx: Transaction,
    referenceBlock: number,
): Promise<string | null> {
    // transaction_fee is signed and covers distribution only. Native sends
    // also carry the SDK gas edit, which apply charges unless the fee edits
    // replace it (legacyGasRetired); quote what apply charges without
    // rewriting signed content.
    if (!isNativeSend(tx)) return null

    // Fork state at the height legacyGasRetired and the derived fee edits
    // read, not at referenceBlock: a block can commit during confirmation.
    const height = getSharedState.lastBlockNumber ?? 0
    const gas = legacyGasRetired(tx) ? null : await derivedGasEdit(
        "native",
        tx.content.from,
        isForkActive("osDenomination", height),
    )
    let total = BigInt(gas?.type === "balance" ? gas.amount : 0)
    if (isForkActive("gasFeeSeparation", height)) {
        // The ingress fee check is skipped when the fork is not yet active
        // at referenceBlock, so the signed fee may not have been read.
        const fee: unknown = tx.content.transaction_fee
        if (!fee || typeof fee !== "object") {
            return "[Tx Validation] [FEE ERROR] transaction_fee is missing or not an object\n"
        }
        for (const key of ["network_fee", "rpc_fee", "additional_fee"]) {
            const value = (fee as Record<string, unknown>)[key] ?? 0
            const refusal = feeComponentRefusal(key, value)
            if (refusal) return refusal
            total += BigInt(value as number | string)
        }
    }
    tx.attrs = {
        reference_block: signedReferenceBlock(tx) ?? referenceBlock,
        total_fee: total.toString(),
    }
    // Apply debits each payer's send, gas, and distribution edits together.
    // Check the signed amount edit here before submission.
    const sendAmount = canonicalizeAmountToOs(
        tx.content.amount,
        isForkActive("osDenomination", height),
    )
    const balanceError = await nativeSendBalanceError(tx, sendAmount, total)
    // The derived fee edits and legacyGasRetired read the height live, so a
    // block committed since `height` can make quote, debits and charge differ.
    if ((getSharedState.lastBlockNumber ?? 0) !== height) {
        delete tx.attrs.total_fee
        return "[Tx Validation] [FEE ERROR] the chain advanced while the fee was being quoted; confirm again\n"
    }
    return balanceError
}

async function signWithNativeSendFeeQuote(
    tx: Transaction,
    referenceBlock: number,
    validityData: ValidityData,
): Promise<ValidityData> {
    const nativeSendFeeError = await quoteNativeSendFee(tx, referenceBlock)
    if (nativeSendFeeError) {
        validityData.data.valid = false
        validityData.data.message = nativeSendFeeError
    }
    return signValidityData(validityData)
}

function outboundScriptRefusal(tx: Transaction): string | null {
    const type = tx.content?.type as string
    const script = (tx.content?.data as unknown[] | undefined)?.[1]
    if (type === "crosschainOperation") return xmScriptRefusal(script)
    if (type === "demoswork") return demoScriptXmRefusal(script)
    return null
}

async function checkAdmissionAndStructure(
    tx: Transaction,
    sender: string,
    referenceBlock: number,
    validityData: ValidityData,
): Promise<ValidityData | null> {
    const admission = await checkTxAdmissible(tx, {
        head: referenceBlock,
        checkMempool: true,
        sender,
    })
    if (!admission.ok) {
        let label = "SIGNATURE ERROR"
        if (admission.code === "on_chain" || admission.code === "in_mempool") label = "TX EXISTS ERROR"
        else if (admission.code === "structure") label = "STRUCTURE ERROR"
        validityData.data.message =
            `[Tx Validation] [${label}] ` + admission.reason + "\n"
        validityData.data.valid = false
        validityData = await signValidityData(validityData)
        return validityData
    }

    const typeRefusal = clientTxTypeRefusal(tx, nftGatingActive(referenceBlock))
    if (typeRefusal) {
        validityData.data.message =
            "[Tx Validation] [TYPE ERROR] " + typeRefusal + "\n"
        validityData.data.valid = false
        validityData = await signValidityData(validityData)
        return validityData
    }

    // Before the fee is computed or an L2PS payload decrypted: a feature that
    // is off is refused without quoting a cost for it.
    const featureRefusal = featureGateRefusal(tx, {
        l2psOff: l2psOff(),
        tlsnOff: tlsnDisabled(),
        nftGating: nftGatingActive(referenceBlock),
        // A body in another shape than its rules read is refused here
        // whatever the forks say: that changes only what this node accepts.
        shapeBound: true,
    })
    if (featureRefusal) {
        validityData.data.message =
            "[Tx Validation] [TYPE ERROR] " + featureRefusal + "\n"
        validityData.data.valid = false
        validityData = await signValidityData(validityData)
        return validityData
    }

    // This node would refuse the broadcast anyway; say so before a fee is
    // quoted and the client signs.
    const switchedOff = txFeatureDisabledMessage(
        tx.content?.type,
        (tx.content?.data as unknown[] | undefined)?.[1],
    )
    if (switchedOff) {
        validityData.data.message =
            "[Tx Validation] [FEATURE DISABLED] " + switchedOff + "\n"
        validityData.data.valid = false
        validityData = await signValidityData(validityData)
        return validityData
    }

    // The entry node runs these scripts against other chains at broadcast; a
    // script it cannot run is refused before a fee is quoted for it.
    const scriptRefusal = outboundScriptRefusal(tx)
    if (scriptRefusal) {
        validityData.data.message =
            "[Tx Validation] [STRUCTURE ERROR] " + scriptRefusal + "\n"
        validityData.data.valid = false
        validityData = await signValidityData(validityData)
        return validityData
    }

    // Check if the transaction status is set
    if (tx.status) {
        validityData.data.message =
            "[Tx Validation] [STATUS ERROR] Transaction status should be nullish. Got: <" +
            typeof(tx.status) +
            ">" +
            tx.status +
            "\n"
        validityData.data.valid = false
        validityData = await signValidityData(validityData)
        return validityData
    }

    // Refused here whatever the forks say: the payment a client is told it
    // made is the one in content.to and content.amount, and an account keyed
    // by an upper-case spelling is one no wallet reads.
    const valueRefusal =
        nonCanonicalAddressRefusal(tx) ??
        nativeSendRefusal(tx, isForkActive("osDenomination", referenceBlock))
    if (valueRefusal) {
        validityData.data.message =
            "[Tx Validation] [STRUCTURE ERROR] " + valueRefusal + "\n"
        validityData.data.valid = false
        validityData = await signValidityData(validityData)
        return validityData
    }

    return null
}

async function checkNonceAndEdit(
    tx: Transaction,
    referenceBlock: number,
    validityData: ValidityData,
): Promise<ValidityData | null> {
    // An L2PS envelope carries the transfer's L2PS nonce, which settlement
    // moves and the L1 nonce never follows, and it never enters the L1 pool.
    // Held to the L1 nonce it refused every private transfer from an account
    // with more L1 sends than private ones, and every one past the 16th from
    // any other. Subnet admission checks the inner nonce against the L2PS one.
    if (tx.content.type === "l2psEncryptedTx") return null

    // Check nonce > current nonce
    const currentNonce = await GCR.getAccountNonce(
        hexAccountKey(tx.content.from_ed25519_address || tx.content.from),
    )

    if (tx.content.nonce <= currentNonce) {
        validityData.data.message =
            "[Tx Validation] [NONCE ERROR] Transaction nonce error. Expected >=" +
            (currentNonce + 1) +
            ", got: " +
            tx.content.nonce
        validityData.data.valid = false
        validityData = await signValidityData(validityData)
        return validityData
    }

    // Same window the mempool enforces, so a client learns at confirm time
    // rather than after paying for the execute round-trip.
    if (
        isForkActive("nonceIntegrity", referenceBlock) &&
        expectsNonceEdit(tx) &&
        tx.content.nonce > currentNonce + MEMPOOL_MAX_NONCE_AHEAD
    ) {
        validityData.data.message =
            "[Tx Validation] [NONCE ERROR] Transaction nonce too far ahead. Expected <=" +
            (currentNonce + MEMPOOL_MAX_NONCE_AHEAD) +
            ", got: " +
            tx.content.nonce
        validityData.data.valid = false
        validityData = await signValidityData(validityData)
        return validityData
    }

    log.debug(
        "[TX] confirmTransaction - Transaction validity verified, compiling ValidityData",
    )

    // Confirm that nonce gcr_edit increments the nonce by exactly 1
    const nonceEdit = tx.content.gcr_edits.find(edit => edit.type === "nonce")
    if (nonceEdit) {
        if (nonceEdit.amount !== 1) {
            validityData.data.message =
                "[Tx Validation] [NONCE ERROR] Nonce edit amount must be 1, got: " +
                nonceEdit.amount +
                "\n"
            validityData.data.valid = false
            validityData = await signValidityData(validityData)
            return validityData
        }
    }

    return null
}

async function checkAmountBalance(
    tx: Transaction,
    validityData: ValidityData,
): Promise<ValidityData | null> {
    let txAmount: bigint

    try {
        txAmount = BigInt(tx.content.amount ?? 0)
    } catch (e) {
        validityData.data.message = `[Tx Validation] [AMOUNT ERROR] Invalid tx amount ${JSON.stringify(tx.content.amount)}: ${(e as Error).message}\n`
        validityData.data.valid = false
        validityData = await signValidityData(validityData)
        return validityData
    }

    const amountBalanceError = await amountOnlyBalanceError(tx, txAmount)
    if (amountBalanceError) {
        validityData.data.message = amountBalanceError
        validityData.data.valid = false
        validityData = await signValidityData(validityData)
        return validityData
    }

    // For L2PS encrypted transactions, decrypt inner tx and check balance
    if (tx.content.type === "l2psEncryptedTx") {
        const l2psBalanceError = await checkL2PSBalance(tx)
        if (l2psBalanceError) {
            validityData.data.message = l2psBalanceError
            validityData.data.valid = false
            validityData = await signValidityData(validityData)
            return validityData
        }
    }

    return null
}

export async function confirmTransaction(
    tx: Transaction, // Must contain a tx property being a Transaction object
    sender: string,
    options: { local?: boolean } = {},
): Promise<ValidityData> {
    stripClientFeeQuote(tx)

    // Getting the current block number
    const getLastBlockNumberStart = Date.now()
    const referenceBlock = await Chain.getLastBlockNumber()
    const getLastBlockNumberEnd = Date.now()
    log.only(
        `[confirmTransaction] Get last block number in ${getLastBlockNumberEnd - getLastBlockNumberStart}ms`,
    )

    // REVIEW Below: if this does not work, use ValidityData interface and fill manually
    let validityData: ValidityData = {
        data: {
            valid: false,
            reference_block: referenceBlock,
            message:
                "[Native Tx Validation] [NOT PROCESSED] Transaction yet to be processed\n",
            gas_operation: null,
            transaction: tx,
        },
        signature: null,
        rpc_public_key: {
            type: getSharedState.signingAlgorithm,
            data: getSharedState.publicKeyHex,
        },
    }

    const admissionRefusal = await checkAdmissionAndStructure(
        tx, sender, referenceBlock, validityData,
    )
    if (admissionRefusal) return admissionRefusal

    // `referenceBlock` above is this node's head and stays the height every
    // fork, fee and admission check reads. The transaction's own reference
    // block is the one its sender signed; it is only held to the window here
    // and copied into the envelope.
    const signedReference = signedReferenceBlock(tx)
    if (
        signedReference === null ||
        !isReferenceBlockAllowed(signedReference, referenceBlock)
    ) {
        validityData.data.message =
            "[Tx Validation] [REFERENCE BLOCK ERROR] content.reference_block " +
            (signedReference === null
                ? "is missing or not a block height"
                : `${signedReference} is outside the allowed window at block ${referenceBlock}`) +
            "; sign the transaction again\n"
        validityData.data.valid = false
        return await signValidityData(validityData)
    }
    validityData.data.reference_block = signedReference

    const nonceRefusal = await checkNonceAndEdit(tx, referenceBlock, validityData)
    if (nonceRefusal) return nonceRefusal

    const amountRefusal = await checkAmountBalance(tx, validityData)
    if (amountRefusal) return amountRefusal

    validityData.data.message =
        "[Tx Validation] Transaction signature verified\n"
    validityData.data.valid = true

    // DEM-665 — gasFeeSeparation fee distribution.
    //
    // Post-fork the validating node computes the per-component fee
    // breakdown, stamps its own pubkey as `transaction_fee.rpc_address`
    // (so peers know where to route the rpc_fee share), checks the
    // fee payer can cover the distribution fee. The fee edits are derived
    // at apply and are checked with the signed edits by the quote above.
    //
    // Pre-fork: legacy path is preserved (the dead-code `defineGas`
    // function below is the historical placeholder). No edits emitted
    // here; the network keeps charging via the existing
    // calculateCurrentGas → defineGas → noop flow.
    //
    // The fee-distribution write MUST happen before
    // `signValidityData(validityData)` so the appended edits are part
    // of the signed hash (peers compute the same hash).
    //
    // Seat transactions pay no fee under nftValidatorGating: a new validator
    // may hold no DEM at all.
    if (
        isForkActive("gasFeeSeparation", referenceBlock) &&
        !(nftGatingActive(referenceBlock) && SEAT_TX_TYPES.has(tx.content.type))
    ) {
        const feeBoundsResult = await applyGasFeeSeparation(tx)
        if (feeBoundsResult.ok === false) {
            validityData.data.valid = false
            validityData.data.message =
                "[Tx Validation] [FEE ERROR] " + feeBoundsResult.message + "\n"
            validityData = await signValidityData(validityData)
            return validityData
        }
    }

    // Must run before signValidityData(): any gcr_edit attached here
    // becomes part of the signed hash, so peers compute the same hash.
    let dispatchResult: { ok: true } | { ok: false; message: string }
    try {
        dispatchResult = await runTypeDispatcher(tx, nftGatingActive(referenceBlock), options.local ?? false)
    } catch (e) {
        dispatchResult = {
            ok: false,
            message:
                "Dispatcher crashed: " +
                (e instanceof Error ? e.message : String(e)),
        }
    }

    if (dispatchResult.ok === false) {
        validityData.data.valid = false
        validityData.data.message =
            "[Tx Validation] [TYPE DISPATCH] " + dispatchResult.message + "\n"
        validityData = await signValidityData(validityData)
        return validityData
    }

    return await signWithNativeSendFeeQuote(tx, referenceBlock, validityData)
}

async function runTypeDispatcher(
    tx: Transaction,
    nftGating: boolean,
    local = false,
): Promise<{ ok: true } | { ok: false; message: string }> {
    const type = (tx?.content?.type ?? "") as string
    // Counted here, after the signature and nonce checks, so only the key
    // holder can spend a sender's allowance, and before the Solana reads.
    let rate: [string, number] | null = null
    if (nftGating && SOLANA_SEAT_TX_TYPES.has(type)) {
        const raw = tx.content.from
        const from = typeof raw === "string" ? raw : forgeToHex(raw)
        const now = Date.now()
        const refusal = seatRateRefusal(from, now)
        if (refusal) return { ok: false, message: refusal }
        rate = [from, now]
    }
    if (
        type === "validatorStake" ||
        type === "validatorUnstake" ||
        type === "validatorExit" ||
        type === "validatorChallenge"
    ) {
        const { handleStakingTx } =
            await import("@/libs/network/routines/transactions/handleStakingTx")
        const r = await handleStakingTx(
            tx as unknown as Parameters<typeof handleStakingTx>[0],
            { lane: "intake", local },
        )
        if (rate && (r.busy || r.message === SEAT_INTAKE_BUSY)) refundSeatRate(rate[0], rate[1])
        if (typeof tx.hash === "string") recordSeatVerdict(tx.hash, r)
        return r.success ? { ok: true } : { ok: false, message: r.message }
    }
    if (type === "networkUpgrade" || type === "networkUpgradeVote") {
        const { handleGovernanceTx } =
            await import("@/libs/network/routines/transactions/handleGovernanceTx")
        const r = await handleGovernanceTx(
            tx as unknown as Parameters<typeof handleGovernanceTx>[0],
        )
        return r.success ? { ok: true } : { ok: false, message: r.message }
    }
    return { ok: true }
}

/**
 * Decrypt L2PS encrypted tx and check inner tx balance before mempool.
 *
 * Returns error string on any "cannot verify" outcome rather than null;
 * `confirmTransaction` reads null as "balance OK" and would otherwise
 * sign ValidityData claiming the tx is valid even though we never
 * actually verified it — a fail-open hole.
 *
 * The amount + fee comparison is delegated to `checkInnerTxBalance`,
 * the same helper `handleL2PS.checkSenderBalance` uses, so both call
 * sites canonicalise units identically against the OS-magnitude
 * balance (the previous DEM-vs-OS mismatch made the gate a silent
 * no-op post-osDenomination fork).
 */
async function checkL2PSBalance(tx: Transaction): Promise<string | null> {
    try {
        const l2psPayload = (tx.content?.data as any)?.[1]
        const l2psUid = l2psPayload?.l2ps_uid as string | undefined
        if (!l2psUid) {
            return "[Tx Validation] [BALANCE ERROR] L2PS transaction missing l2ps_uid — cannot verify sender balance\n"
        }

        const parallelNetworks = ParallelNetworks.getInstance()
        let l2psInstance = await parallelNetworks.getL2PS(l2psUid)
        if (!l2psInstance) {
            l2psInstance = await parallelNetworks.loadL2PS(l2psUid)
        }
        if (!l2psInstance) {
            return `[Tx Validation] [BALANCE ERROR] L2PS network ${l2psUid} is not loaded on this node — cannot verify sender balance\n`
        }

        const decryptedTx = await decryptInnerTx(l2psInstance, tx as any, "admit")
        if (!decryptedTx?.content?.from) {
            return "[Tx Validation] [BALANCE ERROR] L2PS payload decryption produced no sender — cannot verify balance\n"
        }

        const innerError = await checkInnerTxBalance(decryptedTx as Transaction)
        if (innerError) return `[Tx Validation] [BALANCE ERROR] ${innerError}\n`
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        log.error(
            `[confirmTransaction] L2PS balance pre-check error: ${message}`,
        )
        // Fail closed — see fn docstring.
        return `[Tx Validation] [BALANCE ERROR] L2PS balance pre-check failed: ${message}\n`
    }
    return null
}

// This method is responsible for calculating the gas for a transaction and checking
// if the sender can afford it
async function defineGas(
    tx: Transaction,
    validityData: ValidityData,
    privateKey: pki.PrivateKey,
): Promise<[boolean, Operation | ValidityData]> {
    /* NOTE Charge the gas for the transaction
    This includes a check to see if the transaction gas can be paid
    by the sender prior to the transaction execution part.
    This way, we can avoid committing computations that will be reverted.
    */
    let from: string
    try {
        // REVIEW This could be legacy
        if (typeof tx.content.from === "string") {
            from = tx.content.from
        } else {
            from = forgeToHex(tx.content.from)
        }
        log.debug(`[TX] defineGas - Calculating gas for: ${from}`)
    } catch (e) {
        const errorMsg = e instanceof Error ? e.message : String(e)
        log.error(
            "TX",
            `[Native Tx Validation] [FROM ERROR] No 'from' field found in the transaction: ${errorMsg}`,
        )
        validityData.data.message =
            "[Native Tx Validation] [FROM ERROR] No 'from' field found in the transaction\n"
        await signValidityData(validityData)
        return [false, validityData]
    }
    // REVIEW getAccountBalance returns bigint; keep this binding bigint
    // to make the comparison against compositeFeeAmount (number) explicit
    // via BigInt() coercion below.
    let fromBalance = 0n
    try {
        fromBalance = await GCR.getAccountBalance(from)
    } catch (e) {
        const errorMsg = e instanceof Error ? e.message : String(e)
        log.error(
            "TX",
            `[Native Tx Validation] [BALANCE ERROR] No balance found for address ${from}: ${errorMsg}`,
        )
        validityData.data.message =
            "[Native Tx Validation] [BALANCE ERROR] No balance found for this address: " +
            from +
            "\n"
        await signValidityData(validityData)
    }
    // TODO Work on this method
    const compositeFeeAmount = await calculateCurrentGas(tx)
    // DEFENSIVE: `calculateCurrentGas` returns Promise<number>; if a future
    // Config / surge multiplier produces a non-finite or fractional value,
    // `BigInt(compositeFeeAmount)` would raise a generic RangeError inside
    // the validation critical path. Validate explicitly so the error
    // message names the offender and the validator-side caller can decide
    // what to do, rather than relying on the bare-bones BigInt error.
    // Currently `networkFee + rpcFee + burnFee = 1+1+1 = 3` so this guard
    // is dormant in production, but the bare BigInt cast was load-bearing
    // safety that needed naming.
    // myc#84, GH#3213220459
    if (
        !Number.isFinite(compositeFeeAmount) ||
        !Number.isInteger(compositeFeeAmount) ||
        compositeFeeAmount < 0
    ) {
        throw new Error(
            "[Native Tx Validation] calculateCurrentGas returned a value " +
                "that cannot be represented as a non-negative bigint: " +
                `${compositeFeeAmount} (typeof=${typeof compositeFeeAmount}). ` +
                "This indicates a Config / surge-multiplier producing a " +
                "fractional, NaN, Infinity, or negative fee — fees must be " +
                "non-negative integers in the active denomination.",
        )
    }
    // Audit-sweep batch B: dropped the `&& getSharedState.PROD` guard so the
    // balance check is enforced in every environment. The previous PROD-only
    // gate let non-prod nodes accept zero-balance transactions, which made
    // devnet/staging diverge from PROD validation semantics. Devnet now uses
    // a funded-genesis fixture, so unfunded broadcasts are no longer needed
    // for local testing.
    if (fromBalance < BigInt(compositeFeeAmount)) {
        log.error(
            "TX",
            "[Native Tx Validation] [BALANCE ERROR] Insufficient balance for gas; required: " +
                compositeFeeAmount +
                "; available: " +
                fromBalance,
        )
        validityData.data.message =
            "[Native Tx Validation] [BALANCE ERROR] Insufficient balance for gas; required: " +
            compositeFeeAmount +
            "; available: " +
            fromBalance +
            "\n" +
            "\n"
        await signValidityData(validityData)
        return [false, validityData]
    }

    // TODO Move gas operation creator to a separate module
    // NOTE Deducting the gas from the account and assigning the operation to be executed
    // as child of this transaction
    const gasOperation: Operation = {
        operator: "pay_gas",
        actor: from,
        params: { amount: compositeFeeAmount.toString() },
        hash: tx.hash,
        nonce: tx.content.nonce,
        timestamp: tx.content.timestamp,
        status: "pending",
        fees: {
            network_fee: 0,
            rpc_fee: 0,
            additional_fee: 0,
            // DEM-665: internal gas Operation; no rpc routing here.
            rpc_address: null,
        }, // This is the gas operation so it doesn't have additional fees
    }
    log.debug("[TX] defineGas - Gas Operation derived")
    //console.log(gas_operation)
    return [true, gasOperation]
}
