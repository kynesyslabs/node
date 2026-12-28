---
type: runbook
title: Mainnet genesis file
date: 2026-11-05
status: active
---

# Mainnet genesis file

The mainnet launched on 2026-12-24 from `data/genesis.json`, the file the
image ships. It can never change under the running chain: a node with another
one refuses the network's block 0. Its hashes, which operators pin, are
checked by `scripts/launch-go-no-go.plan.test.ts`.

`docs/mainnet/genesis.template.json` is the same file with an earlier start
time. The rest of this page describes how it was made and how to make the
genesis of a new network: keep the values the code fixes and replace every
owner decision. A node refuses to boot on a file that holds a `FILL` value in
a fork height or fork payload, `sudoPubkey` or `balances` (and, with the
genesis pinned, the timestamp), before it writes block 0. The plan check
below reports each of them.

## What is already fixed

| Field | Value | Why |
|---|---|---|
| `properties.id` | `8587492` | the mainnet chain id the owners decided. go/no-go and the plan check refuse `0`, testnet `1`, devnet `1337` and `31337` (the fork rehearsals' and local EVM development chains' default): every signature binds to the chain id, so a reused id lets a transaction signed on another network replay on mainnet |
| `properties.shardSize` | `10` | the launch committee: quorum 7, at most 3 seats lost |
| `mutables.minBlocksForValidationOnlineStatus` | `4` | same as testnet |
| `forks.osDenomination`, `nonceEnforcement`, `signatureDomain`, `editBinding`, `nonceIntegrity`, `quorumParity`, `committeeBinding`, `commitLock`, `finalityProofs`, `identityCarryover`, `stakeApplyChecks`, `txTypeAllowList`, `instantMessagingBinding`, `genesisTxBinding`, `nativeSendBinding`, `feeBinding`, `blockCaps`, `unpinnedCommittee`, `telegramSenderBinding`, `xmRemoveCanonical`, `tokenStakingGate`, `tokenStaking`, `nftValidatorGating`, `web2ProofBinding`, `tlsnProofEnforcement`, `xmProofBinding`, `storageFeeSettlement`, `referenceBlockRoom10`, `l2psSettlement`, `tlsnVerified`, `keylessWeb2Identity`, `peerlistFloor`, `zkEnrollmentBinding` | `activationHeight: 0` | mainnet starts with every safety fork on; `web2ProofBinding` takes only web2 proofs that sign the bound message (SDK ≥ 4.0.20 `createWeb2ProofPayload` with a claim), and `xmProofBinding` takes only cross-chain identity proofs that sign the `demos-xm:v1` message, so clients need `@kynesyslabs/demosdk` 4.0.21; and `tlsnProofEnforcement` refuses every TLSN identity claim that carries the structure-only marker; L2PS settles from block 0: under `l2psSettlement` an `l2psBatch` moves L1 balances through a PLONK-proven net-change record that every validator verifies (the verification key ships in the image, pinned by its digest in the code), and the entry node's local L2PS proof path is off; TLSNotary runs from block 0: under `tlsnVerified` the node verifies a presentation itself, in the verifier wasm whose sha256 the payload pins, and accepts only the notary keys the payload lists (see the owner-filled fields below); `storageFeeSettlement` credits the storage fee of a Storage Program create or write to burn and treasury like a network fee, so the total supply stays the genesis total; `referenceBlockRoom10` lets a transaction's reference block be up to 10 blocks behind the head (deep window 50 blocks), so a transaction confirmed under load or approved after a few seconds still lands; `keylessWeb2Identity` links GitHub, Discord and Twitter accounts only through TLSNotary (`tlsn_identity_assign`) and refuses the `web2_identity_assign` path for them, so validators hold no GitHub, Discord or RapidAPI credentials; `peerlistFloor` lists a validator in a block's peerlist once 4 of its 10 committee members observe it (not 7), and every 720th block draws its committee from the recent refresh blocks' peerlists too, so a minority of a committee cannot purge honest validators from the pool and a captured committee cannot keep the chain ([peerlist-floor.md](../design/peerlist-floor.md)); `zkEnrollmentBinding` enrols a ZK identity commitment only from an account that holds a linked identity for the commitment's provider, one per account and provider and one per linked identity; at height 0 block 0 records `osDenomination` as applied for a snapshot that is already in OS units, and a node refuses such a snapshot under any other height. `identityCarryover` makes block 0 import user data without balances and refuse any other snapshot ([genesis-import.md](genesis-import.md)) |
| `forks.identityQuorum` | `activationHeight: 0` | a block takes an identity transaction whose proof is checked only at admission (a cross-chain signature, a web2 post, a provider score) only when a quorum of the committee holds it; one that fewer hold waits in their pools, is offered again every round and leaves when it expires |
| `forks.atomicWork`, `forks.canonicalSigners` | `activationHeight: null` | not scheduled at launch; a later activation is a coordinated schedule change |
| `forks.l2psGate` | `activationHeight: null` | the L2PS kill switch, not scheduled at launch. Scheduled at a height on the running chain, it refuses every L2PS transaction, request and pending proof and stops the L2PS services; go/no-go is NO-GO on a genesis that schedules it |
| `forks.nftValidatorGating` | `activationHeight: 0` | validator seats are backed by an allowlisted Solana Node NFT from block 0, not by bonded DEM. Every genesis validator carries `nft_mint`, `nft_owner` and `nft_proof_tx` (see `validators` below). go/no-go reads each proof on Solana before the genesis is sealed; a node building block 0 checks the NFT fields offline (allowlisted mint, well-formed owner and proof, no mint backing two seats, no `nft_exempt`) and never reads Solana. From block 1 a `validatorStake` carries amount 0 and a proof that the NFT's wallet backs the validator, a `validatorChallenge` evicts a seat whose NFT left that wallet, seat transactions pay no gas and the unstake lock is 20 blocks. Pool admission holds a sender to 3 stakes or challenges a minute and 2 in the pool, and keeps a refused proof refused for 10 minutes without reading Solana again; the merge that decides the block reads Solana fresh, past both admission caches. No eviction and no unstake takes the active set below the committee floor (7 of shardSize 10). go/no-go is NO-GO on a genesis that does not schedule it at 0, on a block 0 seat without a valid NFT field set or with a proof that does not check out on Solana, on an `nft_exempt` seat, and on a build without its allowlist digest pin ([validator-staking.md](../runbooks/validator-staking.md)) |
| `forks.tlsnDisabled` | `activationHeight: null` | the TLSNotary kill switch, not scheduled at launch. Scheduled at a height on the running chain, it refuses `tlsn_request`, `tlsn_store` and any `tlsnotary` edit before any fee or burn and issues no attestation token; go/no-go is NO-GO on a genesis that schedules it |
| `forks.tlsnVerified` payload limits | `maxPresentationBytes` `65536`, `freshnessWindowSec` `3600`, `futureSkewSec` `60` | the largest presentation the node verifies or stores (1024 to 1048576 bytes); how long before the block time an attested connection may have been made (1 to 604800 s), which at 3600 s is shorter than the 500-block `tlsn_request` token at 10 s blocks, so users must store or link within an hour of attesting ([tlsn-notary.md](../runbooks/tlsn-notary.md), section 1); and how far after the block time an attested time may lie, for a notary whose clock runs ahead (0 to 600 s). Every validator judges a presentation with the values of the block it lands in, so they are consensus values and change only by a scheduled release |
| `forks.networkGovernance` | `activationHeight: null` | network-upgrade proposals and votes are refused at launch; go/no-go is NO-GO on a genesis that schedules it. Turning governance on is a later, height-pinned schedule change |
| `forks.tokenStakingGate` | `activationHeight: 0` | stakes and unstakes are refused at intake and at apply with "token staking is not enabled on this network (fork tokenStaking)" unless `tokenStaking` is active, which it is from block 0. Kept so that a later release can close seat intake again by moving `tokenStaking`. A node whose build does not know the fork refuses to boot on this genesis |
| `forks.tokenStaking` | `activationHeight: 0` | seat intake is open from block 1. With `nftValidatorGating` at 0 every stake is an NFT seat: a stake of any amount but 0 is refused at intake and at apply, so no DEM is ever bonded and the bonded-stake rules of `stakeApplyChecks` never run. go/no-go is NO-GO on a genesis that does not schedule it at 0 |
| `forks.gasFeeSeparation` | `activationHeight: 0`, with the treasury the owners fill | a native transaction pays the fee its `transaction_fee` names, split between the burn and treasury accounts (the rpc share goes to treasury while no operator is named), and with `feeBinding` that fee is all it pays: no flat gas on top, so transfers keep the total supply. Without the fork the fee is a flat 1 DEM per transaction that no account receives |
| `forks.zkProofBudget` | `activationHeight: 0` | a block checks at most 8 ZK attestation proofs (`ZK_PROOF_CHECKS_PER_BLOCK`): an attestation past the limit fails without a proof check, spends its nonce and can be sent again with a new nonce while its Merkle root is current. The limit is a consensus value and changes only by a scheduled release |
| `forks.releasedTxSet` | `activationHeight: 0` | every committee member forges a round's block from one ordered transaction list, the one the secretary released for the round, after judging it by its own rules; a member that lacks a listed transaction fetches it from the committee. It applies where `blockCaps` (which bounds the list) and `nonceIntegrity` (under which a list names each transaction once) do. A genesis that schedules `l2psSettlement` must schedule `releasedTxSet`, `blockCaps` and `nonceIntegrity` at the same height or earlier, or the node refuses to boot |
| `forks.l2psSettlementBinding` | `activationHeight: 0` | a native transaction carrying L2PS settlement fields (`l2ps_uid` or `settlement` in its payload, as the inner transaction of an L2PS transfer does) is accepted only through settlement: pool admission and the consensus merge refuse it, and a block that carries one fails it with no edits. RPC and gossip intake refuse it whatever the forks say |
| `forks.secretaryPassOver` | `activationHeight: 0` | each attempt at a height has a target: the first member of the bound committee, in its order, not yet passed over there in the current lap. A member whose attempt ends without the block signs that the target is passed over, whichever member it followed, and exchanges these statements with the committee. Once a quorum of the bound committee (the quorum a block needs) has signed for the target, the next attempt's target is the next member of the committee; any node checks that from the signatures and the parent block's committee. Members are thus passed over in committee order, one per attempt a quorum signs as ended, and a member leads the attempts in which it is the first live member not yet passed over: with k members ahead of it offline, a member whose attempts end without the block leads up to k + 1 of the attempts it is drawn to lead, the last as the target, before it is passed over; a member replaced inside an attempt is replaced as before the fork, whatever statements the node holds. Without that quorum the target and the draw are unchanged. It applies where `committeeBinding` does. The committee and its votes do not change |
| `forks.ed25519SmallOrderRefusal` | `activationHeight: 0` | a block's transaction signature by an ed25519 key of small order (any of the 14 encodings of the 8 torsion points), or with S zero or not below the group order L, does not verify, so a block carrying one is invalid (`src/libs/crypto/ed25519Refusal.ts`); a settlement transfer signature or Work authorization of the block judged by the same rule fails its transaction at apply, as any signature that does not verify there does. Admission refuses them on every height, with or without the fork |
| `forks.tlsnProofBudget` | `activationHeight: 0` | a block checks at most 8 TLSNotary presentations (`TLSN_PRESENTATION_CHECKS_PER_BLOCK`), its `tlsn_store` and `tlsn_identity_assign` transactions together. The checks go to the block's senders in turns, one transaction per turn, in an order drawn per block: a transaction granted none fails without a check (a store is refused with no edits, a link fails like any failed transaction) and can be signed and sent again while its `tlsn_request` is unexpired and its attestation fresh. The limit is a consensus value and changes only by a scheduled release |
| `forks.zkCanonicalSignals` | `activationHeight: 0` | a ZK attestation's public signals (nullifier, context, Merkle root) count only in their canonical decimal form: digits only, no sign, whitespace or leading zero, below the BN254 field order. An attestation with any other signal fails before its proof is checked; nodes refuse it at admission on any schedule. The SDK prover emits this form |
| `forks.feePayerBinding` | `activationHeight: 0` | a transaction's fee is charged to the account whose nonce it spends (`from_ed25519_address`), at confirm and in the block. A transaction signed with a Falcon or ML-DSA key names that key as `from`, which holds nothing; without the fork confirm checks the fee against it and refuses every such transaction. For an ed25519-signed transaction the account is `from`, so nothing changes for it. A block refuses a transaction with no fee payer only where `nonceEnforcement` is active (the apply-time edit check), so the fork should activate at or after `nonceEnforcement`, as both do here at 0 |
| `forks.txShapeBinding` | `activationHeight: 0` | a transaction's signed body has the shape the rules that read it assume, at admission and in the block: a client transaction names `to` and `from` as strings, carries an `amount` key and a safe-integer `nonce`; an identity transaction's `context` is the one its `method` names; a d402 payment's payload is `{ to, amount, memo? }` with a canonical `to` and a positive whole amount. A d402 payment is charged its shipped `transaction_fee`, as a native send is. Without it a body without `amount` or with an object `to` is stored in another form than it was signed in and no peer can sync its block, a cheap identity proof stores a claim of another kind, and d402 transfers are free |
| `forks.uniformTxFee` | `activationHeight: 0` | every transaction that pays gas pays its shipped `transaction_fee` (network fee + RPC fee, 2 DEM at launch), as a native send does, instead of the SDK's flat 1 DEM gas edit, which the block leaves out. A Storage Program fee and a TLSNotary burn are still charged as signed. Identity transactions, validator seat transactions under `nftValidatorGating` and a Work replay pay nothing, as before. It applies only where `gasFeeSeparation` and `feeBinding` are active. Without it a native send pays 2 DEM and every other transaction 1 DEM while declaring 2 |
| `forks.mempoolBalanceCheck` | `activationHeight: 0` | merge and gossip intake (`Mempool.receive`, `Mempool.ingestGossiped`) check the fee payer's balance once at the live tip against the sum, in ledger units, of the fee payer's own signed balance-remove edits plus the fee apply derives for it (the uniform fee under `uniformTxFee` included), on top of what the payer's in-window pooled transactions and those admitted earlier in the batch debit; debits on other accounts are not part of this check. Judged under the pool lock with the insert. A transaction fetched for a released list (or a locked candidate rebuild) is not balance-checked. Requires `releasedTxSet`, `blockCaps` and `nonceIntegrity` at its height or earlier (a node refuses to boot otherwise), and is meant to run with `editBinding` (all are scheduled at 0 in mainnet and devnet genesis). Activation at H binds from tip H |
| `forks.seatHolderChallenge` | `activationHeight: 0` | a `validatorChallenge` accepts a 32-byte token account address currently holding the seat's NFT for another owner (amount 1, supply 1, decimals 0) or the recorded mint address when its supply is 0, verified against current Solana state agreed across two distinct endpoint host names; a cross-owner NFT seat rebind whose proof is not later than the seat's recorded proof rebinds on current holding of the proof's post-balance token account with supply 1, counting only answers from the recorded proof's slot on |
| `forks.l2psSubnetCap` | `activationHeight: 0` | an account holds L2PS nonces in at most 32 subnets: a settlement batch whose signer would start a nonce in a 33rd fails with no edits, and transfer intake and the aggregator refuse such a transfer before it is batched; a subnet uid is any name a batch names, so without it a staked validator could grow every signer's replicated row at will |
| `forks.canonicalTxAmounts` | `activationHeight: 0` | once `osDenomination` applies, a transaction's `amount`, its three fees, its balance and validatorStake edit amounts and an escrow edit's `data.amount` must already be canonical OS decimal strings (or the number 0); a DEM number hashes like its OS string but applies as written, so without it one hash and signature cover bodies that apply different amounts |
| `forks.phaseReplySigning` | `activationHeight: 0` | a member acts on its secretary's answer to a phase report (a refusal, a seed or committee mismatch, a newer round's timestamp) only when the secretary signed it over the member's nonce; unsigned, anyone on the path between them can end the member's attempt |
| `forks.l2psBatchSeats` | `activationHeight: 0` | a settlement batch pays the L1 fee it ships, and a block seats only batches that can settle: a copy of an earlier batch's transfers stays pooled, and a batch whose transfers the chain already settled is dropped from the pool; without it, copies of one settled record fill the per-block settlement cap for free |
| `forks.telegramBotKeys` | `activationHeight: 0`, `bots`: the Telegram identity bot's ed25519 public key | a Telegram attestation links an account only when one of the listed bot keys signed it, and never when the account it links signed it as the bot; go/no-go refuses the entry while `bots` is empty or a FILL |
| `forks.storageAclCap` | `activationHeight: 0` | a Storage Program ACL keeps its shape, fits 8 KiB and 128 entries, and lists addresses in lowercase hex, on create and on `updateAcl` |
| `forks.tlsnRefusalAccounting` | `activationHeight: 0` | TLSNotary transitions refused during block preparation fail through apply with fee and nonce charged under `nonceIntegrity`, and `tlsn_store` transactions failing argument validation receive no `tlsnProofBudget` slot |
| `forks.executedTxsOnly` | `activationHeight: 0` | a pooled transaction whose reference block has left the window, or whose nonce another transaction used first, is dropped without a record instead of being written into a block as failed; its status goes from `pending` to `unknown`. A node whose build does not know the fork refuses to boot on this genesis |
| `status` | `"confirmed"` | as on testnet |

