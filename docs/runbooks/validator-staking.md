---

## type: runbook
title: Validator Staking, Unstaking and Exit
date: 2026-11-11
status: active

# Validator Staking, Unstaking and Exit

Once the `nftValidatorGating` fork is active (`forks.nftValidatorGating` in
the genesis file; `null` means never), a validator seat is backed by a Demos
Node NFT and carries no DEM: the stake is 0 and stake, unstake, exit and
challenge transactions pay no gas. Before the fork, or on a chain that never
schedules it, seats are DEM bonds (`bun run validator:stake --amount <DEM>`)
and nothing below about NFTs applies. Staking transactions of either kind are
accepted only while `tokenStaking` is active. Mainnet schedules both at
block 0: its genesis validators are seated by their NFTs, and anyone with an
allowlisted NFT can take a seat from block 1.
The NFT stays in your Solana wallet; you prove you hold it with one signed
Solana transaction, then stake from the node's identity. This runbook walks
through the whole lifecycle: proof, stake, re-stake, unstake, exit, and what
happens if the NFT leaves your wallet.

Every command below runs from the node's checkout directory and signs with
the node's identity file (`.demos_identity`, or `--identity <file>`).

## Before you start

- The node is running, synced, and reachable on its public URL.
- The node can reach Solana mainnet. It reads, in order, `SOLANA_RPC`, then
`https://mainnet.helius-rpc.com` when `HELIUS_API_KEY` is set, then the
comma-separated `VALIDATOR_SOLANA_RPCS`, or by default the free public
endpoints `api.mainnet-beta.solana.com`, `api.mainnet.solana.com`,
`solana-mainnet.gateway.tatum.io` and `solana-rpc.publicnode.com`. No
key is required; the node starts without one and only warns at boot when no
endpoint answers. Every validator reads Solana when it admits a stake or a
challenge, so a node that cannot reach any endpoint leaves those transactions
out of its blocks until it can. Whether a wallet still holds its NFT is asked
of every endpoint: the node refuses a seat for it only when at least two
endpoints answered (one if only one is configured) and all of them agree, so
configure two or more. A challenge's transfer and the seat's proof count only
when endpoints with at least two different host names return the same slot,
outcome and balances of the recorded mint and owner (a port does not count: two
endpoints on one host name are one). "Not found", malformed answers, errors and
timeouts abstain, and agreement fails if two or more distinct views each have at
least two host names. Host names stand in for independent
sources: list endpoints run by different providers, since two names of one
provider, or `localhost` and `127.0.0.1`, are not independent. A node whose
endpoints have fewer than two host names admits no challenge, and says so at
boot. A seat's proof is as
old as the seat, and an endpoint that keeps only recent transaction history
answers "not found" for an older proof or transfer and abstains, so it cannot
count toward the two agreeing hosts. Challenges against older seats therefore
need at least two configured endpoints on different host names to keep full
transaction history; while fewer than two do, they may not be admitted.
Current-holder and burn evidence (under `seatHolderChallenge`) reads current
account state and needs no history.
Set `VALIDATOR_SOLANA_RPCS` to such endpoints only: a non-empty list replaces
the two default endpoints, while `SOLANA_RPC` and `HELIUS_API_KEY` are added
in front of it, so leave those unset or point them at full-history endpoints
too. The node reads all three from `.env` (`src/config/loader.ts`). Move
every validator to full-history endpoints together: while their endpoint
sets differ, a challenge against an older seat can cost a failed consensus
attempt at the heights a full-history node leads. At boot
the node asks each endpoint for its first available block and warns, naming
the hosts not known to keep full history, unless the endpoints that report 0
span at least two hosts (the others then abstain); `launch-go-no-go` and `genesis-seeds` print the same
warning when they check the launch proofs. No warning does not show that an
endpoint serves old transactions. Before relying on it, check that each
endpoint returns an old transaction, such as a seat's recorded proof, with
`getTransaction`. On the default endpoint list the
boot check warns, and challenges against older seats may not be admitted
until the configured endpoints include ones that keep full history on at least
two hosts (`VALIDATOR_SOLANA_RPCS`). An endpoint that reports a first available block above 0,
or does not answer the check, is named as not known to keep full history (one
backed by an archive may still serve older transactions). The warning does
not stop the node.

