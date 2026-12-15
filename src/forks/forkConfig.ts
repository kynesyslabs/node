/**
 * Fork configuration registry.
 *
 * P2 of the DEM → OS denomination migration introduced *hard-fork machinery*
 * without activating any rule changes. DEM-665 (gas fee separation) adds a
 * second fork name and extends the config shape to a discriminated union:
 * each fork may carry its own payload alongside the common
 * `activationHeight` / `description` fields.
 *
 * Activation heights and per-fork payloads are loaded from `data/genesis.json`
 * via the loader in `loadForkConfig.ts` and hydrated into
 * `SharedState.forkConfig` at startup (see `src/utilities/sharedState.ts`).
 *
 * Distribution percentages for gas-fee separation do NOT live here — they
 * are governance-mutable via NetworkParameters. Only the fork-level
 * immutable bits (treasuryAddress) ride in the fork payload. Burn address
 * is a code constant in `migrations/gasFeeSeparation.ts`, never genesis-
 * driven.
 */

// REVIEW: DEM-665 — fork config registry extended for gasFeeSeparation.

/**
 * Common fields every fork config carries. Per-fork variants extend this
 * with their own payload (see `OsDenominationConfig`,
 * `GasFeeSeparationConfig`).
 *
 * @property activationHeight Block height at which the fork rules become
 *   active. `null` means the fork is configured but not scheduled and will
 *   never activate.
 * @property description Optional human-readable rationale, surfaced for
 *   operators / diagnostics. Not consumed by consensus.
 */
export interface BaseForkConfig {
    activationHeight: number | null
    description?: string
}

/**
 * `osDenomination` fork: DEM → OS migration. No payload beyond the base.
 *
 * Declared as a `type` alias rather than an empty `interface … extends`
 * to avoid the eslint `@typescript-eslint/no-empty-object-type` rule
 * (CodeRabbit PR #817 feedback). Structurally identical to
 * `BaseForkConfig`; consumers narrow via `ForkName`, not via runtime
 * shape.
 */
export type OsDenominationConfig = BaseForkConfig

/**
 * `nonceEnforcement` fork (audit-sweep batch C): activates per-sender nonce
 * checks at admission and the native forged-edit guard at apply.
 *
 * Pre-fork: admission accepts any nonce, apply runs the shipped edits as
 * written. Bit-identical to legacy for re-sync.
 *
 * Post-fork: admission refuses a nonce at or below the sender's confirmed
 * nonce, apply refuses a native tx whose edits differ from the regenerated
 * set, and a tx hash already in a confirmed block is not applied again.
 * Apply does not compare the nonce itself: that rule, and a failed tx
 * spending its nonce, come with `nonceIntegrity`.
 *
 * No payload beyond the base. Declared as a type alias (not an empty
 * interface) for the same reason as `OsDenominationConfig`.
 */
export type NonceEnforcementConfig = BaseForkConfig

/**
 * `signatureDomain` fork: transaction signatures stop covering the bare
 * `tx.hash` and start covering `demos-tx:v1:<chainId>:<hash>` (see
 * `libs/crypto/txSignaturePreimage.ts`).
 *
 * Pre-fork: the signed bytes are `TextEncoder(tx.hash)` — byte-identical to
 * legacy, so re-sync and old clients keep validating.
 *
 * Post-fork: a signature no longer doubles as a signature over an arbitrary
 * 64-hex message (a wallet asked to sign a "login nonce" can no longer be
 * tricked into signing a transaction), and it is bound to one network, so a
 * transaction cannot be replayed onto another chain that shares the account.
 *
 * Activating it requires signers and verifiers to move together: the node,
 * the SDK and the wallet all derive the preimage from the same helper.
 */
export type SignatureDomainConfig = BaseForkConfig

/**
 * `web2ProofBinding` fork: a web2 identity proof must sign
 * `demos-web2:v1:<context>:<username>:<sender>` instead of the constant
 * `"dw2p"`, so a published proof cannot be reused to claim a handle its
 * signer does not own (see `libs/abstraction/web2/boundMessage.ts`).
 *
 * Pre-fork: both shapes verify, so clients can migrate without a flag day.
 * Post-fork: only the bound shape, and a proof lifted from someone else's
 * post stops verifying.
 *
 * The same height also switches block application to compare web2 account
 * ids in canonical form (the number 42 and the string "42" as one account)
 * in its duplicate, first-connection and points checks; that part is judged
 * at the tip like the other apply-time gates.
 */
export type Web2ProofBindingConfig = BaseForkConfig

/**
 * `xmProofBinding` fork: a cross-chain (xm) identity proof must sign
 * `demos-xm:v1:<chain>:<targetAddress>:<sender>:<issuedAt>`, issued within the
 * last ten minutes, instead of any text the client picks (see
 * `libs/identity/xmProof.ts`).
 *
 * Pre-fork: any signed text verifies, so wallets and SDKs can migrate without
 * a flag day. Post-fork: an old signature by the wallet (a login message,
 * another dapp's challenge) stops being a valid proof, and a proof names the
 * Demos account it was made for. Like `web2ProofBinding` it is an admission
 * policy, judged for the block the proof would land in.
 */
export type XmProofBindingConfig = BaseForkConfig

/**
 * `tlsnProofEnforcement` fork: refuse TLSNotary identity claims the node
 * cannot actually verify.
 *
 * `verifyTLSNotaryPresentation` checks that the presentation is an object
 * holding a long-enough hex string and returns
 * `verifyingKey: "structure-validation-only"` — the cryptography is done in
 * the client, which decides nothing for consensus. Everything else in the
 * claim (`revealedRecv`, `recvHash`, `username`, `userId`) is supplied by the
 * same caller and only checked against itself, so any account can attach any
 * GitHub, Discord or Telegram identity by authoring its own bytes.
 *
 * Active, a `tlsn_identity_assign` is rejected until the node verifies the
 * notary signature itself. Inactive, the legacy structure-only behaviour
 * stays, for test networks that depend on it.
 */
export type TlsnProofEnforcementConfig = BaseForkConfig

/**
 * `atomicWork` fork: lets a transaction carry Work edits (resource-slot
 * CAS, Work attempt, storage put) that apply all-or-nothing, with a
 * receipt the node builds.
 *
 * Dormant by default (`activationHeight: null`): until a height is pinned,
 * every Work edit is refused at apply, so a node carrying the code applies
 * exactly what a node without it does. No payload beyond the base.
 */
export type AtomicWorkConfig = BaseForkConfig

/**
 * `editBinding` fork: a transaction is admitted to a pool and applied by a
 * block only when the edits it ships are exactly the ones the node
 * regenerates from the signed body, for every transaction type, and each edit
 * that names an account acts on the sender's own.
 *
 * Before it, the edits of a non-native transaction were applied as written:
 * a self-signed transaction could carry a balance credit, a vote recorded
 * under another validator or a nonce bump on someone else's account, and
 * every node that applied or synced the block applied them too.
 *
 * Activation at H binds from the block applied on tip H, which is block
 * H + 1. Dormant by default (`activationHeight: null`): until a height is
 * pinned, admission and apply behave exactly as they did, so a node carrying
 * the code agrees with a node without it. A chain started from genesis with
 * this build sets it to 0. No payload beyond the base.
 */
export type EditBindingConfig = BaseForkConfig

/**
 * `nonceIntegrity` fork: one confirmed or failed transaction per sender
 * nonce, enforced where every node reads the same state.
 *
 * - A transaction must ship exactly one nonce edit: +1 on the sender's own
 *   account, not a rollback. Edit-free node transactions ship none. Checked
 *   at gossip, at the consensus merge and before a block applies it.
 * - Apply refuses a transaction whose nonce is not the sender's nonce + 1 on
 *   the state the earlier transactions of the block left.
 * - A transaction that passes that check and then fails in the block still
 *   spends its nonce, so it cannot be signed again for another transaction.
 * - Admission refuses a nonce more than `MEMPOOL_MAX_NONCE_AHEAD` past the
 *   confirmed one and a second pending transaction for the same nonce.
 *
 * Before it, a failed transaction restored its sender's nonce while a later
 * one of the same block still applied, leaving the account one behind the
 * chain and the failed nonce free to be signed again.
 *
 * Activation at H binds from the block applied on tip H, which is block
 * H + 1. Dormant by default (`activationHeight: null`), so a node carrying
 * the code applies existing history exactly as before; a chain started from
 * genesis with this build sets it to 0. No payload beyond the base.
 */
export type NonceIntegrityConfig = BaseForkConfig

/**
 * `quorumParity` fork: a synced block is accepted only with the signatures
 * a producer needs to commit it, 2/3 + 1 of a full committee
 * (`shardSize`), however small the eligible pool at its height is.
 *
 * Before it, sync counted the quorum against min(shardSize, pool): a block
 * whose parent committed a peerlist of two validators was accepted with two
 * signatures, though no honest producer commits below the committee floor.
 *
 * Activation at H applies to block H and later. Dormant by default
 * (`activationHeight: null`), so a node carrying the code syncs existing
 * history exactly as before; a chain started from genesis with this build
 * sets it to 0. No payload beyond the base.
 */
export type QuorumParityConfig = BaseForkConfig

/**
 * `committeeBinding` fork: the committee for block h is a pure function of
 * the chain up to h - 1 (eligible pool, common validator seed, pins), and a
 * block counts only signatures by members of that committee.
 *
 * Before it, the committee was the ranked pool filtered by the forger's own
 * view of who is online, and sync counted signatures from any pool member.
 * With a pool larger than the quorum allows to split, two partitions could
 * each draw a committee, reach 2/3 + 1 of shardSize and finalize different
 * blocks at one height, both accepted by sync.
 *
 * Activation at H applies to block H and later. Dormant by default
 * (`activationHeight: null`), so a node carrying the code agrees with one
 * without it; a chain started from genesis with this build sets it to 0.
 * No payload beyond the base.
 */
export type CommitteeBindingConfig = BaseForkConfig

/**
 * `commitLock` fork: a committee member signs a block twice, a prevote and
 * a precommit, each bound to the height and round, and locks on a block
 * once it holds a proof of lock (2/3 + 1 committee prevotes in one round).
 * A block carries 2/3 + 1 committee precommits of one round.
 *
 * Before it, a member's single signature was both its vote and part of the
 * certificate, so a retried height could certify a second block with the
 * same signers while the first was committed by a member that was then cut
 * off.
 *
 * It relies on the bound committee for its quorum and its overlap argument,
 * so the loader refuses a genesis that schedules it at a height where
 * `committeeBinding` is not active. Activation at H applies to block H and
 * later. Dormant by default (`activationHeight: null`); a chain started from
 * genesis with this build sets it to 0. No payload beyond the base.
 */
export type CommitLockConfig = BaseForkConfig

/**
 * `finalityProofs` fork: block N commits its own height, the Merkle root of
 * block N - 1's transaction results and the hash of block N - 1's validator
 * set, so a client holding a signed block can prove a transaction's outcome
 * offline. The commitments lag one block because a block is voted on before
 * its transactions execute.
 *
 * Activation at H applies to block H and later. Dormant by default
 * (`activationHeight: null`): it adds fields to the hashed block content, and
 * a missing genesis entry hydrates from here. A chain launched from genesis
 * with this build sets 0. No payload beyond the base.
 */
export type FinalityProofsConfig = BaseForkConfig