This list matches `MAINNET_FORKS` in `scripts/launch-go-no-go.ts` and the
genesis acceptance harness (`testing/genesis-acceptance/`); a test keeps
them equal.

## What the owners fill

| Field | Fill with |
|---|---|
| `properties.name`, `properties.currency` | network name and currency symbol |
| `properties.sudoPubkey` | the lowercase `0x` + 64 hex key that may sign award transactions, or delete the field to accept none |
| `forks.gasFeeSeparation.treasuryAddress` | the mainnet treasury account. The node refuses the entry without it and refuses the zero address, and block 0 creates the burn and treasury accounts |
| `forks.tlsnVerified.notaryKeys[].hex` | the public keys from the notary key ceremony (2 holders, as for the release key): `demos-notary-1`, the key the running notary signs with, and `demos-notary-standby`, the cold standby a rotation switches to without a new ceremony. Each is `alg` `k256` and a 33-byte compressed secp256k1 key, lowercase `02` or `03` + 64 hex (the prover only requests secp256k1). The node refuses at boot a P-256 or uncompressed key, a point not on the curve, a repeated key or id, and any field it does not know; go/no-go also refuses the devnet, spike and test-vector keys of this repository (`KNOWN_TEST_NOTARY_KEYS`). The notary key ceremony owners provide them |
| `forks.tlsnVerified.verifierWasmSha256` | the sha256 of `native/tlsn-verify/dist/demos_tlsn_verify.wasm` in the launch release, 64 lowercase hex. It pins the verifier, and so the presentation format, every validator runs. The release owner fills it from the release build |
| `snapshot.manifestSha256` | `sha256sum` of the launch snapshot's `manifest.json`. Keep the field: the launch tools model block 0 on the snapshot path, and the plan check and the height-1 check both require the snapshot |
| `balances` | the agreed allocations, `[["0x<64 hex address>", "<amount>"], ...]`, each address lowercase. An entry replaces the balance an address has in the snapshot, it is not added to it, so write the whole balance the account starts with, never a top-up. The amount is in OS (1 DEM = 10^9 OS), a decimal integer string. Under `identityCarryover`, the only mainnet path, the snapshot is already in OS units: the carry-over builder refuses any other (`scripts/state-snapshot/carryover.ts`), so a DEM figure entered here would start the account with a billionth of its allocation. A build script that takes whole DEM multiplies by 10^9 before it writes the field. Write the total supply in OS (with the DEM figure beside it) into the allocation sign-off ([genesis-key-custody.md](../runbooks/genesis-key-custody.md)) |
| `timestamp` | the launch time in seconds as a positive integer string. Block 0 is built from it, so the block 0 hash is known only once it is fixed |
| `validators` | the launch validators, one object each: `address`, `status` `"2"`, `connection_url`, `staked_amount` `"0"`, `first_seen` `0`, `valid_at` `0`, `nft_mint`, `nft_owner`, `nft_proof_tx`. The NFT fields name the allowlisted Node NFT that backs the seat, the Solana wallet holding it and the finalized Solana transaction, signed by that wallet, whose `demos-validator:` memo names the address; `bun scripts/genesis-seeds.ts` writes them ([validator-staking.md](../runbooks/validator-staking.md)). No two seats share a mint, and no entry is `nft_exempt` (test networks only). `staked_amount` is in OS units (1 DEM = 10^9 OS) and is `"0"`: a seat is backed by its NFT. When the snapshot carries `validators.jsonl`, the node seeds from that file instead and, on a mainnet chain id, holds those rows to the same NFT fields offline, as go/no-go does; the carry-over check compares the NFT fields of each row with its genesis entry. Under `identityCarryover` the launch snapshot is built from this list (`bun run snapshot:carryover --validators mainnet/genesis.json`), and block 0 refuses a snapshot whose `validators.jsonl` differs from it |