A stake's NFT proof, and the proof of a seat it would
evict, count only when endpoints on at least two different hosts (the host name;
a port does not count) return the same transaction view; "not found", malformed
answers, errors and timeouts abstain. A node whose endpoints have fewer than two
host names admits no stake that takes a seat, and says so at boot; the two
default public endpoints are two hosts. A stake whose NFT backs another
address's seat is admitted only when endpoints on at least two distinct host
names also return the proof that seat was taken with, however old it is: an
endpoint that answers "not found" abstains and does not count toward the two.
So such a stake may not be admitted while fewer than two configured hosts keep
full transaction history. List endpoints that keep full
transaction history on at least two hosts in `VALIDATOR_SOLANA_RPCS`;
`SOLANA_RPC` and `HELIUS_API_KEY`, when set, are added to that list. The boot check, launch-go-no-go and genesis-seeds warn (and do not
refuse) when fewer than two configured hosts are known to keep full history,
naming each endpoint not known to: its first available block is above 0, or
it did not answer. No warning does not
show that an endpoint serves old transactions. Before relying on it, check that
each endpoint returns an old transaction, such as a seat's recorded proof, with
`getTransaction`.
- The Solana wallet that holds the Node NFT, with a little SOL for one
transaction fee. The mint must be on the node's allowlist
(`src/features/staking/nft-allowlist.json`).
- `EXPOSED_URL` is set in `.env`. The stake records it as your validator's
connection URL and refuses to run without a valid one. `--rpc` only picks
the node the transaction is submitted through; without it the script takes
the first entry of `demos_peerlist.json`, or, when that entry runs a network
whose user calls go through an OmniPoint gateway (mainnet), that gateway.

Seat states, as `getValidatorInfo` reports them:


| Status    | Code | Meaning                                             |
| --------- | ---- | --------------------------------------------------- |
| active    | `2`  | Holds a seat and signs blocks                       |
| unstaking | `3`  | Asked to leave; still seated until the lock elapses |
| exited    | `0`  | No seat; a new proof is needed to re-enter          |




## 1. Prove the NFT

The proof is one Solana transaction signed by the wallet that holds the NFT:
a transfer of the NFT from your token account to that same account, plus a
memo `demos-validator:<your node address>`. The NFT does not move. The node
sends the signed bytes to Solana through its own RPC endpoints.

Pick one of the two ways.

### A. Browser wallet on the staking page

The node serves the page at `/staking` on its RPC port while it holds no
seat. Once seated the page answers 404. The page builds the transaction your
wallet signs, so open it only over a connection nobody can tamper with: the
ssh tunnel below, or https served by your own proxy in front of the node.
The page asks the network's gateway about seats, so it answers 503 while the
gateway is unreachable.
On a plain http address anyone on the path can swap the page and ask your
wallet to sign something else, whichever wallet you use.

1. Open the page through the tunnel. It shows the node's validator address.
2. Connect a wallet. Phantom, Solflare, Backpack, MetaMask and other Wallet
  Standard wallets are listed.
3. Pick the Node NFT from the list, or paste its mint.
4. Press **Sign proof** and approve the transaction in the wallet. The page
  waits for Solana finality, up to three minutes, then prints the exact
   stake command. **Copy command** copies it.

Tunnel the node's RPC port to your machine and open the page through the
tunnel. Phantom also refuses a plain http page on any host but `localhost`
or `127.0.0.1`.

```sh
ssh -N -L 53550:127.0.0.1:53550 <user>@<node host>
```

Then open `http://localhost:53550/staking`. Replace `53550` with the node's
`RPC_PORT` if you changed it. With a password login, ssh asks for the
password and nothing else is needed. For a Docker node the port is published
on the host, so the same tunnel works. Leave the ssh session open until the
page prints the stake command.
For a Docker node, run the printed command inside the node container:
`docker exec <node container> bun run validator:stake --nft-proof <signature>`.

### B. Command line with a key file

```sh
bun run validator:nft-proof --mint <MINT> --keypair <key file>
```

The key file is a `solana-keygen` JSON byte array, a base58 private key as
exported by Phantom or Solflare, or a BIP-39 mnemonic (`--account <n>` picks
the account index). The command waits for Solana finality and prints the
stake command.

To prove and stake in one step:

```sh
bun run validator:stake --nft-mint <MINT> --solana-keypair <key file>
```



## 2. Stake

```sh
bun run validator:stake --nft-proof <solana signature>
```

