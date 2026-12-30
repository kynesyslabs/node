# Changelog

All notable changes to the Demos Network Node will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## Unreleased

### Added
- `/health` and the `node_metadata` metric report the exact build commit.
- Alert `ValidatorSigningPartially`: a validator that still signs but stays below 70% of the median validator's signatures for 30 minutes.

### Changed
- `node-doctor --production` checks seat-proof history on distinct Solana RPC hosts using the earliest transaction of the first seat NFT (October 2025) when the genesis schedules `nftValidatorGating`. The check FAILs (exit 1) when fewer than two hosts keep that history, which stops the `node-doctor --production && docker compose …` upgrade chain in the release runbook. The three public defaults are not enough (only `api.mainnet-beta.solana.com` serves it today), so a validator with `VALIDATOR_SOLANA_RPCS` unset FAILs — set it to two or more full-history endpoints (see `docs/mainnet/parameters.env`).
- New fork `storageAclCap` (dormant by default; height `0` in the mainnet genesis template): a Storage Program ACL, which the fee does not price and every read matches against, keeps its shape (mode, address lists, groups of distinct read/write/delete permissions), fits 8 KiB and 128 entries, and lists addresses in lowercase hex, on create and on `updateAcl`.
- Storage Program reads run at most a few at a time across all callers; past a short queue the caller is told the node is busy.
- `SIGNALING_REGISTER_MODE` selects `transitional` (default) or `strict`.
- Clients request a `register_challenge` by sending `{type:"register_challenge",payload:{}}`; in `strict`, registration requires an ed25519-signed proof over that challenge, and the client ID must be the `0x`-prefixed hex of the signing key.
- A connection may register one client ID.
- Signaling marks a client ID that is not the hex of its registering key: `public_key_response` carries `keyBound: false` and a relayed `message` carries `fromKeyBound: false`. Such an ID was chosen by whoever registered it first; clients should not take its key as the key of an account the ID names.
- On a mainnet chain id, a node with `SIGNALING_ENABLED=true` and `SIGNALING_REGISTER_MODE=transitional` does not start signaling: it logs why and `/health` lists `signaling` as skipped with that reason. Mainnet runs `SIGNALING_ENABLED=false`, or `strict` once the SDK sends the challenge.
- Signaling client IDs longer than 256 characters must be the hex of the registering key.
- A registration proof without a challenge must sign exactly the advertised public key bytes.
- Queued offline messages are delivered only to a client ID registered with a challenge-bound proof from its own signing key; clients using the legacy registration proof do not receive them.
- In `transitional` mode, a message to an offline recipient is refused with an error and nothing is stored. In `strict` mode, offline messages are queued only for client IDs in key form (`0x` followed by 64 lowercase hex characters).
- A `validatorChallenge` counts its evidence transfer and the seat's proof only when Solana endpoints with at least two different host names return the same slot, outcome and balances of the recorded mint and owner, and no endpoint that answered returns otherwise or "not found"; otherwise the challenge `could not be verified` and can be sent again. A node whose endpoints have fewer than two host names admits no challenge and warns at boot. Challenges against older seats may not be admitted unless every configured endpoint keeps full transaction history, on at least two hosts; set `VALIDATOR_SOLANA_RPCS` to such endpoints only (it replaces the default list; `SOLANA_RPC` and `HELIUS_API_KEY` are added to it). The node at boot, and `launch-go-no-go` and `genesis-seeds` when they check the launch proofs, warn and name each endpoint that reports a first available block above 0 or does not answer, as not known to keep full history; on the default list they warn.
- Under `nftValidatorGating`, a stake's NFT proof, and the proof of the seat it would evict, count only when two Solana endpoints on different hosts return the same transaction and no endpoint that answered returns it otherwise or not at all; anything less leaves the stake to be judged again. A node whose Solana endpoints have fewer than two host names admits no stake that takes a seat and warns at boot; launch-go-no-go and genesis-seeds apply the same rule. A stake whose NFT backs another address's seat is therefore admitted only when the configured endpoints agree on that seat's recorded proof, so it may not be admitted while any configured endpoint is not known to keep full transaction history: list only full-history endpoints in `VALIDATOR_SOLANA_RPCS`, on two hosts (`SOLANA_RPC` and `HELIUS_API_KEY`, when set, are added to that list). The boot check, launch-go-no-go and genesis-seeds warn when an endpoint is not known to keep full history.
- The L2PS messaging server signs its `hello` with the node's identity key over `l2ps-im:v2:hello:{nodeKey}:{session}:{nonce}` when the client puts a 32-hex-digit nonce in the connection URL (`?hello=<nonce>`), so the node key a client sees is proven rather than claimed. A connection without a nonce gets the unsigned hello as before.
- New fork `l2psBatchSeats` (dormant by default; height `0` in the mainnet genesis template): a settlement batch pays the L1 fee it ships (before, apply replaced its fee edits with its settlement edits), and block forging gives the per-block settlement seats only to batches that can settle. A batch that repeats a transfer (subnet, signer, L2PS nonce) of an earlier batch in the block's canonical order stays pooled; a batch whose transfers the tip already settled is failed out of the pool, and pool admission refuses it.
- The L2PS batch aggregator ships the network's fee on its `l2psBatch` transactions instead of a zero fee, which `feeBinding` refused at every other validator's merge.
- A broadcast `web2Request` transaction with no response attested by this node is fetched again only for a `startProxy` request, and is admitted only when the result it carries matches the response fetched then; a `create` is refused.
- A `web2ProxyRequest` RPC body longer than 64 KiB, for a `create` or a `startProxy` (with the request payload it forwards), is refused with HTTP `413`. A web2 request (`web2ProxyRequest` RPC, `web2Request` transaction or DemosWork step) whose `headers` is not an object, or holds more than 128 headers, gets result `400`. See the web2 limits in [INSTALL.md](INSTALL.md).
- New fork `phaseReplySigning` (dormant by default; height `0` in the mainnet genesis template): a secretary signs its answer to every phase report over a nonce the member sends with it, and once the fork applies a member acts on a refusal, a seed or committee mismatch or a newer round's timestamp only when that signature verifies against the secretary's key. An answer that does not verify is treated as no answer: the member reports again with a fresh nonce, and after three tries handles the secretary as unreachable.
- New fork `telegramBotKeys` (dormant by default; height `0` in the mainnet genesis template, with the bot key to fill): a Telegram identity attestation counts only when one of the bot keys the genesis lists signed it, and never when the account it links signed it.
- The validator NFT owner check decides by the majority of distinct Solana hosts, holding a minority answer read at a later slot back for a later read; endpoints are deduplicated by host name, and the public defaults are three hosts from three providers. A node with fewer than three hosts warns at boot.
- A validator seat keeps the Solana slot of its NFT proof (`nft_proof_slot`, node-local, filled in the background when unknown), so a challenge or rebind against an older seat no longer needs that proof from transaction history.
- ZK attestation admission shares its pairing budget by source: each RPC client address and each gossip peer takes at most its own share, and attestations relayed by gossip peers keep a share of their own (node-local, not a consensus value).
- Identity commitments carried over in a genesis snapshot are placed in the identity tree at block 0, in a fixed order, and the tree state is stored with them.
- New fork `canonicalTxAmounts` (dormant by default; height `0` in the mainnet genesis template): once `osDenomination` applies, a transaction whose `amount`, fees, balance or validatorStake edit amount, or escrow `data.amount` is not already a canonical OS decimal string (or the number 0) is refused at mempool admission, block verification and sync. A DEM number hashes like its OS string but applies as written, so one hash could cover two bodies that apply different amounts.
- New fork `seatHolderChallenge` (dormant by default; height `0` in the mainnet genesis template, requiring `nftValidatorGating`): `validatorChallenge` accepts a 32-byte base58 current-holder token account or burned mint address verified against finalized Solana account state agreed across endpoints on at least two distinct host names (64-byte transfer signatures keep the existing rule), and cross-owner NFT seat rebinds verify current holding of the proof's post-balance token account before falling back to reading the evicted seat's recorded proof slot. Under `seatHolderChallenge`, a cross-owner rebind is judged in two Solana read rounds (three when it falls back to the recorded proof), each waiting for every configured endpoint, within the 6 s seat-judging budget (`SEAT_JUDGE_TIMEOUT_MS`), so every endpoint must answer within about 3 s (about 2 s on the fallback). A member that cannot judge the rebind in time leaves it out of its merge (it is not refused, and is judged once the endpoints answer within the budget), and a height whose released list carries it may take another attempt; an operator can avoid this by challenging first and then staking plainly (one round).
- New fork `l2psSubnetCap` (dormant by default; height `0` in the mainnet genesis template): an account holds L2PS nonces in at most 32 subnets. A settlement batch whose signer would start a nonce past that fails with no edits; transfer intake and the aggregator refuse such a transfer before it is batched, so one capped signer does not fail a batch of others.
- The state hash commits to the SHA-256 digest of each present TLSNotary proof in the state hash. Before starting the updated node, run `bun run migration:run` on bare metal or `docker compose run --rm --no-deps --name "demos-migrate$SUFFIX" node bun run migration:run` with Docker. See [Update the node](INSTALL.md#update-the-node).

## [0.9.8] - 2026-04-11

### Changed
- Repository cleanup: removed tracked secrets, junk files, and AI tool artifacts
- Unified license to CC BY-NC-SA 4.0 across all project files
- Rewrote .gitignore from scratch (deduplication and comprehensive coverage)
- Merged duplicate .env.example files into single organized file

### Security
- Removed expired SSL certificates and private keys from tracking
- Removed hardcoded credentials from tracked configuration files
- Sanitized deployment scripts to remove internal infrastructure details

### Fixed
- QueryFailedError crash fix

## [0.9.7] and earlier

See [git history](../../commits/main) for changes prior to this version.