### Bot authorization: launch decision and gate

The existing rule authorizes **every address with any `balances` entry
whose raw integer amount is at least `1_000_000_000_000`**, inclusive.
The 1e12 threshold is in the units written in the file: 1000 DEM when
the file uses OS, and 1e12 DEM when the file uses DEM.
`loadGenesisIdentities.ts` reads the genesis file at each boot; social-bot
attestations in `src/libs/abstraction/index.ts` require membership in that
set. Addresses match exactly, including case.

This threshold applies to the amount written in the file, before
`osDenomination` or snapshot restore. Snapshot balances, current balances,
validator stakes and later transfers do not qualify an address. An empty
`balances` array authorizes no bots; the bundled `data/genesis.json` has
that empty array. Every large allocation also grants bot authorization,
whether its owner operates a bot or not.

Before publishing genesis, its owners must approve the full resulting
allowlist and ensure each intended bot has a qualifying allocation. Create
`mainnet/bots.json` as a JSON array of the approved lowercase, `0x`-prefixed
64-hex public keys, for example `["0x<64 lowercase hex characters>"]`.
Use `[]` only for an explicit decision to authorize no bots. This is a
review inventory supplied to the launch tool through `--bots FILE`, never
an input to the node or an alternative authorization source.

Both the offline plan and live go/no-go checks require that inventory and
compare it with the complete derived set. Missing or underfunded intended
bots, unreviewed qualifying allocations, invalid inventory entries and a
missing inventory are NO-GO. Publish the reviewed inventory alongside the
genesis; genesis owners supply the actual keys, which this template cannot
choose. If this funding rule is unsuitable, stop launch and agree a
separately fork-gated authorization change before proceeding. Do not
silently add a new genesis field or environment override to grant access.