/**
 * `unpinnedCommittee` fork: no identity is guaranteed a committee seat. The
 * three validator keys in `PINNED_SHARD_IDENTITIES` stop being moved to the
 * front of the committee (and so to the secretary seat) whenever they are
 * eligible; every member is drawn by the seed alone.
 *
 * Activation at H applies to the committee of block H and later. Dormant by
 * default (`activationHeight: null`): the testnet's committees, and so its
 * signatures, depend on the pins. A chain launched from genesis with this
 * build sets 0. No payload beyond the base.
 */
export type UnpinnedCommitteeConfig = BaseForkConfig

/**
 * `identityCarryover` fork: a chain whose genesis carries user data over
 * from another network (identities, points, referrals) without its money.
 *
 * At genesis (active at height 0) the snapshot import refuses any account
 * with a non-zero balance and a manifest whose `balance_sum` is not 0, and
 * a genesis validator list must equal the snapshot's `validators.jsonl`.
 * The import also records every identity it carried over.
 *
 * At apply, from the activation height:
 *  - a first-link award is never paid for an identity the genesis import
 *    carried: its points came over with the account it was linked to;
 *  - a web2 unlink names one platform account by `userId`; a request that
 *    names only a username is resolved to the single link carrying it.
 *
 * Activation at H binds from the block applied on tip H, which is block
 * H + 1. Dormant by default (`activationHeight: null`), so a node carrying
 * the code applies existing history exactly as before. A mainnet genesis
 * sets 0. No payload beyond the base.
 */
export type IdentityCarryoverConfig = BaseForkConfig

/**
 * `stakeApplyChecks` fork: the staking rules hold where the stake is
 * applied, not only at the node that took the transaction in.
 *
 * At apply, from the activation height:
 *  - a stake is taken from the sender's balance (refused when the balance
 *    does not cover it) and recorded as bonded; exit pays the bonded amount
 *    back, once, so a stake that was never debited is never paid out;
 *  - entering the validator set, as a new validator or one that exited,
 *    takes at least the minimum stake and a connection URL;
 *  - an unstake must come from an active validator with no unstake under
 *    way, and is refused when it would leave fewer active validators than
 *    the committee floor, below which no block is forged.
 *
 * Activation at H binds from the block applied on tip H, which is block
 * H + 1. Dormant by default (`activationHeight: null`), so a node carrying
 * the code applies existing history exactly as before. A mainnet genesis
 * sets 0. No payload beyond the base.
 */
export type StakeApplyChecksConfig = BaseForkConfig

/**
 * `tokenStakingGate` fork: the validator set is the genesis list until
 * `tokenStaking` opens token staking. A `validatorStake` or
 * `validatorUnstake` transaction, and a `validatorStake` edit that stakes,
 * unstakes or is an exit flagged `isRollback` in a transaction of any type,
 * is refused at RPC intake, at pool admission and at apply.
 *
 * It refuses what a chain without it accepts, so it is the fork that is
 * scheduled, not the one that opens staking: a genesis that leaves it out
 * keeps staking open, and a build that does not know it refuses to boot on
 * a genesis that schedules it instead of applying stakes its peers refuse.
 *
 * Activation at H binds from the block applied on tip H, which is block
 * H + 1. Dormant by default (`activationHeight: null`), so a node carrying
 * the code applies existing history exactly as before. A mainnet genesis
 * sets 0. No payload beyond the base.
 */
export type TokenStakingGateConfig = BaseForkConfig

/**
 * `tokenStaking` fork: token staking opens by network upgrade. From its
 * activation height a stake or unstake is judged by the staking rules again,
 * as on a chain without `tokenStakingGate`; without that gate it changes
 * nothing.
 *
 * Activation at H binds from the block applied on tip H, which is block
 * H + 1. Dormant by default (`activationHeight: null`). A mainnet genesis
 * sets 0 together with `nftValidatorGating`, so seats open from block 1 and
 * only through an NFT: under that fork a stake of any amount but 0 is
 * refused at intake and at apply, and no DEM is ever bonded. No payload
 * beyond the base.
 */
export type TokenStakingConfig = BaseForkConfig

/**
 * `nftValidatorGating` fork: a validator seat is backed by a Solana node NFT
 * instead of a DEM stake.
 *
 * From the activation height:
 *  - a `validatorStake` that enters the validator set carries an NFT proof
 *    (a finalized Solana transaction, signed by the wallet holding an
 *    allowlisted mint, whose memo names the validator) and stakes 0 DEM; a
 *    stake of any other amount is refused. The pool and the consensus merge
 *    check the proof on Solana; apply checks the allowlist and evicts any
 *    other seat the same mint backs;
 *  - a `validatorChallenge` closes a seat whose NFT a later finalized Solana
 *    transfer moved out of the recorded wallet;
 *  - the four seat transactions pay no gas; pool admission holds a sender
 *    to a few stakes and challenges per minute and in the pool, and keeps a
 *    refused proof or challenge refused for a while without reading Solana
 *    again (src/features/staking/seatAdmission.ts);
 *  - no eviction (challenge, mint rebound to another seat) and no unstake
 *    takes the active set below the committee floor, 2/3 + 1 of shardSize;
 *  - an unstake lock is `NFT_UNSTAKE_LOCK_BLOCKS` blocks;
 *  - a governance vote and the snapshot weight count one per seat.
 *
 * Seats taken before the activation keep their rows and stay seated without
 * an NFT, and the short unstake lock applies to them too. Scheduled at 0,
 * block 0 seats only genesis validators naming an allowlisted mint, its
 * owner and a proof, no mint twice (or `nft_exempt`, test networks only).
 * The node checks that offline and never reads Solana for block 0: the
 * proofs were read once by launch-go-no-go before the genesis was sealed
 * by its hash. Seat transactions stay
 * subject to `tokenStakingGate`, so on a chain with the gate no new seat is
 * taken before `tokenStaking` opens.
 *
 * Activation at H binds from the block applied on tip H, which is block
 * H + 1. Dormant by default (`activationHeight: null`). Mainnet launches
 * with it at 0, with `tokenStaking` at 0 beside it, and launch-go-no-go is
 * NO-GO on a mainnet genesis that does not, or whose validators lack a
 * valid NFT proof. No payload beyond the base.
 */
export type NftValidatorGatingConfig = BaseForkConfig

/**
 * `seatHolderChallenge` fork: verifies `validatorChallenge` current-holder
 * and burn evidence and cross-owner NFT seat rebinds against current Solana
 * account state agreed across at least two distinct endpoint host names.
 *
 * Activation at H binds from the block applied on tip H (block H + 1).
 * Dormant by default (`activationHeight: null`); a mainnet genesis sets 0
 * alongside `nftValidatorGating`. No payload beyond the base.
 */
export type SeatHolderChallengeConfig = BaseForkConfig

/**
 * `l2psSubnetCap` fork: an account holds L2PS nonces in at most
 * L2PS_SUBNETS_PER_ACCOUNT subnets. A settlement batch whose signer would
 * start a nonce past that fails with no edits; transfer intake and the
 * aggregator refuse such a transfer before it is batched.
 *
 * Activation at H binds from the block applied on tip H (block H + 1).
 * Dormant by default: it fails batches a running chain applies, and a
 * missing genesis entry hydrates from here. A mainnet genesis sets 0.
 */
export type L2psSubnetCapConfig = BaseForkConfig

/**
 * `canonicalTxAmounts` fork: once `osDenomination` applies, every amount the
 * hash serializer converts (`amount`, the three fees, balance and
 * validatorStake edit amounts, an escrow edit's `data.amount`) must already
 * be a canonical OS decimal string, or the number 0. A DEM number hashes
 * like its OS string but applies as written, so without this one hash and
 * signature cover two bodies that apply different amounts.
 *
 * Activation at H binds from block H. Dormant by default: blocks already
 * stored may hold the number form. A mainnet genesis sets 0.
 */
export type CanonicalTxAmountsConfig = BaseForkConfig

/**
 * `phaseReplySigning` fork: a member trusts its secretary's answer to a phase
 * report (a refusal, a seed or committee mismatch, a newer round's
 * timestamp) only when the secretary signed it over the member's nonce.
 * Unsigned, such an answer is anyone's on the path between the two, and each
 * of them ends the member's attempt. An answer that fails the check counts
 * as no answer.
 *
 * Activation at H binds from block H. Dormant by default: secretaries older
 * than the signing would read as unreachable. A mainnet genesis sets 0.
 */
export type PhaseReplySigningConfig = BaseForkConfig

/**
 * `l2psBatchSeats` fork: a settlement batch pays the L1 fee it ships, and
 * forging gives the block's settlement seats only to batches that can
 * settle. Before it, apply replaced a batch's fee edits with its settlement
 * edits, so a batch paid nothing, and forging seated copies of one settled
 * record, which apply then failed, ahead of other producers' batches.
 *
 * Activation at H binds from block H. Dormant by default: it changes what a
 * block applies and which batches forging seats. A mainnet genesis sets 0.
 */
export type L2psBatchSeatsConfig = BaseForkConfig

/**
 * `nativeSendBinding` fork: a native send pays the recipient and the amount
 * its signed body names. The payment is applied from the native payload's
 * args, while explorers, receipts and the RPC balance check read
 * `content.to` and `content.amount`; nothing compared them, so a sender
 * could sign a receipt for one payee and pay another.
 *
 * At admission (gossip ingest, consensus merge) and at apply, from the
 * activation height, a native send is refused unless `args[0]` is
 * `content.to` and `args[1]` pays what `content.amount` names. Amounts are
 * compared in ledger units: args are paid as written, while a body number is
 * DEM after osDenomination, as the signature hash reads it.
 *
 * Activation at H binds from the block applied on tip H, which is block
 * H + 1. Dormant by default; a mainnet genesis sets 0. No payload beyond
 * the base.
 */
export type NativeSendBindingConfig = BaseForkConfig

/**
 * `feeBinding` fork: the fee a native transaction carries is the one the
 * network charges. Apply derives the fee edits from the shipped
 * `transaction_fee`, which only the RPC confirm step compared with the
 * network's fee, so a transaction gossiped or merged straight into a pool
 * could pay less, or route the rpc share to an account of its choosing.
 *
 * At admission and at apply, from the activation height, and while
 * `gasFeeSeparation` is active, a native transaction is refused unless each
 * shipped fee component charges what the network computes and it names no
 * `rpc_address`. Compared on what apply deducts: apply charges a component
 * in ledger units as written, so after osDenomination a DEM number would pay
 * a billionth of the fee its hash commits to.
 *
 * From the same height, apply leaves out of a native transaction the flat gas
 * edit the SDK still ships: the fee edits are its whole fee, and the gas, a
 * debit nothing credits, charged it twice and burned 1 DEM of supply per
 * transaction.
 *
 * Activation at H binds from the block applied on tip H, which is block
 * H + 1. Dormant by default; a mainnet genesis sets 0. No payload beyond
 * the base.
 */
export type FeeBindingConfig = BaseForkConfig