The node checks, against Solana, that the proof is finalized, was signed by
the wallet that holds the NFT, names this node's address in its memo, and is
less than a day old. Make the proof and stake on the same day; an older proof
is refused and you sign a new one. The mint must be on the allowlist and the
wallet must still hold the NFT when the stake is confirmed.

If another validator's seat is backed by the same NFT, your stake evicts it:
the newer proof wins. The reverse also holds, so keep the NFT where it is.
A stake that evicts a seat is admitted only when the members' Solana
endpoints return the proof that seat was taken with, so endpoints that do not
keep history back to it can keep the stake out.

Seat transactions pay no gas, so each node holds a sender to 3 stakes or
challenges a minute and 2 waiting in its pool, and a proof Solana refused
stays refused on that node for 10 minutes without another read. These holds
apply to pool admission only: every validator that merges the transaction
reads Solana again, so the committee judges it as the chain is now. A node
runs at most 8 Solana reads at once, shares one read of the same record
for about a round, and judges at most 16 seat transactions per merge (the
16 with the lowest hashes, so every member judges the same ones). A block
takes at most 16 seat transactions, again the lowest hashes, and only ones
the validator judged admissible itself; a seat transaction past any of
these bounds waits for a later round. After a
refused proof, sign a new one rather than resending the same signature.