Operator paths use the same rule:

| Setup | File to check and operational action |
|---|---|
| Docker Compose | Run the plan against the published host file, then mount that exact file read-only at `/app/data/genesis.json`, as in `INSTALL.md`. If `DEMOS_GENESIS_FILE` is set, it names a path **inside** the container and must resolve to that same mounted file. Mount the inventory as well if running the launch tool inside the container. |
| Bare metal / `./run` | Run the plan from the repository root using Bun 1.4.4; `--genesis` must name the same file as `DEMOS_GENESIS_FILE`, or `data/genesis.json` when unset. |
| Bun only / `bun run start:bun` | Use the same working directory and genesis path as the launch check; no new environment setting or Node runtime is required. |
| Fresh install | Check allocations and inventory before publication, pinning hashes or writing block 0. Regenerate the published hashes if allocations change before launch. |
| Upgrade / restart | Keep the original published genesis file and allocations: the loader rereads that file even with an existing database. Run the check against it; do not edit it, reset the chain or top up an account to change authorization. The launch check changes no node behavior. |

### Forks this build does not know yet

The template declares exactly the forks this build knows, and go/no-go
refuses a genesis that leaves one out (an undeclared fork takes the code
default, which nobody reviewed for mainnet). A fork that only a later
release knows is added to the template when
that release is the launch release: a node refuses to boot on a genesis
that schedules a fork it does not know, so the genesis and the release
must agree. The test in `scripts/launch-go-no-go.plan.test.ts` fails as
soon as the release knows a fork the template does not declare.