/**
 * `feePayerBinding` fork: a transaction's fee is charged to the account whose
 * nonce it spends. A transaction signed with a PQC key names that key as
 * `from` and the account it spends from as `from_ed25519_address`; the fee
 * edits and the confirm fee check named `from`, a key that holds nothing and
 * cannot be sent anything, so confirm refused every such transaction.
 *
 * From the activation height the fee payer is the account of the nonce edit,
 * `from_ed25519_address` (feePayer): at confirm, where the fee is checked
 * against its balance, and at apply, where the fee edits debit it, the edit
 * check regenerates them and a failed transaction is charged them. For an
 * ed25519-signed transaction that account is `from`, as before. A transaction
 * whose `from_ed25519_address` is not a 32-byte hex address is refused at
 * confirm; in a block it gets no fee edits, and the apply-time edit check
 * (under nonceEnforcement) refuses it. That refusal runs only where
 * nonceEnforcement is active, so feePayerBinding should activate at or after
 * it (both are at 0 in the mainnet template and the devnet genesis).
 *
 * Activation at H binds from the block applied on tip H, which is block
 * H + 1. Dormant by default (`activationHeight: null`), so a node carrying
 * the code applies existing history exactly as before; a mainnet genesis
 * sets 0. No payload beyond the base.
 */
export type FeePayerBindingConfig = BaseForkConfig

/**
 * `txShapeBinding` fork: a transaction's signed body has the shape the rules
 * that read it assume, judged before any edit is applied.
 *
 * - A client transaction names `to` and `from` as strings, carries an
 *   `amount` key and a non-negative safe-integer `nonce`. A body without
 *   `amount`, or with an object `to`, hashed one way when signed and was
 *   stored another, so no peer could sync the block that held it.
 * - An identity transaction's `context` is the one its `method` names
 *   (`xm_identity_assign` -> `xm`, `zk_commitmentadd` -> `zk`). The proof is
 *   verified by method and the record stored by context, so a cheap proof
 *   under one method was stored as an unverified claim of another kind.
 * - A d402 payment's payload is `{ to, amount, memo? }`: `to` a canonical
 *   address, `amount` a positive whole number of DEM or a positive OS digit
 *   string, `memo` a string of at most 1024 characters.
 * - A d402 payment is charged its shipped `transaction_fee`, as a native
 *   send is (`chargedFromShippedFee`).
 *
 * Activation at H binds from the block applied on tip H, which is block
 * H + 1. Dormant by default (`activationHeight: null`); a mainnet genesis
 * sets 0. No payload beyond the base.
 */
export type TxShapeBindingConfig = BaseForkConfig
/**
 * `mempoolBalanceCheck` fork: merge and gossip intake (`Mempool.receive`,
 * `Mempool.ingestGossiped`) require a transaction's fee payer (`feePayer`) to
 * hold at least its own signed balance-remove debits (in ledger units: OS once
 * `osDenomination` is active, DEM before) plus the fee apply derives for it at
 * the live tip (`uniformTxFee` included), on top of what the payer's in-window
 * pooled transactions and those admitted earlier in the batch debit; debits on
 * other accounts are not part of this check. A transaction fetched
 * for a released list (or locked candidate rebuild, `rebuild: true`) is skipped.
 *
 * Requires `releasedTxSet`, `blockCaps` and `nonceIntegrity` at its height or
 * earlier (a node refuses to boot otherwise), and is meant to run with
 * `editBinding` (all scheduled at 0 in mainnet and devnet genesis). Activation
 * at H binds from tip H (block H + 1). Dormant by default (`activationHeight:
 * null`); a mainnet genesis sets 0. No payload beyond the base.
 */
export type MempoolBalanceCheckConfig = BaseForkConfig

/**
 * `telegramSenderBinding` fork: a Telegram identity attestation must have
 * been made for the account that submits it. The user's challenge
 * signature inside the attestation (`payload.public_key`) has to be the
 * transaction sender's key.
 *
 * Before it, any account could submit an attestation the bot issued to
 * someone else (they are public once linked) and link that Telegram
 * account to itself. Judged when the proof is verified, both at
 * admission and at apply, at the tip, so a block applied on tip H or later
 * refuses a foreign attestation. Dormant by default; a mainnet genesis sets
 * 0. No payload beyond the base.
 */
export type TelegramSenderBindingConfig = BaseForkConfig

/**
 * `telegramBotKeys` fork: a Telegram attestation counts only when it is
 * signed by one of the bot keys this entry lists (`bots`, ed25519 public
 * keys from the Telegram bot's operators), and never by the account the
 * attestation links. Before it, any genesis account holding 1000 DEM or more
 * counted as a bot, so such an account could attest a Telegram account for
 * itself. Judged at the tip at admission and at apply, like
 * telegramSenderBinding. Dormant by default; a mainnet genesis sets 0 with
 * the bot keys.
 */
export type TelegramBotKeysConfig = BaseForkConfig & { bots?: readonly string[] }

/**
 * `xmRemoveCanonical` fork: removing a cross-chain (xm) identity finds the
 * stored entry by the chain's canonical address form, the same comparison
 * admission uses for duplicates, instead of the client's `isEVM` flag and
 * the raw `targetAddress`.
 *
 * Before it, a remove compared the raw address unless the request said
 * isEVM, so it missed an entry stored lower-cased or under its
 * displayAddress, and a request claiming isEVM on a case-sensitive chain
 * lower-cased both sides and could take an entry that differs from the
 * named one only in case. An apply-time rule, judged at the tip.
 * Dormant by default; a mainnet genesis sets 0. No payload beyond the base.
 */
export type XmRemoveCanonicalConfig = BaseForkConfig

/**
 * `l2psSettlement` fork: an `l2psBatch` moves L1 balances on every node, in
 * the block that carries it, through a settlement record (net change per
 * account, the senders' signed transfer commitments and a PLONK proof that
 * ties them together). Spec: docs/design/l2ps-zk-settlement.md, "Interface v1".
 *
 * Before it, only the entry node applied a batch's edits, from its local
 * `l2ps_proofs` rows, so every other node's balances diverged (DEM-816).
 * Active, that local path is off, a batch without a valid settlement fails
 * with no edits, and members refuse old-format L2PS transfers. Dormant by
 * default; a mainnet genesis sets 0. No payload beyond the base.
 */
export type L2psSettlementConfig = BaseForkConfig

/**
 * `l2psGate` fork: L2PS is off. The four L2PS transaction types
 * (`l2psEncryptedTx`, `l2psBatch`, `l2ps_hash_update`, `subnet`) are refused
 * at RPC intake, pool admission, the consensus merge and apply; the L2PS
 * RPC and peer handlers refuse every request; consensus applies no pending
 * L2PS proof; and the node starts no L2PS service.
 *
 * A pending proof debits the L2 fee from the sender with no credit
 * anywhere, so applying one breaks supply conservation. A network that
 * launches without L2PS sets 0 and lifts it with a later fork once
 * settlement conserves supply. No payload beyond the base.
 */
export type L2psGateConfig = BaseForkConfig

/**
 * `tlsnDisabled` fork: TLSNotary attestation is off. A native `tlsn_request`
 * or `tlsn_store`, or a transaction carrying a `tlsnotary` edit, is refused
 * at RPC intake, pool admission, the consensus merge and apply, before any
 * of its edits run: no fee is charged, nothing is burned and no attestation
 * token is issued. Judged at the tip like the other apply-time gates.
 */
export interface TlsnDisabledConfig extends BaseForkConfig {
    /**
     * Block height from which TLSNotary is accepted again, at least
     * `activationHeight` + 2. Like a notary key's range it is the height of the
     * block itself (`tip + 1`), so a block at `reenableAt` judges its claims
     * with the keys valid at `reenableAt`. Absent, the switch stays on.
     */
    reenableAt?: number
}

/**
 * A notary signing key, in the form the verifier reports `verifyingKey`.
 * `validFrom` / `validUntil` bound the block heights it may sign for: the
 * height of the block a presentation lands in (at admission, the next block)
 * must be at least `validFrom` and below `validUntil`. A key without them is
 * valid wherever the fork is active. A closed key stays listed, so blocks it
 * signed for still verify on resync.
 */
export interface TlsnNotaryKey {
    /** Operator label; names the key in refusals and logs. */
    id: string
    alg: "k256"
    /** 33-byte SEC1 compressed secp256k1 public key, lowercase hex (66 chars). */
    hex: string
    /** First block height the key is valid at. */
    validFrom?: number
    /** First block height the key is no longer valid at. */
    validUntil?: number
}

/** The `tlsnVerified` payload, complete once the loader has accepted it. */
export interface TlsnVerifiedParams {
    /** The notaries whose attestations the node accepts. */
    notaryKeys: readonly TlsnNotaryKey[]
    /** sha256 of the verifier wasm this chain verifies with. */
    verifierWasmSha256: string
    /** Largest presentation, in bytes, the node verifies or stores. */
    maxPresentationBytes: number
    /** How old, in seconds before the block time, an attested connection may be. */
    freshnessWindowSec: number
    /** How far, in seconds, an attested time may lie after the block time. */
    futureSkewSec: number
}

/**
 * `tlsnVerified` fork: the node verifies a TLSNotary presentation itself, in
 * the pinned wasm verifier, against the notary keys listed here, instead of
 * checking its structure only. Keys rotate through a release that schedules a
 * new payload, since governance is dormant at launch: a key is closed with
 * `validUntil`, never removed. `tlsnDisabled`, once scheduled, still refuses
 * every TLSNotary transaction until its `reenableAt`. Dormant by default;
 * a mainnet genesis sets 0 with the keys from the notary key ceremony.
 *
 * The payload may be absent only while the fork is unscheduled (the code
 * default); the loader refuses a scheduled entry without it.
 */
export interface TlsnVerifiedConfig extends BaseForkConfig, Partial<TlsnVerifiedParams> {}

/**
 * `storageFeeSettlement` fork: the storage fee of a Storage Program create or
 * write is credited like a network fee, split between burn and treasury.
 * The SDK builds that fee as a sender debit no edit credits, so each such
 * transaction took the fee out of the total supply while every other fee is
 * credited. The sender still pays it as signed, so the signed edits and
 * their binding are unchanged; only the applied copy gains the credits.
 * Credited where the gas of a non-native transaction is (`gasFeeSeparation`
 * and `feeBinding`), judged at the tip like the other apply-time rules.
 * Dormant by default, so an existing chain replays as applied; a mainnet
 * genesis sets 0. No payload beyond the base.
 */
export type StorageFeeSettlementConfig = BaseForkConfig

/**
 * `referenceBlockRoom10` fork: a transaction's reference block may be up to
 * 10 blocks behind the head instead of 1, and the deep window it can still
 * be included as failed in is 50 blocks instead of 5.
 *
 * With a room of 1 a transaction confirmed at head N had to land in block
 * N + 1 or N + 2, so under load (or a user who takes a few seconds to
 * approve the fee) a large share failed with an expired reference. The room
 * is a consensus rule: the forger's mempool filter, sync verification, the
 * broadcast check and mempool cleanup all read it. Each judges a block on
 * the rule of its own tip, so a block applied on a tip below the activation
 * height verifies with room 1. Replay is refused by the nonce and the
 * signature domain, not by the window. Dormant by default; a mainnet
 * genesis sets 0. No payload beyond the base.
 */
export type ReferenceBlockRoom10Config = BaseForkConfig

