---
type: design
title: Mainnet genesis import
date: 2026-11-05
status: active
---

# Mainnet genesis import

Mainnet starts from a fresh block 0. Testnet blocks and transactions are
not carried over. Block 0 restores one snapshot of testnet state, taken at
testnet block 563,541 (`data/snapshot`). What it restores depends on the
`identityCarryover` fork, which the mainnet genesis schedules at 0.

## What comes over

| Snapshot file | At mainnet block 0 |
|---|---|
| `gcr_main.jsonl` | Every account row comes over with its linked identities (Web2 links with their proofs and attestation signatures, wallets, Nomis, Ethos, Unstoppable Domains, Human Passport, post-quantum keys), its points (see [Points not carried over](#points-not-carried-over)) and its `referralInfo`. Every balance is 0. Nonces were already 0 and `assignedTxs` empty in the export. |
| `gcr_storageprogram.jsonl` | Copied byte for byte: every storage program, its data, owner and ACL. |
| `identity_commitments.jsonl` | Copied byte for byte (6 rows). Their `block_number` fields name testnet blocks; nothing on the restore path reads them as mainnet heights. |
| `validators.jsonl` | Replaced. The testnet validator rows and stakes are dropped; the file holds the launch validators from the genesis. |

The agreed allocations in the genesis `balances` field are written over
the zeroed accounts after the restore, as before.

## The rules at block 0

With `identityCarryover` active at 0, a node refuses (`GenesisRefusal`,
before anything is written) a snapshot that:

- has a `gcr_main.jsonl` row with a non-zero balance (it is not dropped or
  zeroed silently: the operator rebuilt the wrong snapshot);
- has a manifest whose `gcr_main.jsonl` `balance_sum` is not `"0"`;
- has no `validators.jsonl`;
- has a manifest whose `fork_state` does not record `osDenomination` as
  applied (the launch stakes are in OS units; block 0 would multiply them
  by 10^9 again);
- has a `validators.jsonl` row with an unstake under way
  (`unstake_requested_at` or `unstake_available_at` not null);
- has a `validators.jsonl` that differs from the genesis `validators` list
  in any entry, including the unstake fields, or lists a validator the
  genesis does not (and the other way round). An empty genesis list leaves
  the file as the only source.

The node also refuses a genesis that schedules the fork at 0 but declares
no `snapshot.manifestSha256`, or whose snapshot is missing: the legacy
balances path would build a chain without the user data.

The usual snapshot checks still run first: each file's sha256, row count
and sums must match the manifest, and the genesis must name the manifest's
sha256 in `snapshot.manifestSha256`.

Without the fork (testnet, devnet, rehearsals with a funded snapshot) the
restore is unchanged.

## Imported identities and points

The account's points come over as they are. The first link of an identity
was rewarded on testnet, so linking it again on mainnet must not pay the
first-link award a second time, to the same account or to another one.

Block 0 records the key of every imported identity in
`genesis_imported_identities`: `web2:<platform>:<userId>` for Twitter,
GitHub, Telegram and Discord, `xm|nomis|ethos:<chain>:<subchain>:<address>`,
`ud:<domain>` and `humanpassport:<address>`. Wallet keys are lowercase in
every part, whatever the chain. Link time lowercases an address by rules
the client can steer (the `isEVM` flag), so a case-sensitive key would let
the same wallet, linked again under the other rule, miss its key and earn
the award again. Folding case can only make two wallets share a key, which
withholds an award and never pays one. In the snapshot no non-EVM address
differs from another only by case.
The snapshot at 563,541 yields 27,290 keys (sha256 of the sorted keys,
joined by newlines: `c857bd36…287fa8`). Under the fork, the first-link
check answers "not first" for any key in that table, so the award hooks
(`twitterLinked`, `githubLinked` and the others) do not run for it. The
table is derived from the snapshot that the genesis hash binds, so it is
not part of the state hash.

Because neither the table nor points enter the state hash, a node whose
table drifted would pay awards its peers withhold, unnoticed. At every
restart a node whose block 0 schedules the fork at 0 recomputes the keys
from the snapshot and compares the row count and the sha256 of the sorted
keys with the table. The schedule is read from the genesis stored in
block 0, so a missing or edited `data/genesis.json` cannot skip the check.
The restart checks the manifest against the hash block 0 declares and then
re-hashes `gcr_main.jsonl` only; the other files were checked when block 0
was built, and re-hashing them on every boot would slow a crash loop. It
refuses to boot on a mismatch, or when the snapshot is no longer on
disk, so the snapshot must stay in `data/snapshot` (or
`DEMOS_SNAPSHOT_DIR`) for the life of the node.

The table also decides whether a web2 link can back a ZK identity
commitment under `zkEnrollmentBinding`: a link counts if this chain
verified it, not if it only came over in the snapshot. When genesis
schedules `keylessWeb2Identity` at 0, as mainnet does, a GitHub, Discord
or Twitter link whose key is in the table counts only when it records an
`attestationId`, which the TLSNotary routine writes under `tlsnVerified`
and which no snapshot link has, so the user links it again through
TLSNotary. That add refuses an id the account already holds in the same
form, so most users unlink the imported link first; see the consequence
of unlinking below. A Telegram link records nothing its sender does not
choose, so a Telegram id in the table never backs a commitment, even when
linked again; the same holds for GitHub, Discord and Twitter ids when
genesis schedules `keylessWeb2Identity` later than 0. Unlike an award,
this decides stored rows, which is one more reason the restart check
keeps every node's table equal.

Consequence: unlinking an imported identity still deducts its points, as
on testnet, and linking it again pays nothing. The points of an imported
identity are kept only while it stays linked.

## Points not carried over

Some testnet accounts are flagged as farmed. Their points are a genesis
decision: once the genesis is published the snapshot cannot change, and
after launch points cannot be lowered by an award (`GCR.awardPoints` refuses
`points <= 0`), only by a fork. Flagged accounts are left out of the
leaderboard, nothing else.

State at `v1.0.0-rc.11`: `data/snapshot/gcr_main.jsonl` holds 14,216
accounts; 4,653 are flagged and hold 64,760 of the 170,404 points. The
carry-over builder (`scripts/state-snapshot/carryover.ts`) copies points
unchanged, and has no option to zero a list yet. Until that option exists
and is run, every flagged account keeps its points at block 0.

| Group | Accounts | Points | Decision | Approver | Date |
|---|---|---|---|---|---|
| A: referees of the two scripted roots (`0x9e91f5f593…`, `0x32d6dca811…`) | 1,949 | 18,913 | zero | TBD (owner) | 2026-11-06 |
| B: the `0xd959…` referral tree | 1,601 flagged + 824 unflagged | 29,539 | TBD (owner): zero all, zero flagged only, or keep | TBD (owner) | TBD |
| C: 19 smaller roots | 1,081 | 12,294 | TBD (owner): zero, or a per-root timing check first | TBD (owner) | TBD |
| D: 22 flagged roots | 22 | TBD | TBD (owner): zero, and whether they can ever be restored | TBD (owner) | TBD |

The zeroed list is a declared input of the snapshot build: one sorted
address list per build, its sha256 recorded in the snapshot manifest, so
anyone can rebuild the snapshot and get the same `snapshot.manifestSha256`.

| Item | Value |
|---|---|
| Zero-points list sha256 | TBD (filled in when the snapshot is rebuilt) |
| Accounts zeroed, points removed | TBD |
| Snapshot manifest sha256 after the rebuild | TBD |

If the list is not ready before the genesis is sealed, the owner either
accepts carrying every flagged account's points over, to be corrected
later by a fork, or the launch moves. That choice is recorded here.

## Web2 unlink

Before the fork, a Web2 unlink removes every link whose username equals
the one in the request, and deducts once. The username is supplied by the
client and is not unique, so two platform accounts under one username were
removed for one deduction, and both could be linked again for two awards.
A platform account stored under two usernames could also be unlinked under
one of them while the other kept it linked.

Under the fork an unlink removes exactly one platform account:

- With a `userId` in the request, every link of that account on that
  platform is removed (ids compared in their canonical form, so `7` and
  `"7"` are one account).
- With only a `username` (what the SDK sends today), the link with that
  username is found. Every link with that link's `userId` is removed. If
  two links carry the username, the unlink is refused until the request
  names the `userId`.
- A link stored without a `userId` cannot be named by one. A request whose
  username finds only that link removes only that link. The snapshot holds
  exactly one such link (a Twitter link). It is not in
  `genesis_imported_identities`, since it has no id to key by, so a later
  link of the same Twitter account with its real id can earn the award
  once.

TLSN unlinks follow the same rules, restricted to links proven with TLSN.
Under the fork a TLSN unlink, like a Web2 one, may name the link by
`userId` alone; before the fork it still needs a username.

The snapshot has no account holding two links with one username and
different `userId`s, so no imported account is stuck behind the refusal
above. New accounts in that state can unlink once the SDK sends `userId`
(an optional field on the remove builder).

## Build the snapshot and reproduce its hash

The launch snapshot is a pure function of the testnet snapshot and the
launch validator list:

```bash
bun run snapshot:verify
bun run snapshot:carryover --in data/snapshot \
    --validators mainnet/genesis.json --out mainnet/snapshot
bun run snapshot:rehash --check --outdir mainnet/snapshot
sha256sum mainnet/snapshot/manifest.json
bun scripts/genesis-hash.ts --genesis mainnet/genesis.json --snapshot mainnet/snapshot
```

`--validators` reads the genesis file's `validators` array (a bare JSON
array of the same entries also works). Each entry needs a lowercase `0x` +
64 hex `address`, `status`, `connection_url` (a URL or null),
`staked_amount` in OS units as a decimal string, and integer `first_seen`
and `valid_at`; `unstake_requested_at` and `unstake_available_at` must be
absent or null. The rows are written sorted by address.

The script:

1. verifies the input snapshot against its manifest and refuses one whose
   `fork_state` does not record `osDenomination` as applied;
2. sets each `gcr_main.jsonl` row's `balance` to `"0"`. A row that does not
   survive a JSON parse and serialise unchanged is refused, so no other
   byte of a row can change;
3. writes `validators.jsonl` from the list;
4. copies the storage program and identity commitment files;
5. writes `manifest.json`: the source manifest with the new `gcr_main.jsonl`
   and `validators.jsonl` entries, `transforms_applied.balances_zeroed` and
   `validators_from_launch_list` set to `true`, and a `carryover` block with
   the sha256 of the source manifest. The launch list is bound through the
   `validators.jsonl` entry, not the bytes of the `--validators` file: the
   genesis file gets `snapshot.manifestSha256` after the build, and a
   rebuild from that final genesis must give the same manifest;
6. verifies the output and refuses an output directory that is not empty.

Two runs on the same inputs give the same bytes. For
`data/snapshot` (source manifest sha256 `5dfa4b2c…7c63da4`) 1,329 of
14,216 accounts held a balance; the output is about 32 MB, the same size
as the input. Put the printed manifest sha256 into the genesis
`snapshot.manifestSha256`. The genesis hash changes with it.