Each node also keeps one seat-intake budget across remote RPC confirm and
gossip for seat transactions that read Solana (burst of 6, refilling at 1 every
2 seconds). When that budget is spent, intake refuses with `seat transaction
intake busy` without consuming the sender's per-minute limit. Plain loopback
requests without proxy headers, and HTTP requests carrying a body-bound
signature naming this node as audience signed with this node's own key or the
sudo key, skip this budget; timestamp-only SDK and CLI headers, and requests
signed with another staked validator's key, do not. Submitting through your own
node works only when that node is already staked (for example, a seated
operator's challenge), because an unstaked node cannot publish transactions to
the network; for a stake, retry later or submit to another staked node. Under
Docker with published bridge ports, a host `localhost` call reaches the
container from the bridge gateway rather than loopback and is not
loopback-exempt; run inside the container (`docker compose exec`) or send a
body-bound, audience-bound request signed with the node's own key or the sudo
key. Over
OmniProtocol, addresses in `WHITELISTED_IPS` are exempt as well.

### Re-stake

The same command without a proof re-stakes an existing seat:

```sh
bun run validator:stake
```

A re-stake must not carry `--nft-proof`. Re-staking while unstaking cancels the
unstake and makes the seat active again.

## 3. Unstake

```sh
bun run validator:unstake
```

The seat must be active with no unstake already requested, and the active
set must keep at least the committee floor (2/3 + 1 of `shardSize`, 7 on
mainnet) without it. The status
becomes `unstaking` and a lock starts: `NFT_UNSTAKE_LOCK_BLOCKS` (20) blocks
for an NFT seat, `UNSTAKE_LOCK_BLOCKS` (1000) for a DEM-bonded seat. During the lock the node keeps its seat and keeps signing. The
NFT is still bound to the seat, so a transfer out of the wallet during the
lock can still be challenged.

## 4. Exit

```sh
bun run validator:exit
```

Accepted only when the status is `unstaking` and the lock has elapsed. The
seat closes, the recorded stake goes to zero, and the status becomes
`exited`. Re-entering later needs a fresh proof and a full stake.

## If the NFT leaves your wallet

Any node can challenge a seat whose NFT left the recorded wallet:

```sh
bun run validator:challenge --validator <0x...> --transfer <evidence>
```

Without the `seatHolderChallenge` fork, only a 64-byte transfer signature counts as evidence. Under `seatHolderChallenge`, `evidenceTx` accepts three base58 forms:

- **Current-holder token account (32 bytes):** the Solana token account currently holding the seat's NFT for another wallet. The node verifies current account and mint state across configured endpoints; valid when endpoints on at least two distinct host names agree that the account holds `mint` with `amount = 1`, `owner != recorded.owner`, `supply = 1` and `decimals = 0`. Only answers from the slot of the seat's proof on count, so a host that lags behind the proof abstains; that slot is read from the proof transaction, as for a rebind, so endpoints must keep full history.
- **Burned mint (32 bytes, equal to the recorded mint):** valid when endpoints on at least two distinct host names agree that the mint's current `supply` is `0`, with no transaction history read.
- **Transfer signature (64 bytes):** a finalized Solana transaction that moved the NFT out of the recorded wallet after the seat's recorded proof, verified when endpoints on at least two distinct host names return the same slot, outcome and balances of the recorded mint and owner.

"Not found", malformed answers, errors and timeouts abstain, and two competing views each on two hosts count as disagreement. Short of two-host agreement, the challenge `could not be verified` and can be sent again once configured endpoints agree. A transfer signature also needs the seat's proof, which is as old as the seat: challenges citing one against an older seat need at least two configured endpoints on different hosts to keep full transaction history. A verified challenge closes the seat at once, with
no lock, unless closing it would leave the active set below the committee
floor: then the challenge is refused and the seat stays until another
validator enters, after which the same challenge can be sent again. Moving the NFT between two token accounts of the same wallet does
not count as leaving. Keep the NFT in the proving wallet for as long as you
hold the seat; to hand the seat to a new address, move the NFT and let the
new holder prove and stake, which evicts the old seat. Under `seatHolderChallenge`, a cross-owner rebind whose proof is not later than the evicted seat's recorded proof still rebinds when current Solana state shows the proof's post-balance token account holding the NFT for the new owner (`supply = 1`), counting only answers from the recorded proof's slot on.

A seat that still holds a DEM bond from before the fork is never evicted or
taken over by an NFT proof; it leaves through unstake and exit, which refund
the bond.

## Checking the seat

Ask any node for `getValidatorInfo` with the validator address (the SDK
exposes it as `demos.getValidatorInfo(address)`), or `getValidators` for the
whole set. The reply carries the status, the staked amount, the unstake
block numbers and the NFT mint, wallet and proof signature on record.

## Common refusals


| Message                                                           | Cause                                                                                           |
| ----------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| `proof ... names 0x..., not this node's address`                  | The proof was signed for another node address; sign a new one from this node's page or identity |
| `NFT ... is not eligible`                                         | The mint is not on the allowlist                                                                |
| `NFT ownership rejected: nft.owner no longer holds the NFT`       | The NFT left the proving wallet                                                                 |
| `NFT proof could not be verified: ...`                            | Fewer than two Solana endpoints on different hosts returned the same proof view (or two views each had two hosts; for a stake whose NFT backs another address's seat, fewer than two hosts had that seat's older proof); retry, check `SOLANA_RPC`, `VALIDATOR_SOLANA_RPCS` or `HELIUS_API_KEY` and configure at least two hosts that keep full transaction history. Or this node's Solana read lane is busy (`Solana read limit reached` / `no Solana read slot`): nothing is wrong with the endpoints; retry |
| `Challenge evidence could not be verified: ...`                   | Fewer than two Solana endpoints on different host names returned the same slot, outcome and balances of the recorded mint and owner for the transfer and proof (or two views each had two hosts); retry once at least two hosts have the transfer and the seat's proof, and configure endpoints on two or more host names. For an older seat, at least two configured hosts must keep full transaction history (the boot warning names any endpoint not known to): see the requirements above |
| `A top-up cannot carry an NFT proof`                              | Drop `--nft-proof`; the seat already exists                                                     |
| `An allowlisted node NFT proof is required to become a validator` | The node has no seat and the stake carried no proof                                             |
| `Lock not elapsed`                                                | Exit sent before `unstake_available_at`; wait                                                   |
| `... would leave N active validators, below the committee floor of 7` | The unstake or eviction would leave too few validators for a committee; wait for another seat |
| `Too many seat transactions from ...`                             | More than 3 stakes or challenges from this address in a minute; wait                            |
| `Sender already holds 2 seat transactions in the pool`            | Wait for the pending ones to be included or dropped                                             |
| `seat transaction intake busy`                                    | This node's seat-intake budget (burst 6, 1 every 2 s across remote RPC and gossip) is spent. For a stake, retry later or submit to another staked node (an unstaked node cannot publish transactions). Submitting through your own node works only when that node is already staked (for example, a seated operator's challenge): over plain loopback (not proxied) or `docker compose exec`, or over HTTP with a body-bound signature naming that node as audience signed with that node's own key or the sudo key (timestamp-only SDK/CLI headers and other staked validators' keys are not exempt). Under Docker with published bridge ports, a host `localhost` call arrives from the bridge gateway and is not loopback-exempt |
| `Validator must be unstaking before exit`                         | Unstake first                                                                                   |
| Staking page answers 404                                          | The node already holds a seat                                                                   |
| Page shows no wallets                                             | On http, Phantom hides itself; open the page through the tunnel above                           |