/**
 * `keylessWeb2Identity` fork: a `web2_identity_assign` for github, discord
 * or twitter is refused at admission and at apply; those accounts link only
 * through `tlsn_identity_assign`, whose endpoint table gains twitter.
 *
 * The web2 path made every validator fetch the proof (gist, tweet, Discord
 * message) with its own GitHub, Discord and RapidAPI credentials. A
 * validator without them refused links its peers admitted and cost the
 * network consensus rounds, so every operator had to hold third-party API
 * keys. A notarized presentation is checked against keys the genesis pins,
 * with no network call, so validators need no third-party credentials.
 * Telegram links (bot-signed attestation), every identity remove and the
 * links already stored are unchanged. Judged at the chain tip, the parent of
 * the block the transaction lands in, like `tlsnVerified`: a height H refuses
 * from block H + 1. Dormant by default; a mainnet genesis sets 0. No payload
 * beyond the base.
 */
export type KeylessWeb2IdentityConfig = BaseForkConfig

/**
 * `peerlistFloor` fork: an identity enters a block's merged peerlist when
 * `n - q + 1` voters observed it at the parent (4 of 10) instead of `q`, and
 * the committee of every block at a multiple of `POOL_REFRESH_INTERVAL` is
 * drawn from the parent's peerlist united with the peerlists of the
 * previous `POOL_REFRESH_DEPTH` refresh blocks.
 *
 * With the quorum bar, `n - q + 1` colluding members dropped any honest
 * validator by leaving it out of their reports, and a coalition-only pool
 * of `q` or more kept every later committee. The floor needs `q` colluders
 * to drop anyone; the refresh bounds how long a committee of `q` colluders
 * keeps the chain. Applies to the block at the activation height and
 * later. Dormant by default: it changes who is drawn, and a missing genesis
 * entry hydrates from here. A mainnet genesis sets 0. No payload beyond the
 * base. Design: docs/design/peerlist-floor.md.
 */
export type PeerlistFloorConfig = BaseForkConfig

/**
 * `executedTxsOnly` fork: a block no longer lists a pooled transaction
 * whose reference block has left the window, or whose nonce another
 * transaction has used. Both are dropped without a record. Without the fork
 * the forger lists them as failed (the first kind while inside the deep
 * window).
 *
 * From it, the forger leaves both kinds out of the block and drops them from
 * its pool, sync refuses a block that lists one, and after each block a node
 * drops the pooled transactions whose reference block is behind the window
 * of the next block. Their status goes from pending to unknown.
 *
 * Activation at H applies to block H and later; the forger's filters read
 * the block they prepare (tip + 1). Dormant by default (`activationHeight:
 * null`): it changes which transactions a block contains, and a missing
 * genesis entry hydrates from here. A chain launched from genesis with this
 * build sets 0. No payload beyond the base.
 */
export type ExecutedTxsOnlyConfig = BaseForkConfig

/**
 * `zkEnrollmentBinding` fork: a `zk_commitmentadd` enrols an identity
 * commitment only for an account that holds a linked web2 identity for the
 * commitment's provider, one commitment per account and provider and one per
 * linked identity. The row records the account and the linked account id.
 *
 * The commitment hides which identity it stands for, so the node ties
 * enrolment to the account that sends it and to that account's own link.
 * A provider qualifies only while the forks it needs are active
 * (zkEnrollmentProviderRefusal). Commitments
 * enrolled before the fork carry no binding and count for neither limit.
 * Judged at the chain tip, the parent of the block the transaction lands in,
 * like the other identity forks. Dormant by default; a mainnet genesis sets
 * 0. No payload beyond the base.
 */
export type ZkEnrollmentBindingConfig = BaseForkConfig

/**
 * `networkGovernance` fork: admits and applies the two network-upgrade
 * transactions, `networkUpgrade` and `networkUpgradeVote`.
 *
 * Inactive, both types are refused at RPC intake, at pool admission and at
 * apply, and so is a transaction of any type that carries a governance edit.
 * Active, a governance edit is applied only inside a transaction of its own
 * type and only for the account that signed it, so a vote counts for the
 * validator that cast it and a proposal for the validator that made it.
 *
 * Activation at H binds from the block applied on tip H, which is block
 * H + 1. Block H deletes the proposals and votes recorded before H, which
 * only nodes that ran an older binary hold. Dormant by default
 * (`activationHeight: null`) and at launch: the
 * vote weights and quorum rules are not ready for a live network, so a
 * later height-pinned activation turns it on. No payload beyond the base.
 */
export type NetworkGovernanceConfig = BaseForkConfig

/**
 * `txTypeAllowList` fork: a transaction is admitted to a pool by the
 * consensus merge and applied by a block only when its type is one the node
 * implements (`BLOCK_TX_TYPES` in `libs/blockchain/validation/txTypes.ts`).
 *
 * Before it, the SDK gave a transaction of any type the universal gas and
 * nonce edits, so an escrow, contract, token or made-up type was applied as a
 * fee and a nonce with its own effect silently dropped.
 *
 * Activation at H binds from the block applied on tip H, which is block
 * H + 1. Dormant by default (`activationHeight: null`), so a node carrying
 * the code applies existing history exactly as before; a chain started from
 * genesis with this build sets it to 0. No payload beyond the base.
 */
export type TxTypeAllowListConfig = BaseForkConfig

/**
 * `instantMessagingBinding` fork: an `instantMessaging` transaction without
 * edits, the form the signalling server stores a message in, is merged and
 * applied only when every signer field names a validator staked at the tip.
 *
 * Before it, that form paid no fee and spent no nonce whoever signed it, so
 * any key could have such transactions merged into blocks and applied for
 * free. A message that carries the universal gas and nonce edits pays like
 * any transaction and is not affected.
 *
 * Activation at H binds from the block applied on tip H, which is block
 * H + 1. Dormant by default (`activationHeight: null`), so a node carrying
 * the code applies existing history exactly as before; a chain started from
 * genesis with this build sets it to 0. No payload beyond the base.
 */
export type InstantMessagingBindingConfig = BaseForkConfig

/**
 * `genesisTxBinding` fork: a `genesis` transaction belongs to block 0, which
 * every node builds from its own genesis file. A node holds every later
 * block to that rule, at admission and at apply. Block 0 is built as before.
 *
 * Activation at H binds from the block applied on tip H, which is block
 * H + 1. From that block on a round neither selects nor offers a `genesis`
 * row a pool holds from before, and the pool removes it; the choice rests on
 * the block and the row's type alone, so every member makes the same one.
 * Dormant by default (`activationHeight: null`), so a node carrying
 * the code applies existing history exactly as before; a chain started from
 * genesis with this build sets it to 0. No payload beyond the base.
 */
export type GenesisTxBindingConfig = BaseForkConfig

/**
 * `blockCaps` fork: bounds what one block takes from the pool and what one
 * sender holds in it.
 *
 *  - A block takes at most BLOCK_MAX_TXS txs and BLOCK_MAX_CONTENT_BYTES of
 *    canonical tx content, chosen deterministically from the merged pool
 *    (see selectBlockTransactions); the rest stay pooled for later blocks.
 *    A rebuilt locked candidate over either cap is not prevoted.
 *  - The consensus mempool merge holds each sender to the admission cap
 *    (MEMPOOL_MAX_PENDING_PER_SENDER), keeping the sender's lowest nonces,
 *    so every member that has seen the same txs keeps the same ones.
 *  - With committeeBinding active, a non-genesis block's signature map has at most 2 × genesis shardSize keys.
 *
 * Activation at H applies to block H and later; the merge reads the block
 * it prepares (tip + 1). Dormant by default (`activationHeight: null`): it
 * changes which txs a block contains, and a missing genesis entry hydrates
 * from here. A chain launched from genesis with this build sets 0. No
 * payload beyond the base.
 */
export type BlockCapsConfig = BaseForkConfig

/**
 * `canonicalSigners` fork: a block's signatures are matched to its signer
 * set by lowercase identity, and a key written in two cases is one signer
 * that counts once.
 *
 * Before it, identities compared as written: a signature keyed in another
 * case than its pool entry did not count, and a key the validator set
 * listed in two cases could count twice. Sync stores only the counted
 * signatures either way; this fork changes which ones count.
 *
 * Activation at H applies to block H and later. Dormant by default
 * (`activationHeight: null`), so a node carrying the code counts exactly
 * as one without it. A new chain may schedule it at height 0 explicitly;
 * the mainnet genesis template leaves it dormant until it is scheduled.
 * No payload beyond the base.
 */
export type CanonicalSignersConfig = BaseForkConfig

/**
 * `zkProofBudget` fork: a block checks at most ZK_PROOF_CHECKS_PER_BLOCK ZK
 * attestation proofs.
 *
 * An attestation that passes the checks that need no pairing (payload shape,
 * context, unspent nullifier, current Merkle root, a nullifier no earlier
 * transaction of the block has claimed) uses one check of its block, whether
 * its proof then holds or not. Once the block's checks are used, a further
 * such attestation fails like any failed transaction: it spends its nonce,
 * marks no nullifier and can be sent again. Attestations apply in block
 * order, in one group, so every node counts the same ones.
 *
 * Activation at H binds from the block applied on tip H, which is block
 * H + 1. Dormant by default (`activationHeight: null`), so a node carrying
 * the code applies existing history exactly as before; a chain started from
 * genesis with this build sets it to 0. No payload beyond the base.
 */
export type ZkProofBudgetConfig = BaseForkConfig

/**
 * `tlsnProofBudget` fork: a block checks at most
 * TLSN_PRESENTATION_CHECKS_PER_BLOCK TLSNotary presentations, for its
 * `tlsn_store` and `tlsn_identity_assign` transactions together.
 *
 * Before its stores are checked, the block grants its checks to its
 * senders in turns, one transaction per turn in block order, in an order
 * drawn per block from its height; a transaction gets all the checks its
 * store and its links can use or none. A presentation that passes the checks
 * that need no verify (shape, size, hex, the pinned verifier) uses one of
 * its transaction's checks when the verify starts, whether it then holds or
 * not. A transaction without a check left fails without a verify and can be
 * sent again: a store is refused with no edits, a link fails like any failed
 * transaction. The grant depends only on the block, so every node grants
 * the same.
 *
 * Activation at H binds from the block applied on tip H, which is block
 * H + 1. Dormant by default (`activationHeight: null`), so a node carrying
 * the code applies existing history exactly as before; a chain started from
 * genesis with this build sets it to 0. No payload beyond the base.
 */
export type TlsnProofBudgetConfig = BaseForkConfig

/**
 * `zkCanonicalSignals` fork: a ZK attestation's public signals (nullifier,
 * context, Merkle root) count only in their canonical decimal form: digits
 * only, no sign, whitespace or leading zero, below the BN254 field order. An
 * attestation with any other signal fails before the database reads and the
 * proof check, and uses none of the block's proof checks. The context rule,
 * the nullifier record and the proof check read the same values.
 *
 * Admission refuses such an attestation whatever the schedule; the fork
 * decides block apply. Activation at H binds from the block applied on tip
 * H, which is block H + 1. Dormant by default (`activationHeight: null`), so
 * a node carrying the code applies existing history exactly as before; a
 * chain started from genesis with this build sets it to 0. No payload beyond
 * the base.
 */
export type ZkCanonicalSignalsConfig = BaseForkConfig