## Check the filled file

Before any validator is up, run the plan check on the filled genesis, the
launch snapshot and the validator table
([launch-validators.md](launch-validators.md)):

```bash
bun scripts/launch-go-no-go.ts --plan \
  --genesis mainnet/genesis.json \
  --snapshot mainnet/snapshot \
  --bots mainnet/bots.json \
  --operators mainnet/launch-validators.json \
  --expected-treasury <agreed treasury address> \
  --expected-notary-keys <id:hex,id:hex from the notary key ceremony>
```

It prints one `PASS` or `FAIL` line per check (genesis forks, the
treasury against `--expected-treasury`, the `tlsnVerified` notary keys
against `--expected-notary-keys`, chain id,
shard size, genesis values (no template `FILL` left), whether a node
would load the file, bot allowlist, block 0 validator set,
launch validators against the quorum, the validator table, stake share,
pinned identities, and the advisory owner and operator concentration,
provider concentration and region share lines, which never fail) and
exits 0 only when all pass.

Then print the values to publish:

```bash
bun scripts/genesis-hash.ts --genesis mainnet/genesis.json --snapshot mainnet/snapshot
sha256sum mainnet/genesis.json
```

It must exit 0 and print no `problem:` line. Besides the hashes, it reports
what a validator would hit on this file, and the same checks fail
`node-doctor --production` on the validators' hosts:

- `properties.shardSize` outside 3-100: the node refuses the genesis at boot;
- fewer validators active at block 0 (status `"2"` and `valid_at` 0) than
  the quorum of `shardSize`, 2/3 + 1, in the set block 0 seeds (the
  snapshot's `validators.jsonl` when it has one, otherwise `validators`):
  the node boots but no block after block 0 can be forged;
- a validator `connection_url` in that set that is not an http(s) URL with a
  host (and, if it names a port, one in 1-65535). Each one is exactly the
  `EXPOSED_URL` that operator runs with, port included. Consensus finds
  validators through the peer list, not this field, but go/no-go and
  `launch-height1-check` reach block 0's validators at it, and RPC reports it.
  A validator without a URL is not reported, because the node accepts it:
  `null` in either list, and a missing or empty URL in a `validators.jsonl`
  row (a genesis `validators` entry without one is refused at boot).
  `scripts/genesis-seeds.ts` asks for each seat's URL and writes no seat
  without one; for rows written any other way, check before publishing that
  every launch validator has a URL.

What each value covers, how they are published, the 24 h rule and the
height-1 check after launch are in [genesis-hash.md](genesis-hash.md).

## After publication

The published file is never edited, by its owners or by an operator.
A changed validator URL, a different key order or reformatting builds a
different block 0, and a node on that file cannot join. Operators mount the
file and snapshot read-only (see `INSTALL.md`, "Joining the network —
required steps before real-world use"); a bare-metal node points
`DEMOS_GENESIS_FILE` and `DEMOS_SNAPSHOT_DIR` at them.
Any change is a new genesis with new published values, under the 24 h rule.