/**
 * `releasedTxSet` fork: every committee member forges the round's block
 * from one ordered transaction list, the one the secretary released for the
 * round, as it already forges with the secretary's timestamp and peerlist.
 *
 *  - Each member judges its own pool as before and reports phase 4; the
 *    secretary's phase 4 greenlight carries the list it judged.
 *  - A member whose own list is the same forges it. Otherwise it reads the
 *    listed transactions from its pool, fetches the ones it lacks from the
 *    committee through its own admission checks, and forges the list only
 *    if its own rules give exactly that block; if not, it signs nothing in
 *    that attempt.
 *  - A block a commit lock binds is rebuilt from the lock as before.
 *
 * The list is bounded by the block cap and names each transaction once, so
 * the rule applies only where `blockCaps` and `nonceIntegrity` do (see
 * releasedTxSetGate). Activation at H applies to block H and later. Dormant
 * by default (`activationHeight: null`): it changes what members sign, and
 * a missing genesis entry hydrates from here. A chain launched from genesis
 * with this build sets 0. No payload beyond the base.
 */
export type ReleasedTxSetConfig = BaseForkConfig

/**
 * `identityQuorum` fork: a block takes an identity transaction whose proof
 * only admission judges (a provider score, a web2 post, a cross-chain
 * signature) only when a quorum of the committee holds it.
 *
 * Under the fork a member's merge request vouches for the transactions of
 * that kind it carries, and a round forges with one only when 2/3 + 1 of
 * the committee vouched for it; a member whose own check refused it then
 * pools it from a voucher's copy. Below that the transaction stays pooled
 * where it is held, is offered again every round, and is left out of the
 * block.
 *
 * Activation at H applies to the round that forges block H. Dormant by
 * default (`activationHeight: null`): it changes which txs a member forges
 * with, so every member must switch at the same height, and a missing
 * genesis entry hydrates from here. A chain launched from genesis with this
 * build sets 0. No payload beyond the base.
 */
export type IdentityQuorumConfig = BaseForkConfig

/**
 * `l2psSettlementBinding` fork: a native transaction whose payload carries
 * `l2ps_uid` or `settlement`, the inner transaction of an L2PS transfer, is
 * accepted only through settlement. Pool admission and the consensus merge
 * refuse it, and a block that carries one fails it with no edits. RPC and
 * gossip intake refuse it whatever the forks say (clientTxTypeRefusal). A
 * settlement batch is an `l2psBatch`, not a native transaction, so it applies
 * as before.
 *
 * Activation at H binds from the block applied on tip H, which is block
 * H + 1. Dormant by default: it fails transactions a running chain applies,
 * and a missing genesis entry hydrates from here. A mainnet genesis sets 0.
 * No payload beyond the base.
 */
export type L2psSettlementBindingConfig = BaseForkConfig

/**
 * `secretaryPassOver` fork: each attempt at a height has a target, the first
 * member of the bound committee (of the parent block), in its order, that a
 * quorum of it has not signed as passed over there in the current lap. A
 * member whose attempt ends without that height's block signs that its
 * target is passed over, whichever member it followed, and exchanges its
 * statements with the committee. Once a quorum signed (the quorum a block
 * needs) the next member is the target; a lap ends once every member is
 * passed over. The secretary is the base draw among live members not passed
 * over; if none is left, the attempt has no live secretary and only passes
 * the target over (the lap then moves on). So a member can lead several
 * attempts before it is the target. A secretary replaced inside an attempt is
 * replaced as before.
 * Applies where `committeeBinding` does. Activation at H binds from block
 * H + 1 (on tip H). Dormant by default (`activationHeight: null`): it changes
 * which secretary members follow; a missing genesis entry hydrates from here.
 * A chain launched from genesis with this build sets 0. No payload.
 */
export type SecretaryPassOverConfig = BaseForkConfig

/**
 * `committeeEvidence` fork (docs/design/committee-evidence.md): the round's
 * merged peerlist travels with the signed member reports it was tallied
 * from, and every member checks it against exactly those reports; the
 * secretary is the attempt's pass-over target, with no substitute chosen
 * from a member's own view. Applies where `committeeBinding` and
 * `secretaryPassOver` do. Activation at H binds from block H + 1 (on tip H).
 * Dormant by default: it changes the consensus messages and which secretary
 * members follow. A chain launched from genesis with this build sets 0.
 */
export type CommitteeEvidenceConfig = BaseForkConfig

/**
 * `storageMetadataCap` fork: a Storage Program's metadata, which the fee
 * does not price, takes at most STORAGE_PROGRAM_METADATA_MAX_BYTES, both as
 * a create or write sends it and as the stored object after a write merges
 * it in. Checked at confirm, pool admission and block apply. Dormant by
 * default: it refuses what a block could apply before. A chain launched
 * from genesis with this build sets 0.
 */
export type StorageMetadataCapConfig = BaseForkConfig

/**
 * `storageAclCap` fork: a Storage Program ACL, which the fee does not price
 * and every read matches against, keeps the shape and bounds of
 * storageAclRules (at most 8 KiB and 128 entries, entries in lowercase hex)
 * on create and on updateAcl. Checked at confirm, pool admission and block
 * apply. Dormant by default: it refuses what a block could apply before. A
 * chain launched from genesis with this build sets 0.
 */
export type StorageAclCapConfig = BaseForkConfig

/**
 * `uniformTxFee` fork: every transaction that pays gas pays its bound
 * `transaction_fee` (network fee + RPC fee), as a native send does under
 * `gasFeeSeparation` and `feeBinding`, instead of the SDK's flat 1 DEM gas
 * edit. The gas edit is left out where the fee edits replace it, and a
 * Storage Program fee is still credited. Gasless transactions (identity, d402
 * before `txShapeBinding`, validator seats under `nftValidatorGating`, a Work
 * replay) pay nothing, as before. Applies only where `gasFeeSeparation` and
 * `feeBinding` are both active. Activation at H binds from block H + 1 (on
 * tip H). Dormant by default (`activationHeight: null`): it changes what a
 * block debits, and a missing genesis entry hydrates from here. A mainnet
 * genesis sets 0. No payload.
 */
export type UniformTxFeeConfig = BaseForkConfig

/**
 * `ed25519SmallOrderRefusal` fork: a block's transactions are judged with
 * the ed25519 refusal of src/libs/crypto/ed25519Refusal.ts. A signature by a
 * key of small order, or with S zero or not below L, does not verify, so a
 * block carrying one is invalid. At apply, a settlement transfer signature or
 * Work authorization judged by the same rule fails its transaction, as any
 * signature that does not verify there does.
 *
 * Admission refuses them on every height; this fork decides only what a
 * block may carry (verifyBlockTxSignatures, sync, the forger's check of
 * PQC-only transactions, a rebuilt block) and how its settlement batches and
 * Work transactions apply. Activation at H applies to block H
 * and later. Dormant by default (`activationHeight: null`), so a node
 * carrying the code judges existing blocks as before; a chain launched from
 * genesis with this build sets 0. No payload beyond the base.
 */
export type Ed25519SmallOrderRefusalConfig = BaseForkConfig

/**
 * `gasFeeSeparation` fork (DEM-665): splits the single lump-sum gas fee
 * into three components (network / rpc / additional) with distinct
 * distribution rules, plus a new special-ops rule for TLSN.
 *
 * Payload:
 *  - `treasuryAddress`: ed25519 public key (lowercase hex, `0x` + 64 hex
 *    chars = 66 chars total) that receives the treasury portion of every
 *    fee distribution. Consensus-significant — must match across all
 *    validators. Phase 1 is immutable fork-payload; a future epic may
 *    migrate ownership to governance.
 *
 * Burn address is a code constant (`0x` + 64 zeros), NOT in genesis —
 * it never rotates. Distribution percentages live in NetworkParameters
 * (governable from day 1 with tight bounds + sum-100 invariant).
 */
export interface GasFeeSeparationConfig extends BaseForkConfig {
    treasuryAddress: string
}

/**
 * Discriminated union over all known fork configs. The discriminant is
 * the key in `Record<ForkName, ForkConfig>` (not a tag on the value),
 * so consumers narrow by reading via `forkConfig.gasFeeSeparation` etc.
 */
export type ForkConfig =
    | OsDenominationConfig
    | GasFeeSeparationConfig
    | NonceEnforcementConfig
    | SignatureDomainConfig
    | Web2ProofBindingConfig
    | XmProofBindingConfig
    | TlsnProofEnforcementConfig
    | AtomicWorkConfig
    | EditBindingConfig
    | NonceIntegrityConfig
    | QuorumParityConfig
    | CommitteeBindingConfig
    | CommitLockConfig
    | FinalityProofsConfig
    | UnpinnedCommitteeConfig
    | IdentityCarryoverConfig
    | NetworkGovernanceConfig
    | TxTypeAllowListConfig
    | InstantMessagingBindingConfig
    | GenesisTxBindingConfig
    | NativeSendBindingConfig
    | FeeBindingConfig
    | BlockCapsConfig
    | CanonicalSignersConfig
    | TokenStakingGateConfig
    | TokenStakingConfig
    | NftValidatorGatingConfig
    | TelegramSenderBindingConfig
    | TelegramBotKeysConfig
    | XmRemoveCanonicalConfig
    | L2psSettlementConfig
    | L2psGateConfig
    | TlsnDisabledConfig
    | TlsnVerifiedConfig
    | ZkProofBudgetConfig
    | IdentityQuorumConfig
    | Ed25519SmallOrderRefusalConfig
    | TlsnProofBudgetConfig
    | ZkCanonicalSignalsConfig

/**
 * Centralized registry of known fork names. Keeping this as a literal union
 * means typos surface at compile time rather than being silently treated as
 * "unknown fork → inactive".
 */
export type ForkName =
    | "osDenomination"
    | "gasFeeSeparation"
    | "nonceEnforcement"
    | "signatureDomain"
    | "web2ProofBinding"
    | "xmProofBinding"
    | "tlsnProofEnforcement"
    | "atomicWork"
    | "editBinding"
    | "nonceIntegrity"
    | "quorumParity"
    | "committeeBinding"
    | "commitLock"
    | "finalityProofs"
    | "unpinnedCommittee"
    | "identityCarryover"
    | "stakeApplyChecks"
    | "networkGovernance"
    | "txTypeAllowList"
    | "instantMessagingBinding"
    | "genesisTxBinding"
    | "nativeSendBinding"
    | "feeBinding"
    | "blockCaps"
    | "canonicalSigners"
    | "tokenStakingGate"
    | "tokenStaking"
    | "telegramSenderBinding"
    | "xmRemoveCanonical"
    | "l2psSettlement"
    | "l2psGate"
    | "tlsnDisabled"
    | "storageFeeSettlement"
    | "referenceBlockRoom10"
    | "nftValidatorGating"
    | "executedTxsOnly"
    | "tlsnVerified"
    | "keylessWeb2Identity"
    | "peerlistFloor"
    | "zkProofBudget"
    | "zkEnrollmentBinding"
    | "releasedTxSet"
    | "identityQuorum"
    | "l2psSettlementBinding"
    | "secretaryPassOver"
    | "ed25519SmallOrderRefusal"
    | "tlsnProofBudget"
    | "zkCanonicalSignals"
    | "feePayerBinding"
    | "txShapeBinding"
    | "committeeEvidence"
    | "storageMetadataCap"
    | "storageAclCap"
    | "uniformTxFee"
    | "mempoolBalanceCheck"
    | "seatHolderChallenge"
    | "l2psSubnetCap"
    | "canonicalTxAmounts"
    | "phaseReplySigning"
    | "l2psBatchSeats"
    | "telegramBotKeys"
    | "tlsnRefusalAccounting"

/**
 * Per-fork type map. Used by the loader and gates to narrow the union by
 * fork name without runtime type checks.
 */
export interface ForkConfigByName {
    osDenomination: OsDenominationConfig
    gasFeeSeparation: GasFeeSeparationConfig
    nonceEnforcement: NonceEnforcementConfig
    signatureDomain: SignatureDomainConfig
    web2ProofBinding: Web2ProofBindingConfig
    xmProofBinding: XmProofBindingConfig
    tlsnProofEnforcement: TlsnProofEnforcementConfig
    atomicWork: AtomicWorkConfig
    editBinding: EditBindingConfig
    nonceIntegrity: NonceIntegrityConfig
    quorumParity: QuorumParityConfig
    committeeBinding: CommitteeBindingConfig
    commitLock: CommitLockConfig
    finalityProofs: FinalityProofsConfig
    unpinnedCommittee: UnpinnedCommitteeConfig
    identityCarryover: IdentityCarryoverConfig
    stakeApplyChecks: StakeApplyChecksConfig
    networkGovernance: NetworkGovernanceConfig
    txTypeAllowList: TxTypeAllowListConfig
    instantMessagingBinding: InstantMessagingBindingConfig
    genesisTxBinding: GenesisTxBindingConfig
    nativeSendBinding: NativeSendBindingConfig
    feeBinding: FeeBindingConfig
    blockCaps: BlockCapsConfig
    canonicalSigners: CanonicalSignersConfig
    tokenStakingGate: TokenStakingGateConfig
    tokenStaking: TokenStakingConfig
    telegramSenderBinding: TelegramSenderBindingConfig
    xmRemoveCanonical: XmRemoveCanonicalConfig
    l2psSettlement: L2psSettlementConfig
    l2psGate: L2psGateConfig
    tlsnDisabled: TlsnDisabledConfig
    storageFeeSettlement: StorageFeeSettlementConfig
    referenceBlockRoom10: ReferenceBlockRoom10Config
    nftValidatorGating: NftValidatorGatingConfig
    executedTxsOnly: ExecutedTxsOnlyConfig
    tlsnVerified: TlsnVerifiedConfig
    keylessWeb2Identity: KeylessWeb2IdentityConfig
    peerlistFloor: PeerlistFloorConfig
    zkProofBudget: ZkProofBudgetConfig
    zkEnrollmentBinding: ZkEnrollmentBindingConfig
    releasedTxSet: ReleasedTxSetConfig
    identityQuorum: IdentityQuorumConfig
    l2psSettlementBinding: L2psSettlementBindingConfig
    secretaryPassOver: SecretaryPassOverConfig
    ed25519SmallOrderRefusal: Ed25519SmallOrderRefusalConfig
    tlsnProofBudget: TlsnProofBudgetConfig
    zkCanonicalSignals: ZkCanonicalSignalsConfig
    feePayerBinding: FeePayerBindingConfig
    txShapeBinding: TxShapeBindingConfig
    committeeEvidence: CommitteeEvidenceConfig
    storageMetadataCap: StorageMetadataCapConfig
    storageAclCap: StorageAclCapConfig
    uniformTxFee: UniformTxFeeConfig
    mempoolBalanceCheck: MempoolBalanceCheckConfig
    seatHolderChallenge: SeatHolderChallengeConfig
    l2psSubnetCap: L2psSubnetCapConfig
    canonicalTxAmounts: CanonicalTxAmountsConfig
    phaseReplySigning: PhaseReplySigningConfig
    l2psBatchSeats: L2psBatchSeatsConfig
    telegramBotKeys: TelegramBotKeysConfig
    tlsnRefusalAccounting: BaseForkConfig
}

/**
 * Placeholder treasury address used when no genesis payload is supplied.
 * DEM-665: chain-wipe operators replace this with the real treasury hex
 * before sealing genesis. A node booting with the placeholder treasury
 * is bit-identical to a pre-fork node only while
 * `gasFeeSeparation.activationHeight === null` — once active, treasury
 * fees would land here, so it MUST be replaced before activation.
 *
 * Format: lowercase hex, `0x` + 64 zero hex digits. Same shape (and the
 * same value, deliberately) as the burn address constant in
 * `migrations/gasFeeSeparation.ts`. Distinguishing the two by value is
 * intentional in production genesis; sharing the zero address in the
 * placeholder is purely a syntactic default — the loader rejects this
 * value when `activationHeight !== null`.
 */
export const PLACEHOLDER_TREASURY_ADDRESS =
    "0x" + "0".repeat(64)

/**
 * Forks this build no longer schedules because their rule always holds. A
 * genesis may still list one at height 0, the height it always had.
 */
export const ALWAYS_ON_FORKS: Readonly<Record<string, true>> = Object.freeze({
    canonicalAddresses: true,
})

/**
 * Chain ids of the testnet (data/genesis.json) and the devnets. Signatures
 * bind to the chain id once signatureDomain is on, so a mainnet that shares
 * one would accept transactions signed for that network.
 */
export const NON_MAINNET_CHAIN_IDS: readonly number[] = [1, 1337]

/**
 * Default fork configuration.
 *
 * `osDenomination` defaults to `activationHeight: 0` — fresh chains
 * boot post-fork by default. Rationale: every Demos chain shipped via
 * `./run -b true` / `wipe_and_reboot.sh` / docker --clean is a brand-new
 * chain with no pre-fork peers to maintain wire compatibility with. The
 * previous default (`null`) was a backwards-compatibility hedge for the
 * incentives-campaign testnet that crossed the fork mid-flight; that
 * window has closed. Operators upgrading an existing pre-fork chain
 * MUST still pin `activationHeight: <future block>` explicitly in
 * `data/genesis.json.forks.osDenomination` and roll the upgrade in
 * lock-step with their peers — overriding the default to `null` is
 * supported and remains the safe path for a live cross-fork upgrade.
 *
 * `gasFeeSeparation` stays inactive by default because its activation
 * also requires a real treasury address — the placeholder zero address
 * is rejected by the loader when `activationHeight !== null`. Operators
 * who want this fork active on a fresh chain set both fields explicitly.
 *
 * Genesis can override any entry via `genesisData.forks`.
 */
export const DEFAULT_FORK_CONFIG: ForkConfigByName = {
    osDenomination: {
        activationHeight: 0,
        description:
            "DEM→OS denomination change. amount field becomes OS string.",
    },
    gasFeeSeparation: {
        // Active from genesis on fresh chains (mirrors osDenomination /
        // nonceEnforcement height-0 default). Requires a REAL treasury — the
        // loader rejects the placeholder zero address when activationHeight is
        // set, to avoid routing fees into the burn address. Genesis may
        // override both fields per deployment.
        activationHeight: 0,
        description:
            "Gas fee separation (DEM-665). Splits gas into network/rpc/additional " +
            "components with per-component burn/treasury/rpc-operator distribution.",
        treasuryAddress:
            "0xc1b0048492ab1496b94413c9b7b24a89c19552ca7d18d85a8b2d0ca733d8eaa3",
    },
    tlsnProofEnforcement: {
        // Inactive by default, and deliberately so. A running chain's genesis
        // predates this entry, and a missing entry hydrates from here — so a
        // height-0 default would switch the rule on the moment the binary is
        // upgraded. Every presentation the current verifier produces carries
        // the structure-only marker, which means every TLSN identity
        // assignment on that chain would start failing, with no coordination
        // and no way back short of a downgrade. A fresh chain that wants the
        // rule from block 0, and a live chain that has scheduled its
        // switchover, both say so in genesis.
        activationHeight: null,
        description:
            "Reject TLSNotary identity claims while the node only structure-checks the " +
            "presentation — the claim's own bytes are the only evidence behind it.",
    },
    web2ProofBinding: {
        // Inactive by default: the bound shape has to be out in clients
        // before proofs signed the old way stop verifying.
        activationHeight: null,
        description:
            "Web2 identity proofs sign demos-web2:v1:<context>:<username>:<sender>, " +
            "so a published proof cannot be reused to claim another handle.",
    },
    xmProofBinding: {
        // Inactive by default: wallets and SDKs have to sign the bound
        // message before proofs signed the old way stop verifying.
        activationHeight: null,
        description:
            "Cross-chain identity proofs sign demos-xm:v1:<chain>:<address>:<sender>:<issuedAt>, " +
            "so an old signature by the wallet cannot be replayed as a proof.",
    },
    signatureDomain: {
        // Inactive by default even on fresh chains: every signer in the
        // ecosystem (node, SDK, wallet) has to ship the new preimage before a
        // chain switches, or in-flight transactions stop verifying. Set an
        // explicit height once the clients are out.
        activationHeight: null,
        description:
            "Transaction signatures cover demos-tx:v1:<chainId>:<hash> instead of the " +
            "bare hash: a message signature can no longer stand in for a transaction " +
            "signature, and a transaction cannot replay onto another chain.",
    },
    nonceEnforcement: {
        // Active from genesis on fresh chains (audit C5). Mirrors
        // osDenomination's height-0 default: a brand-new chain boots fully
        // post-fork. Genesis can still override per-deployment. Existing
        // chains that need a coordinated mid-chain activation set an explicit
        // future height in their genesis instead.
        activationHeight: 0,
        description:
            "Per-sender nonce checks at admission (audit-sweep batch C + C5): a nonce at or " +
            "below the confirmed one is refused. Paired with the native forged-edit guard and " +
            "confirmed-tx-hash uniqueness at apply time.",
    },
    atomicWork: {
        // Dormant everywhere, including fresh chains: the substrate is not
        // yet conformant, so activation is an explicit operator decision.
        activationHeight: null,
        description:
            "Atomic Works: Work edits (resource-slot CAS, attempt, receipt, " +
            "storage put) applied all-or-nothing in one transition.",
    },
    editBinding: {
        // Dormant by default, like every rule that refuses traffic a running
        // chain accepts today: a missing genesis entry hydrates from here, so
        // a height-0 default would switch it on at the binary upgrade with no
        // height agreed. A chain launched from genesis with this build sets 0.
        activationHeight: null,
        description:
            "Apply refuses a transaction whose edits differ from the ones regenerated " +
            "from its signed body, and an edit that acts on an account other than the sender's.",
    },
    nonceIntegrity: {
        // Dormant by default: it changes which transactions of a block apply
        // and what a failed one leaves, and a missing genesis entry hydrates
        // from here. A chain launched from genesis with this build sets 0.
        activationHeight: null,
        description:
            "Apply refuses a nonce that is not the sender's next one, a failed transaction " +
            "still spends its nonce, and every transaction ships exactly one +1 nonce edit on its sender.",
    },
    quorumParity: {
        // Dormant by default: blocks already on a running chain were synced
        // under the pool-relative quorum, and a missing genesis entry
        // hydrates from here. A chain launched from genesis with this build
        // sets 0.
        activationHeight: null,
        description:
            "Sync accepts a block only with 2/3 + 1 of a full committee's signatures, " +
            "the same quorum a producer needs to commit it.",
    },
    committeeBinding: {
        // Dormant by default: the committee rule changes which signatures
        // count, and a missing genesis entry hydrates from here. A chain
        // launched from genesis with this build sets 0.
        activationHeight: null,
        description:
            "The committee for a block is drawn from chain data alone, and only its " +
            "members' signatures count toward the block's quorum.",
    },
    commitLock: {
        // Dormant by default: it changes what a block's signatures sign, and
        // a missing genesis entry hydrates from here. A chain launched from
        // genesis with this build sets 0, together with committeeBinding.
        activationHeight: null,
        description:
            "Members prevote and precommit with the height and round in the signed message, " +
            "lock on a block with a proof of lock, and a block carries one round's precommits.",
    },
    finalityProofs: {
        // Dormant by default: it changes the hashed block content, and a
        // missing genesis entry hydrates from here. A chain launched from
        // genesis with this build sets 0.
        activationHeight: null,
        description:
            "A block commits its height, the result root of its parent's transactions and " +
            "the hash of its parent's validator set, so finality can be proven offline.",
    },
    identityCarryover: {
        // Dormant by default: it changes which first-link awards a block pays
        // and which links an unlink removes, and a missing genesis entry
        // hydrates from here. A mainnet genesis sets 0.
        activationHeight: null,
        description:
            "Genesis imports user data without balances, imported identities pay no " +
            "first-link award, and a web2 unlink removes one platform account by userId.",
    },
    stakeApplyChecks: {
        // Dormant by default: it changes what a stake, unstake and exit do to
        // balances and validator rows, and a missing genesis entry hydrates
        // from here. A mainnet genesis sets 0.
        activationHeight: null,
        description:
            "Apply debits a stake from the balance and refunds it once at exit, checks the " +
            "minimum stake on entry, and refuses an unstake below the committee floor.",
    },
    networkGovernance: {
        // Dormant by default and at launch: a missing genesis entry hydrates
        // from here, so governance stays off until a height is agreed.
        activationHeight: null,
        description:
            "Admit and apply networkUpgrade and networkUpgradeVote transactions, each " +
            "governance edit bound to the account that signed it.",
    },
    txTypeAllowList: {
        // Dormant by default: a missing genesis entry hydrates from here, so a
        // running chain keeps applying its history as before.
        activationHeight: null,
        description:
            "Admit and apply only the transaction types the node implements; escrow, " +
            "contract, token and unknown types are refused instead of applied as a fee.",
    },
    instantMessagingBinding: {
        // Dormant by default: a missing genesis entry hydrates from here, so a
        // running chain keeps applying its history as before.
        activationHeight: null,
        description:
            "A fee-free instantMessaging transaction (no edits) is merged and applied only " +
            "when a validator staked at the tip signed it.",
    },
    genesisTxBinding: {
        // Dormant by default: a missing genesis entry hydrates from here, so a
        // running chain keeps applying its history as before. A chain launched
        // from genesis with this build sets 0.
        activationHeight: null,
        description: "A genesis transaction belongs to block 0 only.",
    },
    nativeSendBinding: {
        // Dormant by default: it changes which transactions a block applies,
        // and a missing genesis entry hydrates from here. A mainnet genesis
        // sets 0.
        activationHeight: null,
        description:
            "A native send pays the recipient and amount its signed body names: its args " +
            "must equal content.to and content.amount.",
    },
    feeBinding: {
        // Dormant by default, as above. A mainnet genesis sets 0.
        activationHeight: null,
        description:
            "A native transaction's shipped fee equals the network fee and names no " +
            "rpc_address, checked at admission and apply, not only at RPC confirm.",
    },
    blockCaps: {
        // Dormant by default: it changes which txs a block contains, and a
        // missing genesis entry hydrates from here. A chain launched from
        // genesis with this build sets 0.
        activationHeight: null,
        description:
            "A block takes a bounded, deterministic share of the pool by tx count and " +
            "content bytes, and the mempool merge holds each sender to the admission cap. " +
            "With committeeBinding active, a non-genesis block's signature map has at most 2 × genesis shardSize keys.",
    },
    canonicalSigners: {
        // Dormant by default: it changes which signatures count toward a
        // block's quorum, and a missing genesis entry hydrates from here. A
        // new chain may schedule it at height 0 explicitly; the mainnet
        // genesis template leaves it dormant until it is scheduled.
        activationHeight: null,
        description:
            "A block's signatures match its signer set by lowercase identity, and a key " +
            "written in two cases counts once.",
    },
    tokenStakingGate: {
        // Dormant by default: it refuses stakes a running chain accepts, and a
        // missing genesis entry hydrates from here, so a running chain keeps
        // staking open. A mainnet genesis sets 0.
        activationHeight: null,
        description:
            "Validators come from the genesis list: validatorStake and validatorUnstake " +
            "are refused until tokenStaking opens token staking.",
    },
    tokenStaking: {
        // Dormant by default: a missing genesis entry hydrates from here. A
        // mainnet genesis sets 0 beside nftValidatorGating, which takes every
        // seat by NFT. Changes nothing without tokenStakingGate.
        activationHeight: null,
        description:
            "Token staking opens by network upgrade: validatorStake and validatorUnstake " +
            "are admitted and applied again under tokenStakingGate.",
    },
    unpinnedCommittee: {
        // Dormant by default: a missing genesis entry hydrates from here, and
        // the testnet's committees still put the pinned identities first. A
        // chain launched from genesis with this build sets 0.
        activationHeight: null,
        description:
            "No identity is guaranteed a committee seat: the pinned validator keys are " +
            "drawn by the seed like every other member.",
    },
    telegramSenderBinding: {
        // Dormant by default: it changes which identity edits a block
        // applies, and a missing genesis entry hydrates from here. A mainnet
        // genesis sets 0.
        activationHeight: null,
        description:
            "A Telegram identity attestation links only to the account whose key " +
            "signed its challenge, the transaction sender.",
    },
    xmRemoveCanonical: {
        // Dormant by default: it changes which entry an xm remove takes, and a
        // missing genesis entry hydrates from here. A mainnet genesis sets 0.
        activationHeight: null,
        description:
            "An xm identity remove finds the stored entry by the chain's canonical " +
            "address form, as admission compares them.",
    },
    l2psSettlement: {
        // Dormant by default: it changes the balances an l2psBatch moves, and
        // a missing genesis entry hydrates from here. A mainnet genesis sets 0.
        activationHeight: null,
        description:
            "An l2psBatch settles on every node through a proven net-change record; " +
            "the entry node's local L2PS proof path is off.",
    },
    l2psGate: {
        // Dormant by default: it refuses traffic a running chain accepts, and
        // a missing genesis entry hydrates from here. A mainnet genesis that
        // launches without L2PS sets 0.
        activationHeight: null,
        description:
            "L2PS is off: its transaction types are refused at every layer, its handlers " +
            "refuse, no pending proof applies and no L2PS service starts.",
    },
    tlsnDisabled: {
        // Dormant by default, as above. A mainnet genesis that launches
        // without TLSNotary sets 0.
        activationHeight: null,
        description:
            "TLSNotary is off: tlsn_request and tlsn_store are refused before any edit " +
            "applies, so no fee is charged and no attestation token is issued.",
    },
    storageFeeSettlement: {
        // Dormant by default: it changes the balances a Storage Program
        // create or write leaves, and a missing genesis entry hydrates from
        // here. A mainnet genesis sets 0.
        activationHeight: null,
        description:
            "A Storage Program storage fee is credited like a network fee, split between " +
            "burn and treasury, so it no longer leaves the total supply.",
    },
    referenceBlockRoom10: {
        // Dormant by default: it changes which transactions a block may hold
        // as confirmed, and a missing genesis entry hydrates from here. A
        // mainnet genesis sets 0.
        activationHeight: null,
        description:
            "A transaction's reference block may be up to 10 blocks behind the head " +
            "(deep window 50) instead of 1 (deep window 5).",
    },
    nftValidatorGating: {
        // Dormant by default: it changes who may take a seat and what a seat
        // costs, and a missing genesis entry hydrates from here, so a running
        // chain keeps its staking rules. A mainnet genesis sets 0.
        activationHeight: null,
        description:
            "A validator seat is backed by an allowlisted Solana node NFT: entering takes " +
            "an NFT proof and 0 DEM, a challenge evicts a seat whose NFT moved, seat " +
            "transactions pay no gas and a vote counts one per seat.",
    },
    executedTxsOnly: {
        // Dormant by default: it changes which transactions a block lists,
        // and a missing genesis entry hydrates from here. A mainnet genesis
        // sets 0.
        activationHeight: null,
        description:
            "A block no longer lists a transaction whose reference block has expired or " +
            "whose nonce is used: it is dropped from the pool, not recorded as failed.",
    },
    tlsnVerified: {
        // Dormant by default and without keys: a node cannot verify a
        // presentation without the notary keys the chain agreed on, and a
        // missing genesis entry hydrates from here. A mainnet genesis sets 0
        // with its payload.
        activationHeight: null,
        description:
            "TLSNotary presentations are verified by the node in the pinned wasm verifier " +
            "against the notary keys of the fork payload.",
    },
    keylessWeb2Identity: {
        // Dormant by default: it refuses links a running chain admits, and a
        // missing genesis entry hydrates from here. A mainnet genesis sets 0.
        activationHeight: null,
        description:
            "GitHub, Discord and Twitter accounts link only through TLSNotary; the web2 " +
            "proof path that needed validator API keys refuses them.",
    },
    peerlistFloor: {
        // Dormant by default: it changes which committee signs a block, and a
        // missing genesis entry hydrates from here. A mainnet genesis sets 0.
        activationHeight: null,
        description:
            "An identity enters the merged peerlist with n - q + 1 observations instead of q, " +
            "and every refresh height draws its committee from the recent refresh blocks' peerlists too.",
    },
    zkProofBudget: {
        // Dormant by default: it changes which attestations of a block
        // apply, and a missing genesis entry hydrates from here. A mainnet
        // genesis sets 0.
        activationHeight: null,
        description:
            "A block checks a bounded number of ZK attestation proofs; attestations " +
            "past the bound fail without a proof check and can be sent again.",
    },
    zkEnrollmentBinding: {
        // Dormant by default: it refuses commitments a running chain admits,
        // and a missing genesis entry hydrates from here. A mainnet genesis sets 0.
        activationHeight: null,
        description:
            "An identity commitment is enrolled only from an account with a linked web2 identity " +
            "for its provider, once per account and provider and once per linked identity.",
    },
    releasedTxSet: {
        // Dormant by default: it changes which transactions a member forges
        // and signs, and a missing genesis entry hydrates from here. A
        // mainnet genesis sets 0.
        activationHeight: null,
        description:
            "Committee members forge the ordered transaction list the secretary released " +
            "for the round, each after judging it by its own rules, instead of its own pool.",
    },
    identityQuorum: {
        // Dormant by default: it changes which txs a member forges with, and
        // a missing genesis entry hydrates from here. A mainnet genesis sets 0.
        activationHeight: null,
        description:
            "A block takes an identity transaction whose proof only admission judges " +
            "when a quorum of the committee holds it; otherwise it waits in the pool.",
    },
    l2psSettlementBinding: {
        // Dormant by default: it refuses transactions a running chain applies,
        // and a missing genesis entry hydrates from here. A mainnet genesis sets 0.
        activationHeight: null,
        description:
            "A native transaction carrying L2PS settlement fields (l2ps_uid, settlement) is " +
            "refused in pool admission and fails at apply: it is accepted only through settlement.",
    },
    secretaryPassOver: {
        // Dormant by default: it changes which secretary members follow at
        // a height, and a missing genesis entry hydrates from here. A
        // mainnet genesis sets 0.
        activationHeight: null,
        description:
            "An attempt at a height that ends without the block signs for its target, the first committee member " +
            "a quorum has not passed over there; once a quorum signs, the next attempt's target is the next member.",
    },
    ed25519SmallOrderRefusal: {
        // Dormant by default: it changes which blocks are valid, and a
        // missing genesis entry hydrates from here. A mainnet genesis sets 0.
        activationHeight: null,
        description:
            "A block's transaction signatures, settlement transfer signatures and Work " +
            "authorizations by an ed25519 key of small order, or with S zero or not below " +
            "the group order, do not verify.",
    },
    tlsnProofBudget: {
        // Dormant by default: it changes which TLSNotary transactions of a
        // block apply, and a missing genesis entry hydrates from here. A
        // mainnet genesis sets 0.
        activationHeight: null,
        description:
            "A block checks a bounded number of TLSNotary presentations; transactions " +
            "past the bound fail without a check and can be sent again.",
    },
    zkCanonicalSignals: {
        // Dormant by default: it changes which attestations of a block
        // apply, and a missing genesis entry hydrates from here. A mainnet
        // genesis sets 0.
        activationHeight: null,
        description:
            "A ZK attestation's public signals count only in their canonical decimal form; " +
            "an attestation with any other signal fails before its proof is checked.",
    },
    feePayerBinding: {
        // Dormant by default: it changes which account a block's fee edits
        // debit, and a missing genesis entry hydrates from here. A mainnet
        // genesis sets 0.
        activationHeight: null,
        description:
            "A transaction's fee is charged to the account whose nonce it spends " +
            "(from_ed25519_address), not to a PQC signing key named as from.",
    },
    txShapeBinding: {
        // Dormant by default: it changes which transactions a block applies
        // and what a d402 payment is charged, and a missing genesis entry
        // hydrates from here. A mainnet genesis sets 0.
        activationHeight: null,
        description:
            "A transaction's signed body has the shape its rules read: string to/from, an amount key, " +
            "an identity context bound to its method, a bounded d402 payload; a d402 payment pays the network fee.",
    },
    committeeEvidence: {
        // Dormant by default: it changes the consensus messages and which
        // secretary members follow. A mainnet genesis sets 0.
        activationHeight: null,
        description:
            "The merged peerlist is checked against the signed member reports it was tallied from, " +
            "and the secretary is the attempt's pass-over target with no locally chosen substitute.",
    },
    storageMetadataCap: {
        // Dormant by default: it changes what a block may apply. A mainnet
        // genesis sets 0.
        activationHeight: null,
        description:
            "A Storage Program's metadata, which the fee does not price, fits 64 KiB as sent and as stored.",
    },
    uniformTxFee: {
        // Dormant by default: it changes what a block debits for every
        // transaction that pays gas. A mainnet genesis sets 0.
        activationHeight: null,
        description:
            "Every transaction that pays gas pays its bound transaction_fee (network fee + RPC fee) " +
            "instead of the flat gas edit, as a native send does.",
    },
    mempoolBalanceCheck: {
        // Dormant by default: it changes which transactions merge and gossip
        // intake admit to the pool, and a missing genesis entry hydrates from
        // here. A mainnet genesis sets 0.
        activationHeight: null,
        description:
            "Merge and gossip intake require a transaction's fee payer to hold " +
            "at least its signed debits plus a native transaction's fee in ledger " +
            "units at the live tip; meant to run with editBinding.",
    },
    seatHolderChallenge: {
        activationHeight: null,
        description:
            "Accepts 32-byte current-holder and burn challenge evidence and verifies cross-owner seat rebinds against current Solana state.",
    },
    l2psSubnetCap: {
        activationHeight: null,
        description: "An account holds L2PS nonces in at most 32 subnets; a settlement batch that would start one past that fails.",
    },
    canonicalTxAmounts: {
        activationHeight: null,
        description:
            "After osDenomination, a transaction's amounts and fees must already be canonical OS decimal strings (or 0), so one hash maps to one applied amount.",
    },
    phaseReplySigning: {
        activationHeight: null,
        description:
            "A member acts on its secretary's refusal, mismatch or newer-round answer to a phase report only when the secretary signed it over the member's nonce.",
    },
    l2psBatchSeats: {
        activationHeight: null,
        description:
            "A settlement batch pays the L1 fee it ships, and forging seats no batch whose transfers the chain or an earlier batch of the block already settles.",
    },
    telegramBotKeys: {
        // Dormant by default: it changes which identity edits a block
        // applies. A mainnet genesis sets 0 with the bot keys.
        activationHeight: null,
        description:
            "A Telegram attestation counts only when one of the listed bot keys signed it, never the account it links.",
    },
    storageAclCap: {
        // Dormant by default: it changes what a block may apply. A mainnet
        // genesis sets 0.
        activationHeight: null,
        description:
            "A Storage Program's ACL keeps its shape, fits 8 KiB and 128 entries, and lists addresses in lowercase hex.",
    },
    tlsnRefusalAccounting: {
        activationHeight: null,
        description:
            "Refused TLSNotary transitions fail through apply with fee and nonce charged under nonceIntegrity, and invalid-argument tlsn_store transactions receive no tlsnProofBudget slot, and a forged block leaves pooled the TLSN transactions its presentation grant does not cover; the grant serves the paying stores before the free identity links.",
    },
}

/**
 * Deep-copy helper for the default config. The default object is exported
 * as a constant for documentation purposes; runtime state must own its own
 * copy so per-instance mutation (e.g. genesis loading) does not leak into
 * the module-level constant.
 */
export function cloneDefaultForkConfig(): ForkConfigByName {
    return {
        osDenomination: { ...DEFAULT_FORK_CONFIG.osDenomination },
        gasFeeSeparation: { ...DEFAULT_FORK_CONFIG.gasFeeSeparation },
        nonceEnforcement: { ...DEFAULT_FORK_CONFIG.nonceEnforcement },
        signatureDomain: { ...DEFAULT_FORK_CONFIG.signatureDomain },
        web2ProofBinding: { ...DEFAULT_FORK_CONFIG.web2ProofBinding },
        xmProofBinding: { ...DEFAULT_FORK_CONFIG.xmProofBinding },
        tlsnProofEnforcement: { ...DEFAULT_FORK_CONFIG.tlsnProofEnforcement },
        atomicWork: { ...DEFAULT_FORK_CONFIG.atomicWork },
        editBinding: { ...DEFAULT_FORK_CONFIG.editBinding },
        nonceIntegrity: { ...DEFAULT_FORK_CONFIG.nonceIntegrity },
        quorumParity: { ...DEFAULT_FORK_CONFIG.quorumParity },
        committeeBinding: { ...DEFAULT_FORK_CONFIG.committeeBinding },
        commitLock: { ...DEFAULT_FORK_CONFIG.commitLock },
        finalityProofs: { ...DEFAULT_FORK_CONFIG.finalityProofs },
        unpinnedCommittee: { ...DEFAULT_FORK_CONFIG.unpinnedCommittee },
        identityCarryover: { ...DEFAULT_FORK_CONFIG.identityCarryover },
        stakeApplyChecks: { ...DEFAULT_FORK_CONFIG.stakeApplyChecks },
        networkGovernance: { ...DEFAULT_FORK_CONFIG.networkGovernance },
        txTypeAllowList: { ...DEFAULT_FORK_CONFIG.txTypeAllowList },
        instantMessagingBinding: { ...DEFAULT_FORK_CONFIG.instantMessagingBinding },
        genesisTxBinding: { ...DEFAULT_FORK_CONFIG.genesisTxBinding },
        nativeSendBinding: { ...DEFAULT_FORK_CONFIG.nativeSendBinding },
        feeBinding: { ...DEFAULT_FORK_CONFIG.feeBinding },
        blockCaps: { ...DEFAULT_FORK_CONFIG.blockCaps },
        canonicalSigners: { ...DEFAULT_FORK_CONFIG.canonicalSigners },
        tokenStakingGate: { ...DEFAULT_FORK_CONFIG.tokenStakingGate },
        tokenStaking: { ...DEFAULT_FORK_CONFIG.tokenStaking },
        telegramSenderBinding: { ...DEFAULT_FORK_CONFIG.telegramSenderBinding },
        xmRemoveCanonical: { ...DEFAULT_FORK_CONFIG.xmRemoveCanonical },
        l2psSettlement: { ...DEFAULT_FORK_CONFIG.l2psSettlement },
        l2psGate: { ...DEFAULT_FORK_CONFIG.l2psGate },
        tlsnDisabled: { ...DEFAULT_FORK_CONFIG.tlsnDisabled },
        storageFeeSettlement: { ...DEFAULT_FORK_CONFIG.storageFeeSettlement },
        referenceBlockRoom10: { ...DEFAULT_FORK_CONFIG.referenceBlockRoom10 },
        nftValidatorGating: { ...DEFAULT_FORK_CONFIG.nftValidatorGating },
        executedTxsOnly: { ...DEFAULT_FORK_CONFIG.executedTxsOnly },
        tlsnVerified: { ...DEFAULT_FORK_CONFIG.tlsnVerified },
        keylessWeb2Identity: { ...DEFAULT_FORK_CONFIG.keylessWeb2Identity },
        peerlistFloor: { ...DEFAULT_FORK_CONFIG.peerlistFloor },
        zkProofBudget: { ...DEFAULT_FORK_CONFIG.zkProofBudget },
        zkEnrollmentBinding: { ...DEFAULT_FORK_CONFIG.zkEnrollmentBinding },
        releasedTxSet: { ...DEFAULT_FORK_CONFIG.releasedTxSet },
        identityQuorum: { ...DEFAULT_FORK_CONFIG.identityQuorum },
        l2psSettlementBinding: { ...DEFAULT_FORK_CONFIG.l2psSettlementBinding },
        secretaryPassOver: { ...DEFAULT_FORK_CONFIG.secretaryPassOver },
        ed25519SmallOrderRefusal: { ...DEFAULT_FORK_CONFIG.ed25519SmallOrderRefusal },
        tlsnProofBudget: { ...DEFAULT_FORK_CONFIG.tlsnProofBudget },
        zkCanonicalSignals: { ...DEFAULT_FORK_CONFIG.zkCanonicalSignals },
        feePayerBinding: { ...DEFAULT_FORK_CONFIG.feePayerBinding },
        txShapeBinding: { ...DEFAULT_FORK_CONFIG.txShapeBinding },
        committeeEvidence: { ...DEFAULT_FORK_CONFIG.committeeEvidence },
        storageMetadataCap: { ...DEFAULT_FORK_CONFIG.storageMetadataCap },
        storageAclCap: { ...DEFAULT_FORK_CONFIG.storageAclCap },
        uniformTxFee: { ...DEFAULT_FORK_CONFIG.uniformTxFee },
        mempoolBalanceCheck: { ...DEFAULT_FORK_CONFIG.mempoolBalanceCheck },
        seatHolderChallenge: { ...DEFAULT_FORK_CONFIG.seatHolderChallenge },
        l2psSubnetCap: { ...DEFAULT_FORK_CONFIG.l2psSubnetCap },
        canonicalTxAmounts: { ...DEFAULT_FORK_CONFIG.canonicalTxAmounts },
        phaseReplySigning: { ...DEFAULT_FORK_CONFIG.phaseReplySigning },
        l2psBatchSeats: { ...DEFAULT_FORK_CONFIG.l2psBatchSeats },
        telegramBotKeys: { ...DEFAULT_FORK_CONFIG.telegramBotKeys },
        tlsnRefusalAccounting: { ...DEFAULT_FORK_CONFIG.tlsnRefusalAccounting },
    }
}
