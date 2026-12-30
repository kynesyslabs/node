# Cutting a release

Every validator runs the same artifact: an image built from a signed tag,
built twice from clean checkouts, published only when both builds produce
the same manifest digest. This page is the operator side of that rule.

## What is pinned

| What | Where | Why |
| --- | --- | --- |
| Bun version | `.bun-version` (also read by CI's `setup-bun`), mirrored in `package.json` `packageManager` | the runtime and the lockfile reader are one exact version everywhere |
| Base images | `Dockerfile`, `testing/devnet/Dockerfile`: tag plus `@sha256` digest | a tag such as `1.3-debian` moves; a digest does not |
| Postgres | `docker-compose.yml` (and the devnet and multinode compose files): `postgres:16-alpine` plus `@sha256` index digest | every Docker-track validator runs the same database server build |
| Node.js (gossip sidecar runtime) | `Dockerfile` `NODE_VERSION` + `NODE_SHA256` | one release, checked against its published checksum |
| Dependencies | `bun.lock`, installed with `--frozen-lockfile` on every path (`Dockerfile`, `scripts/run`, `scripts/install-deps.sh`, `scripts/reset-node`, CI) | the install fails instead of silently rewriting the lockfile |
| Lifecycle scripts | only the packages in `package.json` `trustedDependencies` (bufferutil, sqlite3, utf-8-validate); no `bun pm trust --all` anywhere | a new dependency's install script cannot run on a validator |
| Launcher | `./run` starts the checked-out commit; `./run -U` is the only way it pulls | a validator never picks up origin's head by accident |
| Launcher, Bun | `./run` refuses a Bun other than `.bun-version` | same reader of the lockfile on every host |
| Launcher, dependencies | `./run` installs from the lockfile on every start | a checkout moved to a new tag never runs on the previous tag's modules |

When you bump Bun, change `.bun-version`, `packageManager` in `package.json`
and both Dockerfiles together.
To find the digest of a new base image:

```bash
docker buildx imagetools inspect oven/bun:1.4.4-debian | grep Digest
```

The repo policy is enforced by `tests/release/reproducibleRelease.test.ts`
(`bun run test:release`, which uses the jest pinned in the lockfile and needs
`jq` installed, as the release workflow does).

## Signing keys

`.github/allowed_signers` lists who may sign a release tag, one line per
key in the OpenSSH allowed-signers format:

```
release@kynesyslabs.com namespaces="git" ssh-ed25519 AAAA...
```

A signer configures git in the checkout used to tag. The first two lines are
needed once; run the last four again before each tag, because the signer
file is a copy of the list at that moment and goes stale when a signer is
added or removed. The copy goes into the clone's own `.git`, as in
`INSTALL.md` step 1:

```bash
git config --global gpg.format ssh
git config --global user.signingkey ~/.ssh/<key>.pub
git fetch --tags origin stabilisation &&
SIGNERS="$(git rev-parse --absolute-git-dir)/demos-allowed-signers" &&
git show origin/stabilisation:.github/allowed_signers > "$SIGNERS" &&
git config gpg.ssh.allowedSignersFile "$SIGNERS"
```

Keep the private key off the validators and out of CI. How a holder
generates the key offline and gets it listed, and why a final release needs
three holders: [release-signing-key.md](release-signing-key.md).

The release workflow does not trust the tag to name its own signers. It
reads `.github/allowed_signers` from the head of `stabilisation`, and it
refuses a tag whose commit is not on `stabilisation`. Both rules depend on
branch protection for `stabilisation` (required review, no force pushes):
whoever can merge there decides who may sign a release. Add or remove a
signer by merging a change to that file; a change made only on the tagged
commit has no effect.

## Cutting a release candidate

First merge a change that sets `version` in `package.json` to the tag
without its `v` (for example `1.0.0-rc.1`). The node reports that version in
`/version`, `/info`, `/health`, the Omni version call and `getNetworkInfo`, and
the workflow refuses a tag that does not match it, so every release names
itself.

```bash
git checkout stabilisation && git pull --ff-only
git tag -s v1.0.0-rc.1 -m "v1.0.0-rc.1"
git verify-tag v1.0.0-rc.1
git push origin v1.0.0-rc.1
```

The `Release` workflow then:

1. checks the tagged commit is on `stabilisation`, verifies the tag
   signature against the `.github/allowed_signers` of that branch's head,
   and checks that the tag is `v` plus `package.json`'s version;
2. builds the image twice, in two independent jobs, from clean checkouts,
   with no cache, `SOURCE_DATE_EPOCH` and `BUILT_AT` taken from the commit,
   and file timestamps rewritten to the commit date;
3. fails if the two manifest digests differ;
4. pushes the verified image to `ghcr.io/kynesyslabs/node:<tag>`, checks
   that the pushed digest is the verified one, and drafts a GitHub release
   with `checksums.txt` (tag, commit, image digest, source archive sha256)
   and the source archive attached.

Publish the draft after the validators have confirmed the digest they run.

## Announcing a release

The draft release is visible only to repository members, so a validator
installs from the announcement alone. Before posting it, run the checks a
validator will run, on the files you are about to send, and post nothing
that fails them:

- `docker compose run --rm --no-deps node bun scripts/genesis-hash.ts --genesis
  /app/data/genesis.json --snapshot /app/mainnet-snapshot` with the release
  image and the files mounted as in INSTALL.md ("Run a released image", steps
  3 and 4) exits 0 and prints no `problem:` line. It reports a `shardSize`
  outside 3-100, fewer validators active at block 0 (status `"2"`, `valid_at`
  0) than the quorum of `shardSize` (2/3 + 1),
  and a validator `connection_url` that is not an http(s) URL with a host
  (and, if it names a port, one in 1-65535).
- every validator `connection_url` in the genesis is exactly the
  `EXPOSED_URL` that operator sent, port included.

The announcement then carries:

1. the tag, and the full `checksums.txt` (tag, commit, image digest, source
   sha256) pasted or attached, since the draft cannot be downloaded;
2. each signer's email and `SHA256:` fingerprint
   ([release-signing-key.md](release-signing-key.md), "Publish the
   fingerprint");
3. for a new network or a reissued genesis: `genesis.json`, `snapshot.tar`
   and a `SHA256SUMS` covering both, and the four values a validator compares
   (genesis hash, genesis block hash, fork schedule digest with chain id,
   snapshot manifest sha256), attached to that release when it is published
   ([../mainnet/genesis-hash.md](../mainnet/genesis-hash.md), "Publication").
   Any other release links that published release and repeats the four
   values, so a validator installing for the first time from a later release
   finds the network's files and checks them the same way;
4. the peer list: one `public key -> EXPOSED_URL` line per validator, the
   same URLs as the genesis;
5. whether `docs/mainnet/parameters.env` changed and whether the release adds
   a migration.

A reissued genesis is a new chain: say so, and point the validators at
INSTALL.md, "After the genesis is reissued".

## What a validator runs

Before changing `IMAGE_TAG`, verify and check out the release tag, so the
compose file, scripts and parameter sheet match the image. The signer list
goes into the clone's own `.git`, as in `INSTALL.md` step 1:

```bash
TAG=v1.0.0-rc.1

OLD_HEAD="$(git rev-parse HEAD)" &&
git fetch --tags origin stabilisation &&
SIGNERS="$(git rev-parse --absolute-git-dir)/demos-allowed-signers" &&
git show origin/stabilisation:.github/allowed_signers > "$SIGNERS" &&
git config gpg.ssh.allowedSignersFile "$SIGNERS" &&
git merge-base --is-ancestor "$TAG" origin/stabilisation &&
git verify-tag "$TAG" &&
git checkout "$TAG"
```

The first line records the commit the checkout is at now. If this chain
stops, do not continue the upgrade. A good signature from a key you cannot
match is a failure: the email `git verify-tag` prints must be a signer the
announcement names, and the `SHA256:` fingerprint the one that signer
published outside GitHub (see `INSTALL.md` step 1). The chain has already
checked out the new tag by then, so before anything else go back to the
commit the first line recorded, in the same shell: `git checkout "$OLD_HEAD"`.
Then do not continue the upgrade.

Run the chain once; to read the signature again, run `git verify-tag "$TAG"`,
which moves nothing. If the shell is gone or the chain ran twice, `OLD_HEAD`
is empty or holds the new tag's commit. Go back instead to the release named
by `IMAGE_TAG` in `.env`, the part before `@` (`git checkout vX.Y.Z` for
`IMAGE_TAG=vX.Y.Z@sha256:<digest>`): it still names the release the node
runs, because this chain runs before `IMAGE_TAG` changes. If `IMAGE_TAG` is
still `local` (an image built from this checkout), find the way back in
`git reflog`: the oldest `checkout: moving from <place> to <tag>` line of
this upgrade names the commit or branch to check out.

In the node's `.env` (see `INSTALL.md`, Docker track), pin the image by tag
and digest, copied from `checksums.txt`. If the release changes
`docs/mainnet/parameters.env`, the announcement says so and every validator
updates the same lines in `.env` before restarting; `node-doctor --production`
fails until they match. `SUFFIX` is the install's `INSTANCE_SUFFIX`, empty
on a host with one install (INSTALL.md, "Run a released image", step 3).

```
IMAGE_NAME=ghcr.io/kynesyslabs/node
IMAGE_TAG=v1.0.0-rc.1@sha256:<digest from checksums.txt>
```

```bash
./scripts/node-doctor --production &&
docker compose pull node &&
docker compose up -d --wait postgres &&
docker compose run --rm --no-deps --name "demos-migrate$SUFFIX" node bun run migration:show
```

The leading `node-doctor --production` gates this chain: its Solana
seat-proof-history check FAILs (exit 1), stopping the `&&` chain, unless at
least two Solana RPC hosts keep full transaction history. The three public
defaults do not, so set `VALIDATOR_SOLANA_RPCS` to full-history endpoints
first — see [../mainnet/parameters.env](../mainnet/parameters.env).

`migration:show` is read-only; each `[ ]` line is a pending migration. If it
lists one, back up the database first ([database-migrations.md](database-migrations.md),
step 1). On a first install there is nothing to back up. Then, only if the
block above ended without an error:

```bash
./scripts/node-doctor --production &&
docker compose stop reaper node &&
docker compose run --rm --no-deps --name "demos-migrate$SUFFIX" node bun run migration:run &&
docker compose up -d --no-build &&
docker image inspect --format '{{index .RepoDigests 0}}' \
  "$(docker inspect --format '{{.Image}}' "$(docker compose ps -q node)")"
```

Each block is one `&&` chain, so a host that fails a node-doctor check never
pulls or starts, and a failed pull, Postgres start or `migration:run` stops
the chain before `up`: the new release never starts on the old schema.
`--no-build` keeps compose from building a local image when the
pull fails, which would run code nobody signed. The last line prints the
digest the container runs; it must match
`checksums.txt`. Post it on the release thread.

The node does not migrate the database at boot, so the migration step sits
between `pull` and `up -d`: the new image is already local and the old node
is not yet replaced. `stop reaper node` keeps Postgres up (stopping the node
alone lets the reaper stop the whole stack). With nothing pending,
`migration:run` only reports that and changes nothing, so the second block is
the same for every release. A node started with migrations still pending
refuses to boot and names the command.
Procedure, including the backup: [database-migrations.md](database-migrations.md).

A bare-metal validator (`./run`) runs the same verify-and-checkout chain, then
starts `./run`:

```bash
git fetch --tags origin stabilisation &&
SIGNERS="$(git rev-parse --absolute-git-dir)/demos-allowed-signers" &&
git show origin/stabilisation:.github/allowed_signers > "$SIGNERS" &&
git config gpg.ssh.allowedSignersFile "$SIGNERS" &&
git merge-base --is-ancestor v1.0.0-rc.1 origin/stabilisation &&
git verify-tag v1.0.0-rc.1 &&
git checkout v1.0.0-rc.1 &&
./run
```

The chain stops at the first failing check, so `./run` never starts an
unverified tree. The chain upgrades a host whose database already has its
schema: a new host starts with the first-install steps in `INSTALL.md`
(`./run -c true`), since a plain `./run` refuses to boot on an empty database.
The full walk-through is in `INSTALL.md`. Here `./run` stands for the host's
own launcher command with all its options (`-d <PG_PORT>`, `-p`, `-i`, ...):
a plain `./run` falls back to the defaults, Postgres on 5332 among them. If
the release adds a migration, leave `./run` off the chain and migrate first.
Install the release's dependencies first: `./run` would install them, but
only when it starts, after the migration. The launcher stops its Postgres
together with the node, so start it alone from its folder, wait until it is
ready, back up, then go back to the node checkout and migrate there
([database-migrations.md](database-migrations.md), bare-metal track):

```bash
bun install --frozen-lockfile   # from the node checkout, right after the checkout
(cd postgres_<PG_PORT> && PG_PORT=<PG_PORT> docker compose up -d)
until docker exec postgres_<PG_PORT> pg_isready -q -h 127.0.0.1 -U demosuser -d demos; do sleep 1; done
# the launcher passes its port only to the node it starts; .env may name another
PG_HOST=localhost PG_PORT=<PG_PORT> bun run migration:show   # from the node checkout; [ ] = pending
# back up (database-migrations.md step 1), then restart with the host's usual
# launcher options; -d must name the port just migrated:
PG_HOST=localhost PG_PORT=<PG_PORT> bun run migration:run && ./run -d <PG_PORT> <other launcher options>
```

## Rolling upgrades

On a running network, validators upgrade one at a time, whatever the number
of validators:

1. Upgrade one validator with the blocks above.
2. Wait until it is back in the committee: healthy, at the network head, and
   signing blocks. The check is in
   [chain-halt-recovery.md](chain-halt-recovery.md), "Restart and upgrade
   rule". Post its running digest on the release thread.
3. Only then start the next one.

Each stop costs the committees it sits in one vote, and a restarted node sits
out rounds until its restart signing floor passes, so two validators down at
once can stop a committee that holds both. If a just-restarted validator
logs `Timeout waiting for green light` for the same block twice, restart it
once more (`docker compose restart node`). From `v1.0.0-rc.13` the validator
leaves a round the secretary abandoned and joins the newer one on its own, so
this restart is a fallback there.

## Upgrade notes

- From the first release after `v1.0.0-rc.5`: a node started with `--proxy`
  (`docker-compose.proxy.yml`) refuses to boot while `METRICS_BASIC_AUTH_HASH`
  is empty or still the shipped placeholder. Before upgrading, set the hash, or set
  `PROXY_ALLOW_PLACEHOLDER_AUTH=true` to boot without one (see `.env.example`).
- From the first release after `v1.0.0-rc.5`, peer-to-peer auth changes on the
  wire and every node of a network must be upgraded together (mainnet starts
  on this release). Omni requests are signed with mode `0x06`, which covers the
  network's genesis hash, the identity of the node the request is sent to, the
  opcode, the sequence, the timestamp and the payload hash, so a node cannot
  pass a request it received on to another node as its sender. Each signed
  message is accepted once per process: the
  record of accepted messages is kept in memory and is lost on a restart, so a
  frame captured before a node restarts can be accepted once more while its
  timestamp is still inside the 5-minute clock-skew window. A frame signed on
  another network fails verification. A new node refuses the old modes `0x03`/`0x04`; an
  old node refuses `0x06` (`does not bind the payload`) and closes the
  connection, and the sender falls back to HTTP.
- In the same release, HTTP peer requests sign the body too: the signature
  covers the genesis hash, identity, timestamp and the SHA-256 of the body,
  sent in a `body-hash` header, so a request from another network is
  refused. `hello_peer`, `mempool` and `consensus_routine` are
  refused without it (HTTP 401). An old node answers a new node's signed
  request with `401 Invalid signature`; a new node refuses an old node's
  peer methods and still accepts the old form for client methods, which is
  what the SDK sends. Together with the Omni change, old and new nodes do
  not peer with each other.
- From the first release after `v1.0.0-rc.5`, `/health` is a readiness probe:
  503 while the node is booting, dormant or not synced. Probes that must stay
  green while a node catches up (container healthchecks, liveness probes)
  move to `/health/live`, which keeps the old meaning (503 only when
  failing). The shipped Dockerfile and `docker-compose.yml` already use it.
- From `v1.0.0-rc.6`:
  - The node uses the host clock and no longer corrects it from NTP servers.
    Keep host NTP running (chrony or systemd-timesyncd). With `PROD=true` a
    node refuses to boot when its clock is more than 5 s ahead or behind the
    median of the largest group of NTP servers that agree within 2 s of each
    other (at least two, and only if no other group is as large).
  - A balance edit larger than the balance fails on every node. Before, a node
    with `PROD=false` clamped the balance to 0 instead.
  - Mainnet validators append `docs/mainnet/parameters.env` to `.env`, and
    `node-doctor --production` fails on any value that differs from it.
    `DEMOS_DISABLE_FORK_MACHINERY` is refused on any chain id other than
    1 and 1337.
  - Governance transactions are refused until the chain reaches the
    `activationHeight` the genesis gives the `networkGovernance` fork (0 turns
    it on from the first block). The bundled testnet genesis
    (`data/genesis.json`) does not schedule it, so governance transactions
    fail on testnet from this release. A network that used governance before
    keeps it only by scheduling the fork. On a live chain that follows
    [Changing the schedule](fork-schedule-policy.md#changing-the-schedule): a
    height more than 50 blocks ahead, with every validator on the new genesis
    before the window opens.
- From `v1.0.0-rc.7`:
  - Identity proofs verify with the final key of the identity ceremony
    (kynesyslabs/zk_ceremony, drand round 6629366 beacon). Proofs made with an
    earlier development key are refused; clients need `@kynesyslabs/demosdk`
    4.0.20 or later. Block apply and sync verify each attestation again with
    the key in the image, so a chain that already holds attestations made
    under an earlier key cannot be replayed or synced by rc.7. No supported
    procedure covers such a chain; the release supports chains without them
    (mainnet from genesis, the rc.6 test network). rc.6 validators still
    confirm proofs made with the development key, so no client may submit an
    identity attestation from the start of the upgrade until the final checks
    pass. Before upgrading each validator, wait until it is at the network's
    current tip (a node that is behind has not seen later blocks), then run
    the check for its install; after the last validator, run it once more on
    every validator, and resume attestations only when all of these return 0.
    The result must be 0:
    - Docker stack (`./run --docker`): query the instance's own database
      container, which uses the database's own user and name, so custom
      `PG_USER` and `PG_DATABASE` work. The container is `demos-postgres`
      followed by the instance's `INSTANCE_SUFFIX` (empty by default,
      `_<port>` for `--port <port>`), or `demos-postgres-devnet` for
      `--devnet`; `docker ps` lists it:
      `docker exec <container> sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -At -c "SELECT count(*) FROM used_nullifiers"'`
    - `./run` install: `docker exec postgres_<PG_PORT> psql -U demosuser -d demos -At -c "SELECT count(*) FROM used_nullifiers"`
    - External database: the same query with the node's `PG_*` connection
      settings.
  - L2PS batch proofs are off unless `L2PS_ZK_ENABLED=true`. Before, the
    aggregator proved whenever the keys were present. The image now ships the
    batch_5 and batch_10 proving keys. Validators do not check batch proofs
    yet, so turning them on changes no consensus result.
  - The ZK merkle-proof and nullifier routes accept canonical decimal as well
    as hex.
- From `v1.0.0-rc.8`:
  - Two new forks, both at height 0 in the mainnet set (27 forks at 0):
    `l2psGate` refuses every L2PS transaction and node call and starts no
    L2PS service, and `tlsnDisabled` refuses `tlsn_request` and `tlsn_store`
    before any fee or token. A network that does not schedule them keeps L2PS
    and TLSNotary as before.
  - `xmProofBinding` moves into the mainnet set at height 0: a cross-chain
    identity proof must sign the `demos-xm:v1` message, so wallets and
    clients that link xm identities need `@kynesyslabs/demosdk` 4.0.21. An
    older SDK's proof (the sender's address) is refused from block 0.
  - `launch-go-no-go` needs `--expected-treasury` (or
    `DEMOS_EXPECTED_TREASURY`) on a mainnet chain id and is NO-GO when the
    genesis names another treasury. A peer whose `gasFeeSeparation` treasury
    differs is handled as a fork-schedule mismatch at any height.
  - The mainnet template carries chain id `8587492`. `launch-go-no-go` and
    `--plan` refuse chain ids `0`, `1`, `1337` and `31337`.
  - A node on a mainnet chain id refuses to boot with
    `DEMOS_ALLOW_UNPINNED_GENESIS` set, pinned or not.
  - `node-doctor --production` fails when `GITHUB_TOKEN`,
    `DISCORD_BOT_TOKEN`, `RAPID_API_KEY` or `RAPID_API_HOST` is empty: web2
    identity links stay on and the node checks them against the providers.
  - The Omni per-identity cap counts inbound connections only. Run one
    process per validator key.
- From `v1.0.0-rc.9`:
  - Two new forks, both at height 0 in the mainnet set (29 forks at 0). A
    network that does not schedule them keeps the rc.8 behaviour:
    - `storageFeeSettlement`: the storage fee of a Storage Program create,
      write or granular write is credited to the burn address and the
      treasury per the network fee split, as gas already is. Before, the
      fee left the total supply. The signed edits and admission do not
      change; only the applied copy carries the credits.
    - `referenceBlockRoom10`: a transaction may reference a block up to 10
      blocks behind the head (1 before the fork), so a transaction
      confirmed at head N stays valid for inclusion until block N+11. The
      room is read at the tip each block is forged on, so sync of older
      blocks applies the rule they were made under. The deep window that
      keeps an expired transaction for inclusion as failed is 50 blocks.
  - A validator abstaining on its own fork schedule is left out of the
    shard after the first round it misses or refuses, so it no longer
    slows every round or halts the chain once drawn as secretary.
  - A web2 proxy request ends at its 30 s deadline even while the origin
    keeps sending bytes. The GitHub and RapidAPI (Twitter) lookups behind
    web2 identity verification have the same 30 s deadline and the
    `web2MaxResponseBytes` size cap.
  - The admin RPC answers only to the genesis `properties.sudoPubkey`; the
    `SUDO_PUBKEY` setting is removed. INSTALL gives the minimum per validator:
    2 dedicated vCPU and 3 GB RAM. Keep host NTP synced: the rehearsal
    clock skew of 4.5 s left 0.5 s before the 5 s refusal.
  - A client whose transaction a launch gate (`l2psGate`, `tlsnDisabled`)
    refuses at RPC validation gets the gate reason instead of
    `GCREdit mismatch`.
  - `node-doctor` (and `--production`) fails when the identity file is
    readable by group or other users (`600` or stricter passes).
- From `v1.0.0-rc.10`:
  - A validator abstains when at least half of the staked set answers with a
    different fork schedule (before: more than half). On an even split both
    halves stop voting and the chain halts until an operator fixes a
    schedule. Before, a quorum mixing both halves kept running while the
    halves applied blocks differently (`storageFeeSettlement` changes only
    the applied copy). A node that applied blocks under a wrong schedule must
    be resynced from a correct peer.
  - The web2 relay closes its outbound origin connection at the request
    deadline and when its caller leaves early, not only the caller's side.
  - `launch-go-no-go --plan` refuses a mainnet genesis that schedules
    `atomicWork`.
- From `v1.0.0-rc.11`:
  - The web2 (DAHR) proxy caps its outbound fetches. Per caller: 2 running
    at once, 10 started per minute, 100 MiB of origin response per hour
    (charged with the bytes read, a refused or cut response included). Per
    node: 32 running at once. A caller is the client address of a
    `web2ProxyRequest` (one IPv6 /64 is one address) and the sender of a
    `web2Request` or DemosWork tx. Over a cap the caller gets result `429`
    `WEB2_FETCH_LIMITED` with a reason and `retryAfterSeconds`. Loopback and
    `WHITELISTED_IPS` skip the per-caller caps. Set with
    `WEB2_MAX_INFLIGHT_PER_CALLER`, `WEB2_MAX_FETCHES_PER_MINUTE_PER_CALLER`,
    `WEB2_MAX_BYTES_PER_HOUR_PER_CALLER` and `WEB2_MAX_INFLIGHT_TOTAL`
    (positive integers, or the node does not start); local to the node,
    no effect on blocks or state. Behind a reverse proxy, `TRUSTED_PROXIES`
    must name it: otherwise every client counts as the proxy, which shares
    one cap, or, for a proxy on the same host, is loopback and skips the
    per-caller caps (only the node-wide cap applies).
  - Rolling restart finding (U-1): a validator restarted while its
    committee was in a round could stay out of every later round at that
    height. On the 3-validator rehearsal this halted the chain for about
    10 minutes until a second restart of that validator. Apply the restart
    rule in [Rolling upgrades](#rolling-upgrades).
- From `v1.0.0-rc.13`:
  - A chain started from an rc.12-or-earlier genesis on a mainnet chain id
    refuses to boot on rc.13: `[GENESIS] Refusing to boot: the genesis does
    not declare l2psSettlement, tlsnVerified`. rc.13 knows these two forks,
    and on a mainnet chain id every fork the build knows must be declared in
    the genesis file. The node stops before it writes anything. This does
    not need a new chain: before the upgrade, the genesis owner publishes
    the network's genesis file with
    `"l2psSettlement": { "activationHeight": null }` and
    `"tlsnVerified": { "activationHeight": null }` added to `forks` and
    nothing else changed, and every validator mounts that file as it
    upgrades. The restart check allows a file that differs from block 0
    only in the fork schedule (`docs/design/genesis-enforcement.md`,
    "Restart"), so `EXPECTED_GENESIS_HASH` and `EXPECTED_GENESIS_BLOCK_HASH`
    stay the same, and `null` entries leave the fork schedule digest as it
    was. Scheduling either fork at a height later is a schedule change (a
    height above the tip + 50, and `tlsnVerified` with its full payload).
    A reissued genesis (new hashes, see INSTALL.md "After the genesis is
    reissued") starts a new chain and is needed only to start over. The
    rc.13 `genesis-hash.ts` and `node-doctor --production` do not report
    this refusal; from rc.14 both do (below).
  - A validator restarted in the middle of a round rejoins the committee
    within a round on its own. The secretary releases a late phase report
    it already released the group from, and a validator that sees the
    secretary open a newer round at the same height leaves its attempt
    without signing and joins that round. Before, it could wait out its
    green light while the round timed out, and only a second restart
    brought it back. No setting; no effect on blocks or state.
  - Genesis balances and validator stakes are read as decimal digits only.
    A genesis with an amount written as `""`, with spaces, a sign, a
    `0x`/`0b` prefix, or a JSON number above 2^53 is refused at boot
    instead of read. Every published genesis already uses decimal strings.
  - Launch tooling: `genesis-hash --snapshot` runs the carry-over import
    check a node runs at boot; `launch-go-no-go` refuses a test-genesis
    treasury on the mainnet chain id; the carry-over builder takes
    `--zero-points`, `--drop-storage` and `--empty-storage` lists.
  - A node on the mainnet chain id refuses to boot with
    `XFF_MODE=legacy`. Remove the setting or set `XFF_MODE=strict` with
    `TRUSTED_PROXIES` before upgrading.
  - Docker validators write logs to the `node_logs` volume instead of the
    container layer. Bare-metal `./run -e` keeps the operator's `PG_PORT`
    instead of forcing 5332.
  - While `editBinding` is active, a transaction the admission rules refuse
    at RPC validation gets `GCREdit mismatch: <reason>`. Before, it got the
    bare `GCREdit mismatch`. A reason the node does not list as public still
    gets the bare text, and the node log has it. Launch-gate refusals keep
    their own text, with no prefix.
  - An empty `RAPID_API_HOST` passes `node-doctor --production` and uses the
    Twitter API45 default.
  - Each RapidAPI (Twitter) provider read is capped at 4.5 s (was 30 s) and
    at most 4 MiB, or `WEB2_MAX_RESPONSE_BYTES` if that is smaller (was
    `WEB2_MAX_RESPONSE_BYTES` alone).
  - A missing `RAPID_API_KEY` is now refused before any request is sent.
    Before, the request went out without a key and RapidAPI refused it.
    Either way the Twitter check fails.
  - L2PS and TLSNotary are on at launch. The mainnet set schedules
    `l2psSettlement` and `tlsnVerified` at height 0 and leaves `l2psGate`
    and `tlsnDisabled` unscheduled (`null`): they are kill switches a running
    chain can schedule later. The set still has 29 forks at 0. `atomicWork`,
    `networkGovernance`, `tokenStaking`, `l2psGate` and `tlsnDisabled` stay
    `null`, and `launch-go-no-go` is NO-GO when any of them is scheduled.
  - `tlsnVerified` carries values every validator must agree on: the
    trusted notary keys (1 to 8 compressed secp256k1 keys), the sha256 of
    the verifier wasm, and the presentation size, freshness and clock-skew
    limits. They are part of the fork schedule digest, so a peer that pins
    other keys is a schedule mismatch. The mainnet template carries
    the keys of the notary key ceremony and the sha256 of the shipped wasm;
    `launch-go-no-go` is NO-GO while either is unset, and refuses the known
    devnet and test notary keys.
  - L2PS settlement (`l2psSettlement`): an L2PS transfer changes L1
    balances only through an `l2psBatch` of up to 9 transfers with a PLONK
    proof that every validator checks before it applies the same balance
    changes. Before, only the node that took the transfer applied its
    balance edits, so state could differ between nodes without any error. A
    batch that fails its checks is included as failed with no changes.
    Transfers in the old format are refused; L2PS clients need
    `@kynesyslabs/demosdk` 4.0.21.
  - Validators that are not subnet members set nothing: they verify with
    the settlement key in the release. With `l2psSettlement` scheduled, a
    node refuses to boot without that key, and a member also refuses to
    boot when its proving key, circuit or first prover fails. These checks
    run before the node serves, syncs or joins consensus. The image ships
    the keys. A bare-metal member builds them with
    `bun scripts/build-l2ps-zk-keys.ts`, which checks the result against the
    committed verification key.
  - `L2PS_SETTLEMENT_PROVERS` (default 1) sets how many settlement proofs a
    member runs at once. Each takes one core and about 1 GB for about 40 s.
    A value above 16 stops the node at start; a value below 1 counts as 1.
    `L2PS_ZK_ENABLED` and the old batch proof keys are obsolete under the
    fork; the node ignores the flag and says so at start.
  - Under `tlsnVerified` every validator verifies TLSNotary presentations
    itself, with a verifier compiled to wasm, shipped in the image and
    pinned by the fork's wasm sha256. It runs in a fresh instance per call,
    with a 64 MiB memory cap and a 1 MiB input cap. Validators still run no
    notary: keep `TLSNOTARY_ENABLED=false` and leave out the `tlsnotary`
    profile, as in INSTALL.
  - When the verifier cannot run while a block applies (a wasm that does
    not match the pin, or an instance that fails), the node throws
    `TlsnVerifierUnavailableAtApplyError` and does not apply the block. It
    gives no verdict, so it never fails a transaction that other nodes
    accept. Check that the node runs the release image by digest, then
    restart it. At RPC validation the same fault refuses the transaction
    with a reason to retry.
  - A `tlsn_request` now writes a token on chain: its id is the request
    transaction hash, its owner the sender, its domain the host of the
    URL, and it expires after 500 blocks. A `tlsn_store` and a TLSN
    identity link each need an unused, unexpired token of their sender for
    the attested server, and use it up. A store must be `onchain` (`ipfs`
    is refused), within the fork's size limit, attested by a listed notary
    key within the freshness window, with no Authorization, Cookie,
    Proxy-Authorization or Set-Cookie value revealed, and must carry the
    `X-Demos-Bind` header for its token. Nodes derive these edits at
    apply; a client cannot send them.
  - New migration `TlsnOnChainTokens1794268800000` on `gcr_tlsnotary`. Run
    it as in [database-migrations.md](database-migrations.md) before
    starting the new image.
  - TLSNotary clients need the next `@kynesyslabs/demosdk` release. The node
    opens a proxy only for a `requestTLSNproxy` sent over the HTTP RPC,
    signed over its body with this node's public key as the audience, by
    the sender of a confirmed, unexpired `tlsn_request` for the same host,
    with the request hash as the token id. Other calls get 401, and
    OmniProtocol refuses the call. The SDK the node pins, 4.0.21, still
    sends the unsigned call.
  - A load balancer that spreads one RPC name over several nodes without
    sticky sessions breaks the proxy. The signed call names one node, so
    another node answers it with 401, and the relay session lives only on
    the node that opened it. Send TLSNotary clients to one node, with
    sticky sessions or a per-node URL.
  - The `wstcp` proxy is gone, and bare metal no longer needs `cargo`. Each
    proxy session is a relay inside the node on one port of
    `TLSNOTARY_PROXY_PORT_MIN`-`MAX`, reached through the reverse proxy's
    `/tlsn/<port>/` route. A session admits one websocket that carries its
    secret session id. It ends 5 minutes after it was granted, after 60 s
    without traffic, at its byte caps, or when either side closes. Per
    node: 3 sessions per token with one live, 2 live per owner, 4 live per
    address, and 6 calls a minute per owner and 20 per address. These
    limits are local to the node and do not affect blocks. The proxy
    answers only with `TLSNOTARY_ENABLED=true`, and with
    `503 PROXY_DISABLED` otherwise.
  - `WSTCP_BIND_HOST` defaults to `127.0.0.1` (was `0.0.0.0`).
    `docker-compose.yml` sets `0.0.0.0` inside the container and publishes
    the window on loopback only. A bare-metal node that served the window
    on a public address needs a reverse proxy on the same host.
    `tlsnotary.getInfo` still advertises `TLSNOTARY_PROXY_PORT` (55688) for
    older clients, but nothing listens on it, and compose now publishes it
    on loopback only. Drop it from firewall rules.
  - Whoever runs the stock notary (`notary-server` v0.1.0-alpha.12) should
    give it 3 GiB. It peaks near 1 GiB per session and keeps a few hundred
    MiB after each one; with 1.5 GiB the third session of a test run was
    killed for memory.
  - A `tlsn_identity_remove` or `web2_identity_remove` with an unknown
    context, or a name such as `constructor` or `__proto__`, is refused at
    RPC validation with `Unsupported <web2|TLSN> context: <name>`. Before,
    the client was told the identity was removed, and the transaction then
    failed in the block and paid its fee. The undo of a TLSN link or unlink
    puts back exactly the link it took, and TLSN identity links accept the
    absolute request target (`GET https://api.github.com/user`) that tlsn-js
    sends.
  - A node on the mainnet chain id refuses to boot without
    `DEMOS_REQUIRE_VALIDATORS=true`, on a fresh start and on a restart. The
    parameter sheet already lists it. A snapshot restore checks each file's
    sha256 as it reads it, and a mismatch rolls back the genesis import.
  - `docs/mainnet/parameters.env` adds `SIGNALING_ENABLED=false`. Copy it
    into `.env`: `node-doctor --production` fails while it is unset or
    different.
  - With gossip on, the RPC refuses a transaction whose envelope is over
    262,144 bytes (`result: 400`, the reason in `extra.error`). Before, the
    node answered `published: true`, but peers never received it. One
    storage program create or whole-data write now carries at most about
    127 KiB of `json` data or about 95 KiB of `binary` data. Granular writes
    can still grow a program to 1 MiB.
  - Every loopback source address (all of `127.0.0.0/8` and `::1`) now skips
    the HTTP RPC's per-address limits, not only `127.0.0.1`. A reverse proxy
    or sidecar on the same host must be in `TRUSTED_PROXIES` and set
    `X-Forwarded-For` or `X-Real-IP`; one that sets neither makes every
    client it relays local. In strict mode a loopback value in a proxy
    header is skipped, and only the last 16 `X-Forwarded-For` entries are
    read.
  - When GitHub rejects the node's `GITHUB_TOKEN`, a GitHub link is refused
    with `this node's GitHub token was rejected by GitHub (expired or
    revoked); the node operator must renew GITHUB_TOKEN`, and
    `node-doctor --production` checks the token with one request to
    api.github.com. After renewing it, run `docker compose up -d node`:
    `docker compose restart` keeps the old value.
  - `demos_peerlist.json.example` now holds a placeholder that gives no
    peers. At bootstrap the node skips a peer-list entry with its own key,
    and its own URL when that URL names its RPC listener. A seed that
    answers as this node is refused, and the log names the entry to
    remove. The validator CLI reads `{ "url": ... }` entries and skips
    unusable ones. `show:pubkey` treats any whitespace as a word separator
    when it looks for the old hex format.
  - Test tooling: the quorum drills add 30-validator scenarios (shard size
    10) and a multi-host mode; 30 validators on one host need about 51 GB
    of memory. The backup and restore drill fails when node state is not
    writable by uid 1000 or when node X restarted.
  - New runbooks: [chain-halt-recovery.md](chain-halt-recovery.md),
    [genesis-key-custody.md](genesis-key-custody.md) and
    [exchange-integration.md](../mainnet/exchange-integration.md).
- From `v1.0.0-rc.14`:
  - `genesis-hash.ts` and `node-doctor --production` run the fork schedule
    check the node runs at boot (`genesisScheduleProblems`) and fail with
    the node's own reason, such as `the genesis does not declare
    l2psSettlement, tlsnVerified`. Run them before the node is stopped for
    an upgrade. `node-doctor` runs the check in the node image under
    compose (`docker compose run --rm --no-deps node bun
    scripts/genesis-schedule-check.ts`) and with Bun on a bare-metal host.
  - `launch-go-no-go` needs `--expected-notary-keys id:hex[,id:hex...]`
    (or `DEMOS_EXPECTED_NOTARY_KEYS`) on a mainnet chain id, for GO and for
    `--plan`, and is NO-GO when the genesis `tlsnVerified.notaryKeys` are
    not exactly those keys. Before, any well-formed key that was not one of
    this repository's test keys passed.
  - `launch-go-no-go` GO and `--plan` now require `--bots FILE` (`[]` for no bots).
  - `launch-height1-check` defaults to `--timeout 20000` and
    `--max-scan 1000` (were 5000 and 20), and stops reading blocks at the
    first one that carries a transaction. Run from outside the validators'
    network, the old defaults timed a probe out and reported INCONCLUSIVE
    once the head was past block 20.
  - A node with `TLSNOTARY_ENABLED=true` and no notary answering at
    `TLSNOTARY_HOST:TLSNOTARY_PORT` runs as a relay only: it logs a warning
    and keeps serving `requestTLSNproxy`, and `/health` no longer reports
    the `tlsnotary` subsystem as failed. With `TLSNOTARY_FATAL=true` it
    still exits.
  - Private L2PS transfers settle against a per-subnet L2PS nonce, kept on
    the account row (`gcr_main.l2psNonces`), and never against the L1
    nonce: an L1 transaction sent right after a private transfer no longer
    waits for its batch. Clients read the nonce with the nodeCall
    `getL2PSNonce { l2psUid, address }`; `@kynesyslabs/demosdk` 4.0.23,
    which this release pins, uses it by default, and an SDK without it signs
    private transfers with the L1 nonce, which the node now refuses once
    the two differ.
  - The settlement proof no longer binds balances (Interface v1.2): the
    circuit, the proving key and the verification key are new. The
    committed key's digest is
    `ac5dd4d2a719fd3d44f91e8940f4006bdee30e1e8a268ddbc36550bee23e581e`;
    rebuild the keys with `bun run setup --only zk --zk --zk-generate` (the
    setup refuses a build whose key differs from the committed one). Block
    apply checks in public that each account covers its net change.
  - New migrations `AddValidatorNftColumns1794182400000` (on `validators`)
    and `AddL2PSNonces1794355200000` (on `gcr_main`): run
    `bun run migration:run` before starting the node; it refuses to boot
    with a migration pending.
  - A chain on which private transfers have settled must not be upgraded in
    place: its accounts start with no L2PS nonce, so a transfer settled
    under the L1 nonce could settle again. Start it from a fresh genesis.
    The launch rehearsal restarts from a fresh genesis on this release;
    mainnet starts with it at block 0.
  - An award naming the `validatorRewards` bucket is credited to the
    account's `points.validatorPoints` (`total` and the dated `awards`) and
    is not added to `points.totalPoints` or its breakdown, so validator
    points and the other points can be converted at different rates. This
    is not fork-gated: every validator must run a release with it.
  - The `awardPoints` call now requires a `bucket` beside `message`, on
    every network: `"weeklyChallenge"` for the account's ordinary points, as
    before, or `"validatorRewards"`. A call that names none, or another, is
    refused with the two options in the error. Callers must add the field.
  - New fork `keylessWeb2Identity`, at height 0 in the mainnet set. Under
    it `web2_identity_assign` with context `github`, `discord` or `twitter`
    is refused at admission and at apply; those accounts link only through
    `tlsn_identity_assign`, whose endpoint table gains `twitter`
    (`GET https://api.x.com/2/users/me`, account from `data.username` and
    the decimal-string `data.id`). Telegram links, every identity remove and
    the links already stored are unchanged, and a TLSN Twitter link earns
    the Twitter points a web2 one does. Validators of such a network need no
    `GITHUB_TOKEN`, `DISCORD_BOT_TOKEN` or `RAPID_API_KEY`, and
    `node-doctor --production` reports them as not needed when the genesis
    it reads schedules the fork at 0. Clients need an SDK whose TLSN link
    accepts the `twitter` context, such as `@kynesyslabs/demosdk` 4.0.23. A
    network that does not schedule the fork keeps the previous behaviour.
  - New fork `nftValidatorGating`. The mainnet set schedules it and
    `tokenStaking` at height 0 (32 forks at 0); `atomicWork`,
    `networkGovernance`, `l2psGate` and `tlsnDisabled` stay `null`. Every
    seat is then backed by an allowlisted Solana Node NFT and bonds no DEM.
    Each genesis validator carries `nft_mint`, `nft_owner` and
    `nft_proof_tx` and a `staked_amount` of `"0"`
    ([genesis.md](../mainnet/genesis.md)). `launch-go-no-go` reads the
    proofs on Solana once, before the genesis is sealed; a node building
    block 0 checks the NFT fields offline (allowlisted mint, well-formed
    owner and proof, no mint backing two seats, no `nft_exempt` on a mainnet
    chain id) and never reads Solana, so block 0 builds with Solana down.
    `launch-go-no-go` is NO-GO when either fork is not at 0, when a block 0
    seat lacks a valid NFT field set or its proof does not check out, and
    when the build does not pin its allowlist digest.
  - Under `nftValidatorGating` a new seat needs an NFT proof: one Solana
    transaction signed by the wallet that holds the NFT, made on the node's
    `/staking` page or with `bun run validator:nft-proof`, then
    `bun run validator:stake --nft-proof <signature>`. Stake, unstake, exit
    and the new `validator:challenge`, which evicts a seat whose NFT left
    the recorded wallet, pay no gas. An NFT-backed seat leaves 20 blocks after
    its unstake (a DEM bond still waits 1000). The steps are in
    [validator-staking.md](validator-staking.md).
  - On a network that schedules `nftValidatorGating`, every validator reads
    Solana when it admits a stake or a challenge: `SOLANA_RPC`, Helius when
    `HELIUS_API_KEY` is set, and the new comma-separated
    `VALIDATOR_SOLANA_RPCS` (by default the free public mainnet endpoints).
    No key is required. The node refuses to boot on an NFT allowlist that
    does not match its pinned digest, and only warns when no endpoint
    answers; it then leaves seat transactions out of its blocks until one
    does. Configure two or more endpoints: a seat is refused for a missing
    NFT only when at least two endpoints answered and agree.
  - A restarted validator waits until the network clock passes its restart
    signing floor (at most 7 s) before it joins the network, so the first
    round it joins is one it signs.
  - `launch-go-no-go` checks validator concentration (rules 6 to 8 in
    [launch-validators.md](../mainnet/launch-validators.md)). On a mainnet
    chain id every entry of the operator table needs an `owner`, the
    beneficial owner, and no owner runs more than 3 launch validators (with
    10 or more) or more than a third of the first committee. No region hosts
    a third or more of the launch validators, and no owner, operator,
    provider or region holds a third or more of block 0's stake. `--plan`
    adds a `beneficial owner cap` line and the owner and region counts.
  - `genesis-seeds.ts` asks for each seat's `EXPOSED_URL` after the mints
    are picked and before any Solana proof is sent, and writes it as the
    seat's `connection_url`. Before, every seat had `connection_url: null`,
    and go/no-go and `launch-height1-check` failed on it. An empty,
    non-http(s), bad-port or repeated URL is refused.
  - A `tlsnVerified.notaryKeys` entry may carry `validFrom` and
    `validUntil` (block heights, `validUntil` exclusive); the key is then
    trusted only for presentations in blocks in that range. A compromised
    key is closed with `validUntil` and stays listed, so applied blocks
    verify the same on resync. `tlsnDisabled` may carry `reenableAt` (at
    least its `activationHeight` + 2), the first block that accepts
    TLSNotary again. Files without these fields load as before, with the
    same fork schedule digest. A release that sets them is a schedule
    change that every validator must run before the heights it names, and
    no such height may move across a height the chain has passed. The steps
    are in [tlsn-notary.md](tlsn-notary.md), sections 6 and 7.
  - `launch-go-no-go` is NO-GO on any chain id when a genesis notary key
    carries a range. A presentation signed by a key that is not valid at
    the block's height is refused with `presentation is not signed by a
    notary key the chain trusts at this height` (was `... the chain
    lists`). `getNetworkInfo` still reports `tlsnDisabled` as activated
    after its `reenableAt`.
  - The notary healthcheck in `tlsnotary/docker-compose.yml` no longer
    calls `curl`, which the stock notary image does not ship, so the notary
    container now reports `healthy`.
  - With `PROD=true` the node refuses to start while
    `DEBUG_ASSERTIONS_ENABLED=true`, and the error names the variable. Set
    it to `false` or leave it unset. `node-doctor --production` fails on it
    too.
  - `validator:stake`, `validator:unstake` and `validator:exit` read
    `IDENTITY_FILE`. Without `--identity`, a `.env` that sets it to a file
    other than `.demos_identity`, or a `.env` the user cannot read, stops
    the command before it connects or signs; before, it used
    `.demos_identity`. Pass `--identity <file>` with the file the node runs
    as: bare-metal `./run` without `-i` runs as `.demos_identity`, while
    `./run --docker` and docker compose use the value in `.env`.
  - The confirmation of a native send returns the fee it charges in
    `attrs.total_fee` (ledger units) and the tip it read in
    `attrs.reference_block`. A send whose amount and fee exceed the balance
    is refused at confirmation with this quote and costs nothing; before,
    it could be confirmed, fail in a block and pay its fee. The ingress
    balance check compares the fee in OS units once `osDenomination` is
    active. Clients read `attrs.total_fee`, not `transaction_fee`, for
    display, send max and fee limits
    ([native-send-fee-quote.md](../native-send-fee-quote.md)).
  - When a block has committed but its follow-up fails, or its commit
    cannot be confirmed, the node stops signing (`[SIGNING] stopped until
    this process exits:`, marker 0), shuts down and exits with code 1, and
    resyncs from disk when started again; signing resumes then. Before, it
    exited at once. The node service in `docker-compose.yml` does not
    restart on its own, so start it again. A shutdown that hangs is forced
    after 3 s (was 10 s).
  - When the database fails during the check for GCR state above the chain
    tip, the node logs `could not check for orphaned GCR state; not
    applying until it can` and neither applies a synced block nor starts a
    round until the check runs. Before, it read the failure as no drift and
    applied on top. Sync resumes on its own once the database answers.
  - Monitoring: the Network & Peers dashboard uid is now
    `demos-network-peers`; the old one was also the folder uid, and Grafana
    loaded only four of the five dashboards. 17 panel queries in two
    dashboards now use the node's `demos_` metric names; they showed No data
    before. `prometheus.yml` and `alertmanager.yml` gain commented examples
    of an off-host scrape through a TLS reverse proxy and of a Telegram
    receiver ([mainnet-monitoring.md](mainnet-monitoring.md)).
  - A validator whose identity file holds the recovery phrase in a
    non-canonical form (full-width letters, the ideographic space U+3000 or a
    no-break space U+00A0) no longer boots. Its key was derived from those
    exact bytes, so it differed from the key a wallet derives from the same
    words. Retyping the phrase in plain lowercase ASCII gives a different
    node key: a validator staked under the old key unstakes and exits with
    the old file first (`validator.ts unstake` and `exit` still accept it;
    `stake` and `nft-proof` refuse it), then stakes again under the retyped
    phrase.
  - The RPC methods `login_request` and `login_response` and their
    OmniProtocol opcodes `0x50` and `0x51` are no longer served; an RPC call
    to either gets the unknown-method answer (501). The SDK does not call
    them. The OmniProtocol framer waits for the rest of a partial auth block
    instead of refusing the frame, and the secretary ignores a validator
    phase it does not know.
- From `v1.0.0-rc.15`:
  - The `peerlist` RPC call is served to validators (senders the mempool
    merge accepts). Any other caller gets HTTP 200 with `response: false`
    and `extra.peerlistState: "rejected"`. A hello reply contributes at
    most 32 well-formed peer-list entries, the number a node sends, each a
    `url` and a `publicKey`. For each key a hello reply or a `peerlist`
    call names that is not online, the node says one hello: at the listed
    address for a key it does not know, at its stored address for a peer in
    its offline list, and at the `connection_url` committed with its stake
    for a staked validator. A key the node does not know is left out when
    its listed address is not a node URL (`http(s)://host[:port]`) or
    points at the node itself, which on a node with `PROD=true` includes
    every loopback address. A peer in the offline list or a staked
    validator is left out the same way when its stored or committed address
    points at the node itself. A key the node does not know is also left
    out when its listed address is the address (the same scheme, host and
    port) of a peer the node lists online. A node that changed its key is
    reached at its old address through a list once the old key is in the
    offline list, where the node moves it when its hello or its liveness
    check to the old key is not answered. One list reaches at most 2 keys
    the node does not know at one address (the same scheme, host and
    port); stored and committed addresses do not count towards the 2. A
    staked validator whose row in the validator table has no
    `connection_url` (a genesis entry may leave it `null`) is not reached
    through a list: the node logs its key in a `[PEERMANAGER]` warning, and
    reaches it through the peer list file, gossip or that validator's own
    hello. A validator that runs with `GOSSIP_ENABLED=false` therefore
    needs a peer list file entry for every validator the genesis lists
    without a `connection_url`. The node does not follow the list in the
    reply of a peer it reached through a list (a hello reply's, a
    `peerlist` call's, or one it merged from its peers' lists), so one
    hello starts at most 32 more, and a peer list starts one hello for
    each key it names.
  - The bare-metal launcher (`./run` without `--docker`) exits with the
    node's status, after its usual clean-up. Before, it exited 0 whatever
    the node did. A crash, or one of the node's deliberate refusals to boot
    (exit 1), now ends `./run` non-zero, so a supervisor that restarts or
    alerts on a non-zero exit (systemd `Restart=on-failure`, a shell loop, a
    health check) acts on it; a refusal repeats on each restart until its
    cause is fixed. Ctrl-C still exits 0. `./run --docker` is unchanged.
    The block watchdog's exit code 42 now reaches the supervisor too; exempt
    it (systemd `RestartPreventExitStatus=42`), as `.env.example` says.
  - The web2 (DAHR) proxy caps its sessions. A `web2ProxyRequest` create
    keeps only the request's action, method and URL (when short), and the
    create reply echoes only those. Of a start a session keeps only the
    URL, once the start is admitted; a start whose URL is longer than 4096
    characters once normalized (percent-encoded) gets result `400`. One
    caller holds at most 16 sessions: its next create closes its least
    recently used one. The node holds at most 1024: over it a create gets
    result `429` `WEB2_FETCH_LIMITED` with reason `node-sessions` and
    `retryAfterSeconds`. Set with `WEB2_MAX_SESSIONS_PER_CALLER` and
    `WEB2_MAX_SESSIONS_TOTAL` (positive integers, or the node does not
    start); local to the node, no effect on blocks or state. For an RPC
    client the per-caller cap is counted per source address as the node
    sees it: behind a reverse proxy that is not listed in
    `TRUSTED_PROXIES` every client shares one cap (a proxy on the same
    host is loopback and skips it).
  - HTTP peer requests also sign the node they are sent to, as Omni
    requests do: that node's public key is part of the signed message and
    is sent in an `audience` header. `hello_peer`, `mempool` and
    `consensus_routine` are refused without it (HTTP 401), and a node
    refuses a request that names another node (`Invalid signature: Request
    is for another node`). When that is all that is wrong with a request
    (its signature verifies and its timestamp is in the accepted window),
    the refusal does not count towards the limit on failed signature
    checks, for its signer or for the address it came from; it counts as
    one request from that address. A validator's request over
    `RPC_MAX_BODY_BYTES` is taken, up to `RPC_PEER_MAX_BODY_BYTES`, only
    when it names this node. Every node of a network must be upgraded
    together: a node on this release refuses those three methods from an
    older node, and an older node accepts this release's requests only
    while they are dated no more than 5 s ahead of its clock. A peer-list
    entry whose public key is not the key of the node at its URL no longer
    connects; correct the key.
  - A call that names this node and is signed by another key than the sudo
    key may be dated up to 5 minutes ahead of this node's clock, like any
    other signed call (was 5 s). Sudo calls keep the 5 s limit.
  - A block that arrives over gossip and is already stored, or was applied
    from gossip, is not verified again: the node remembers the last 2048
    such hashes, and copies of one block that are already being checked
    or applied are skipped. On a stored copy the node still checks only
    its own key's signature against its signing record. The gossip sidecar
    is told each such hash and drops later copies of it before relaying
    them, so a node relays a block it holds once, not once per signature
    set. The sidecar's IPC protocol is now version 2; a sidecar bundle
    from an earlier release exits at startup with `protocol version
    mismatch` and the node keeps restarting it. `./run` rebuilds the
    bundle when any file in `sidecar/src` is newer than it (before, only
    `index.js` was compared), and the Docker image always builds it.
  - The `TRUSTED_PROXIES` default in `docker-compose.yml` is empty, so a
    Compose node reads the client address from the socket only and honours
    no forwarding header. `docker-compose.proxy.yml` sets it to the docker
    bridge range (`172.16.0.0/12`) when `.env` leaves it unset. Operators who
    run Caddy from the `proxy` profile set
    `COMPOSE_FILE=docker-compose.yml:docker-compose.proxy.yml` in `.env` next
    to the profile (or start with `./run --docker --proxy`); with the profile
    alone every client behind Caddy shares one rate-limit counter. Operators
    with their own proxy in front of a Compose node's published RPC port
    follow `docs/runbooks/proxy-setup.md`, Prerequisites item 4, and set
    `TRUSTED_PROXIES` to that proxy's address. A `TRUSTED_PROXIES` value in
    `.env` is still used as before; on a Compose node without
    `docker-compose.proxy.yml`, remove the docker bridge range from it.
    Before upgrading a Caddy-fronted node (the rehearsal validators, the
    public RPC and relay node), check that it starts with
    `./run --docker --proxy` or has that `COMPOSE_FILE` line; a node that
    gets `X-Forwarded-For` from a private address with an empty list logs
    `X-Forwarded-For from <address> ignored: TRUSTED_PROXIES is empty`.
  - A `TRUSTED_PROXIES` entry with prefix length 0 (`0.0.0.0/0`, `::/0`)
    stops the node at startup with an error naming the entry.
  - The bundled Caddyfiles drop a client-sent `CF-Connecting-IP` header, as
    they already did `X-Forwarded-For` and `X-Real-IP`.
  - Docker Compose publishes the signaling port (`RPC_SIGNALING_PORT`,
    3005) on `127.0.0.1` only (`RPC_SIGNALING_BIND`). Messaging clients
    reach it through Caddy's `/signaling/`. A node whose clients dial
    `ws://<host>:3005` directly sets `RPC_SIGNALING_BIND=0.0.0.0` and
    recreates the node container; a restart keeps the old publication.
    Bare metal still listens on every interface. A signaling frame over
    1 MiB closes the connection (code 1009).
  - Signaling registration takes `SIGNALING_REGISTER_MODE`: `transitional`
    (default) or `strict`; any other value stops the node. A connection
    registers one client ID. A proof without a challenge must sign exactly
    the advertised key, a client ID longer than 256 characters must be the
    hex of the signing key, and a `0x` hex ID of the signing key's length
    must be that key. In `transitional` a message to an offline recipient
    gets `PEER_NOT_FOUND` and nothing is stored or written to the chain.
    `strict` requires a `register_challenge` and an ed25519 proof for the
    client ID equal to that key; SDK 4.0.24 signs with ML-DSA and requests
    no challenge, so keep `transitional` until an SDK release supports it.
    Mainnet validators run with `SIGNALING_ENABLED=false`.
  - `./run --docker` (`scripts/docker-run`) copies `.demos_identity` into
    the state volume only when the volume has none. When the volume holds a
    different identity, `up` stops before anything starts, `--clean` and
    `--rebuild` included, and prints how to keep the volume's identity or
    move it aside with its signing-state files. Before, the checkout's file
    overwrote the volume copy on every `up`. Raw `docker compose` starts do
    not run this check.
  - The signing record (`<identity file>.signed.json`) stores the public key
    it belongs to; a record without one is bound to the running key at the
    first boot (older versions ignore the field). A record of another key
    stops signing in that process (`SigningHalted`, marker 0) with
    `[SIGNING] signing record ... belongs to key ...`; see
    `docs/runbooks/validator-key.md`. Rerun the reset-node and
    wipe-and-reboot drills on this release.
  - `launch-go-no-go` no longer limits beneficial owners or operators.
    Anyone may run as many validators as they hold seat NFTs for, so an
    owner or operator above `min(launch, shardSize) - quorum` validators, a
    third of the first committee's votes or a third of block 0's stake is a
    warning at T-0 and the advisory `--plan` line "owner and operator
    concentration" (`NOTE`, never `FAIL`). A mainnet entry without an
    `owner` is a warning too. Providers and regions keep their NO-GO
    limits. See `docs/mainnet/validator-concentration.md`.
  - New fork `peerlistFloor`, at height 0 in the mainnet set. Under it an
    identity enters a block's merged peerlist when `n - q + 1` voters
    observed it at the parent (4 of 10; `m - q + 1` for a committee of `m`
    short of 10) instead of `q` (7), and a member
    refuses a dictated list that differs from that rule in its view. The
    committee of every block at a multiple of 720 is drawn from the parent's
    peerlist united with those of the 3 previous such blocks (the genesis
    validator set while that window reaches back past block 1), so a
    committee of colluders that committed coalition-only lists keeps the
    chain for at most 720 blocks. It changes which committee signs a
    block, so a running chain takes it only at a coordinated height; the
    rehearsal restarts from a fresh genesis. A node that lacks one of the
    sampled blocks refuses to draw that committee instead of guessing.
    Design and numbers: `docs/design/peerlist-floor.md`.
  - A new gauge, `demos_committee_member_offline{identity}`, names each
    bound committee member a validator cannot reach while too few are live
    to forge the next block (value: that height), and the critical alert
    `CommitteeMembersOffline` fires on it after 1 min. It clears once
    enough members are live or the height commits. Operators restart the
    named validators without waiting for `HeightStalled`
    (`docs/runbooks/chain-halt-recovery.md`).
  - A snapshot restore on a fresh database restores only from the
    `manifest.json` bytes whose sha256 the genesis declares
    (`snapshot.manifestSha256`). The restore hashes the manifest it parses
    and, when that differs from the declared value or no manifest is found,
    refuses to boot before writing anything (`[GENESIS] Refusing to boot:
    snapshot manifest hashes to ..., genesis declares ...`). An unchanged
    snapshot restores as before, and a genesis that declares no manifest is
    not affected. Nothing to do on upgrade.
  - XM, web2 (DAHR) and DemosWork transactions are checked before the
    entry node makes any outbound call, and admitted only when every call
    explicitly succeeded. An XM script is refused at confirm when it is not
    a plain object, is empty, carries more than 32 operations, uses an
    operation name over 128 characters, names an unknown chain or task
    type, or has params or a payload of the wrong shape. A tx whose nonce
    the mempool insert would refuse (another pending tx of the sender
    holds it, it is past the window, or at or below the confirmed nonce)
    is refused before any outbound call. Switched-off XM, DemosWork and
    web2 txs are refused at confirm.
  - `contract_read` uses the configured EVM RPC on a connection of its own
    and accepts only `view` and `pure` ABI methods. An allow-listed XM RPC
    URL is used only when its host is public; a client that sends its own
    non-public RPC URL is refused.
  - An XRPL submit with no validated result within 30 s, and an Aptos
    submit answered with an HTTP 5xx or not answered within 10 s, report
    `unknown` with the transaction hash instead of `error`: the chain may
    have taken it. A 4xx, or 507 `mempool_is_full`, from Aptos stays an
    `error`. Clients treat `unknown` as "check the hash on that chain".
  - Web2 sessions: at most 16 open per caller and 1,024 per node. A caller
    over 16 loses its least recently used session instead of getting an
    error. Session creation does not spend the fetch budget. The evidence
    of each attested response (status and hashes) is kept for the
    session's life, up to 8 per session, so the broadcast is answered from
    it without a second fetch from the origin; the body is kept at most
    120 s within a 256 MiB node-wide budget. Nothing to do on upgrade.
- From `v1.0.0-rc.16`:
  - L2PS inner transactions are opened with the genesis chain id
    (`properties.id`) and judged by the signature rule L1 applies to the
    next block. Once `signatureDomain` is active (mainnet: block 0) an
    inner transaction signed over `demos-tx:v1:<chainId>:<hash>`, as SDK
    4.0.24 signs it, is admitted at confirm, by the L2PS submit handler and
    when the settlement aggregator opens a queued row. Before this release
    every such transfer was refused with `Decrypted transaction signature
    does not verify`. At those points an inner transaction signed over the
    legacy bare hash is refused after activation, and one signed for
    another chain id is always refused. Rows the node already took (the
    sender's queued transfers it counts against the balance, and account
    history) open with either form, so a row admitted before activation
    still shows and still counts. Before activation nothing changes. A
    legacy-signed row still queued when the fork activates (testnets only;
    mainnet activates at block 0) is not settled; its sender signs it
    again. Validators never decrypt inner transactions when they check a
    block, so nodes on mixed versions agree on blocks, but a subnet member
    still on rc.15 refuses every transfer: upgrade every member of a
    subnet. Nothing else to do on upgrade.
  - An L2PS message's inner transaction is signed by the node over the
    same preimage (`demos-tx:v1:<chainId>:<hash>` once `signatureDomain`
    is active, the bare hash before), with the node as `content.from` and
    the message sender in `data[1].senderId`. Before this release it was
    signed over the serialized content and named the message sender as
    `from`, so neither the node nor the SDK (`L2PS.decryptTx`) could open
    it. L2PS transaction history now lists such a message under the node's
    address and the recipient, not the sender. Nothing to do on upgrade.
  - Under `l2psSettlement` the settlement loop no longer fails L2PS
    messages (`instantMessaging`, no amount, no edits). A message rides in
    a free row slot of a transfer batch and is confirmed with it; one that
    no batch of the cycle carries is closed as confirmed with no L1 batch.
    The settlement record and proof cover transfers only. An L2PS message
    row signed by an older node still fails, since it cannot be opened.
- From `v1.0.0-rc.17`:
  - Four new forks, all at height 0 in the mainnet set (37 forks at 0):
    `genesisTxBinding`, `zkProofBudget`, `executedTxsOnly` and
    `zkEnrollmentBinding`. A network that schedules none of them applies
    blocks as before. A genesis for a mainnet chain id drafted before this
    release needs the four entries (the node refuses one that leaves a fork
    it knows undeclared), and its hashes and fork schedule digest change
    with them.
  - `genesisTxBinding`: a transaction of type `genesis` belongs to block 0:
    it is refused at admission and at apply in any later block, and a pool
    drops such rows before a round. Rows merged from peers are queued for
    the local round, not for the block number the sending node gave them.
  - `zkProofBudget`: a block checks at most 8 ZK attestation proofs; an
    attestation past the limit fails without a proof check, spends its nonce
    and can be sent again with a new nonce while its Merkle root is current.
  - `executedTxsOnly`: a pooled transaction whose reference block has left
    the window, or whose nonce another transaction used first, is no longer
    written into a block as failed
    (`TX_EXPIRED_REFERENCE_BLOCK_OUT_OF_RANGE`, `TX_NONCE_INVALID_LOW`):
    nodes drop it from their pools and `getTransactionStatus` goes from
    `pending` to `dropped` or `unknown`, never `failed`. Sync refuses a
    block at or above the fork height that lists one. An L2PS settlement
    batch that waits past its window is dropped the same way, and the
    aggregator plans its transfers again more than 51 blocks after it sent
    the batch (five times the 10-block window, plus one), where before it
    did so once a block listed the batch as failed.
  - `zkEnrollmentBinding`: a `zk_commitmentadd` enrols an identity
    commitment only from an account that holds a linked web2 identity for
    the commitment's provider, one commitment per account and provider and
    one per linked identity. A link that only came over in the genesis
    snapshot does not count (`docs/mainnet/genesis-import.md`).
  - New migration `BindIdentityCommitmentsToAccount1794441600000` on
    `identity_commitments` (two columns, two unique indexes). Run `bun run
    migration:run` before starting the node; it refuses to boot with a
    migration pending.
- From the release that adds the fork `releasedTxSet` (at height 0 in the
  mainnet set):
  - A genesis on a mainnet chain id must declare it, like every fork the
    build knows: add `"releasedTxSet": { "activationHeight": 0 }` for a
    chain that starts on this release, or `null` to keep the earlier
    behaviour. It applies only where `blockCaps` and `nonceIntegrity` are
    active.
  - Under the fork a round has one more step. After the mempool merge each
    committee member judges its pool as before and reports phase 4; the
    secretary answers with the ordered transaction hashes of the block it
    judged, and every member forges that list. A member that lacks a listed
    transaction asks the committee for it (`getTxsByHashes`) and admits it
    through its own checks. The transactions of a round's lists stay pooled
    and are served from memory until the round ends, whatever a merge
    brings for their senders meanwhile.
  - A member that cannot forge the list prevotes only a block its commit
    lock binds. With no such block it signs nothing in that attempt: its
    log says `Cannot forge the transaction list released for block N`, and
    the line before names the reason. It still reports its last phase, so
    the round ends without the secretary's 30 s wait, and the report names
    the listed transactions it could not forge.
  - The secretary's log then says `<member> could not forge K tx(s) of the
    list for block N`, and its next list at that height leaves those
    transactions out (`our list leaves out K pooled tx(s)`). They stay
    pooled for later blocks. Seen for the same transactions on several
    validators, compare their admission of that transaction type (for an
    identity transaction, whether each validator can fetch its proof).
    A transaction that only some validators accept can cost one extra
    attempt at a height where the validator that accepted it is the
    secretary and so chooses the list. The identity admission change,
    merged separately, removes the usual source of such transactions.
  - The log line `Block N: forging the M released txs; our own pool gave K`
    means this validator's pool differed from the secretary's when the
    round forged. Now and then is normal (a transaction that arrived during
    the round). On every round, check this validator's connections to the
    rest of the committee: its pool keeps differing from the secretary's.
  - A transaction that reaches the secretary only after it judged its pool
    waits for the next block. No change for clients: no transaction format,
    RPC method or block field changes.
  - A height is tried again only when an attempt ended without a block.
    The secretary's second list at a height already leaves out what a
    member reported it could not forge of the first. After two attempts
    with the list of its own pool, the secretary releases the empty list
    for that height (`releasing the empty list` in its log): the block
    then holds no transaction, and the pooled ones wait for the next
    height. The count is kept by the node that releases, in memory.
  - A node without the fork and a node with it do not form a block
    together from the activation height, so every validator must run this
    release before that height (mainnet: before block 0).
  - New fork `identityQuorum`, at height 0 in the mainnet set. A block
    takes an identity transaction whose proof is checked only at admission
    (a cross-chain signature, a web2 post, a provider score) only when a
    quorum of the committee holds it; with fewer it waits in the pool, is
    offered again every round, and is left out of the block. A member whose
    own check refuses such a transaction keeps the copy a validator's merge
    request brings. One that has reached only its entry validator when a
    round starts is left out of that block; the other members receive it in
    that round's merge. The network takes a bounded amount of these
    transactions per block, as a rule the ones that have waited longest
    first, so one may wait several blocks. Under the fork no node admits one
    that is larger than 128 KiB as it arrives or as its stored row, which
    later merge requests carry (the largest the SDK builds is about 24 kB).
    A mainnet genesis must declare the fork, and the fork-schedule digest
    changes with it.
- From the release that adds the fork `l2psSettlementBinding` (at height 0
  in the mainnet set):
  - A genesis on a mainnet chain id must declare it, like every fork the
    build knows: add `"l2psSettlementBinding": { "activationHeight": 0 }`
    for a chain that starts on this release, or `null` to keep the earlier
    behaviour.
  - A native transaction whose payload carries `l2ps_uid` or `settlement`
    (the inner transaction of an L2PS transfer) is accepted only through
    settlement. From this release, RPC confirm and broadcast and gossip
    intake refuse it whatever the schedule says (`[TYPE ERROR] a native
    transaction carrying L2PS settlement fields is accepted only through
    settlement`). Under the fork, pool admission and the consensus merge
    refuse it too, and a block that carries one fails it with no edits.
    `l2psBatch` settlement and the `l2psEncryptedTx` envelope are not
    affected.
  - Once signatureDomain is active, a member also accepts an inner L2PS
    transaction signed over `demos-l2ps:v1:<chainId>:<l2ps_uid>:<hash>`,
    next to the `demos-tx:v1:` form it accepted before.
  - As for every fork, activation at H binds from the block applied on tip
    H, which is block H + 1: pool admission and the consensus merge judge
    it on the live tip, and block apply and sync on the tip the block is
    applied on (its height minus one). A node without the fork and a node
    with it apply such a transaction differently from block H + 1, so every
    validator must run this release before height H (mainnet: before
    block 0).
- From the release that adds the fork `secretaryPassOver` (at height 0 in
  the mainnet set):
  - A genesis on a mainnet chain id must declare it, like every fork the
    build knows: add `"secretaryPassOver": { "activationHeight": 0 }` for a
    chain that starts on this release, or `null` to keep the earlier
    behaviour. Its hashes and fork schedule digest change with the entry.
  - Under the fork each attempt at a height has a target: the first member
    of the bound committee, in the committee's order, that a quorum has not
    passed over at that height in the current lap. The bound committee is
    the parent block's committee, the same list on every node, so the
    target depends only on that list and the statements the node holds,
    not on which members the node sees online or on its tip.
  - A node whose attempt at a height ends without the block signs that the
    attempt's target is passed over at that height, whatever the node
    itself received and whichever member it followed, and sends the
    statements it holds in its draw lap and the lap before it to the other
    members it drew (consensus method
    `passOver`); each answers with the statements it holds in the sender's
    draw lap and the next lap. The draw lap is the first lap in which the
    statements the sender sent do not pass over every member; the answering
    node counts their signers there and does not verify them. The log says
    `The attempt at block N with target <key> ended without the block:
    signing its pass-over`. A statement signs
    `demos-passover:<height>:<parent seed>:<lap>:<secretary>` and counts
    only from a member of the bound committee of that height.
  - A target is passed over once a quorum of the bound committee has
    signed for it: the quorum a block needs, 2/3 + 1 of a full committee.
    The next attempt at that height then has the next member of the bound
    committee as its target. Without that quorum the target stays, and the
    next attempt draws as before, so one node's view, or a minority's, does
    not move the secretary.
  - The secretary of an attempt is the target when the node sees it
    reachable and on its tip. Otherwise it is chosen as before the fork,
    from the members of the node's draw not passed over: the first that is
    the node itself or a reachable member on its tip, else the first of
    them. If every member of the node's draw is passed over in the lap,
    the attempt has no live secretary and only passes the target over;
    the lap then moves on. Such an attempt ends before any phase, takes no
    member's greenlight, and logs `No live member left to lead block
    <height>` instead of a `SECRETARY:` line. The `SECRETARY:` line names
    the secretary; the pass-over statement is always for the target.
  - So each attempt at a height that ends without the block passes over
    the committee's next member in order once a quorum signs, and a member
    leads the attempts in which it is the first live member not yet passed
    over (by the rule above). A member is passed over at the end of the
    attempt in which it is the target, after the members ahead of it in
    committee order: with k of them offline or behind the members' tip, a
    member whose attempts end without the block leads up to k + 1 of the
    attempts it is drawn to lead and a quorum signs as ended at that
    height, the last as the target, before it is passed over; a member
    replaced inside an attempt is replaced as before the fork, as below.
  - The next attempt at a height after one that ended without the block
    waits before it draws: until that attempt's exchange has finished and
    a quorum has signed for its target, or for 3.5 s
    (`PASS_OVER_WAIT_MS`: the exchange's first call, which times out after
    3 s, and the 500 ms pause before its retry), whichever comes first.
    Statements that come in meanwhile count. A member that does not answer
    delays the draw by 3.5 s at most, and after that the draw is as above;
    a member that answers only on the retry is counted at the following
    draw. So the next attempt can start up to 3.5 s later than before.
    There is no wait once the chain holds the height, or without the fork.
  - Of each exchange, request or answer, a node reads only the keys a node
    writes, `<lap>:<member>`, for each member of the bound committee and
    each lap up to its first open lap and the next one, lowest laps first,
    and leaves the rest to its following exchanges: a node behind reaches
    the higher laps over several exchanges. Other keys are not read. The node asks for each answer over HTTP and reads at
    most two laps of statements, one per member in each, at 256 bytes per
    key or signature; a larger answer fails the exchange with that member,
    like an answer that does not come. A request is held to the RPC body
    limits (`RPC_MAX_BODY_BYTES`, `RPC_PEER_MAX_BODY_BYTES`). A request
    carries the sender's two open laps only: its statements in the lap it
    draws in and in the lap before. Its size depends on the committee
    size, not on the laps held at the height: with a committee of 10, two
    laps of about 21 KB each at any lap (an estimate from the encoding),
    far below those limits. A member counts the sender's draw lap from
    the lowest lap of the request, up to its own open lap, and answers
    that lap and the next.
  - A secretary replaced inside an attempt is replaced as before the fork,
    by the next member of the attempt that holds the node's tip, whatever
    statements the node holds; the next attempt at the height still draws
    past the members passed over. Once every member of the bound committee
    has been passed over at a height, the next attempt's target is again
    the first member of the committee, in a new lap whose statements are
    signed apart. The exchange does not mark a member offline when its
    answer times out. Statements are per height and in memory: a restarted node
    starts with none, draws as before, and takes in the members'
    statements, lowest laps first and up to the bound above each time,
    from the exchanges members send it (each member sends one to every
    member it drew when its attempt ends without the block) and from the
    answers to its own. Each answer carries at most two laps, one statement
    per member in each, which is within what the node reads at any lap, so
    a restarted node catches up over successive exchanges, two laps per
    answer, until it has the same target as the members.
  - The fork applies where `committeeBinding` does: without a bound
    committee there are no statements and the draw is unchanged.
  - The committee and its votes do not change: a member passed over as
    secretary keeps its seat and its vote.
  - With `releasedTxSet`, a member reports the listed transactions it
    could not use to the secretary of that attempt, and only that node's
    next list at the height leaves them out; the empty-list release after
    two lists of its own pool is counted on that node too. Once a quorum
    has passed over the secretary of an attempt at a height (after an
    attempt in which it is the target), the next attempt can be led by
    another member, so a report sent to that secretary takes effect only
    when the draw comes back to it.
  - A node without the fork and a node with it can follow different
    secretaries at a height once a quorum has passed a target over there,
    so every validator must run this release before the activation
    height (mainnet: before block 0). Activation at H binds from the block
    made on tip H, which is block H + 1, as for the forks that gate on the
    tip; at 0 that is block 1, the first block after genesis.
- From the release that adds the fork `ed25519SmallOrderRefusal` (at height
  0 in the mainnet set):
  - A genesis on a mainnet chain id must declare it, like every fork the
    build knows: add `"ed25519SmallOrderRefusal": { "activationHeight": 0 }`
    for a chain that starts on this release, or `null` to keep the earlier
    rule for blocks.
  - On every height, with or without the fork, the node refuses an ed25519
    public key of small order, and a signature whose S is zero or not below
    the group order L, at transaction admission, mempool merge and gossip,
    RPC and peer header auth, the `auth` RPC, sessions, L2PS handlers and
    Omni auth. Such a transaction is refused with "Transaction signature
    verification failed" (or "Ed25519 signature verification failed" for a
    PQC transaction's ed25519 key); such a header with "Invalid signature".
    No key a wallet or node generates is of small order.
  - Settlement transfer signatures and Work authorizations are judged by
    the same key and S rules: on every height at admission (a member's
    settlement transfer, a settlement batch at the producer's insert and the
    mempool merge, a Work transaction at RPC), with the messages an invalid
    signature already gets there ("settlement signature does not verify for
    the sender", "transfer N signature does not verify for ...", "invalid
    operation authorization signature").
  - Under the fork the same refusal judges the transactions of a block
    (block checks, sync, a rebuilt block), and at apply a block's settlement
    batches and Work transactions: such a batch or Work fails as one with a
    bad signature does, and the block stands. Before it, a block is judged
    as before.
  - A node without the fork and a node with it disagree on a block that
    carries such a transaction from the activation height, so every
    validator must run this release before that height (mainnet: before
    block 0). On a running chain, schedule the height at least the deep
    reference-block window after the last validator upgraded, so that no
    transaction an earlier build admitted is still pooled when it applies.
- From the release that adds the fork `tlsnProofBudget` (at height 0 in the
  mainnet set):
  - A genesis on a mainnet chain id must declare it, like every fork the
    build knows: add `"tlsnProofBudget": { "activationHeight": 0 }` for a
    chain that starts on this release, or `null` to leave it unscheduled.
    Its hashes and fork schedule digest change with it.
  - Under the fork a block checks at most 8 TLSNotary presentations
    (`TLSN_PRESENTATION_CHECKS_PER_BLOCK`), its `tlsn_store` and
    `tlsn_identity_assign` transactions together. The checks go to the
    block's senders in turns, one transaction per turn, in an order drawn
    per block from its height; a transaction gets all the checks its store
    and links can use or none. A transaction granted none fails without a
    check, with `this block grants this transaction no TLSNotary
    presentation check (a block runs at most 8); send the transaction
    again`: a store is refused with no edits, a link fails like any failed
    transaction. Sign and send it again while its `tlsn_request` is
    unexpired and its attestation fresh.
  - Every validator applies the same limit, so every validator must run
    this release before the activation height (mainnet: before block 0).
- From the release whose gossip sidecar speaks IPC protocol version 3:
  - A message the sidecar receives on `demos/blocks/1`, `demos/heights/1`
    or `demos/txs/1` is held for the node's verdict and is forwarded to its
    mesh when the node accepts it. At most 64 blocks, 128 transactions or
    256 heights records are held per topic, and at most one eighth of that
    (8 blocks, 16 transactions or 32 heights records) per propagation
    source. The verdict timeout is 3 s. Messages the node has not judged
    are not forwarded. The node still receives every message that passes
    the sidecar's early checks (size bound, block object shape, known
    block), so what it applies does not change.
  - The sidecar rejects a message over its topic's size bound, and its
    sender loses gossipsub score. The node's checks answer `reject`, in the
    order they run:
    - a block: a payload that is not JSON or not of block shape; after the
      height-window, known-block and in-progress checks, a hash that is not
      the hash of its content. A block `verifyBlock` refuses, its signer
      quorum included, is answered `ignore`: which signers count depends on
      this node's own pool or committee;
    - a heights record: a payload that is not JSON or not of record shape;
      after the staked-set and sequence checks, a signature that is not
      hex, has the wrong length for the signing algorithm or verifies
      false;
    - a transaction: a payload that is not JSON or not of envelope shape;
      then a key or signature on another signing algorithm; after the
      staked-set and rate checks, a signature that is not hex, has the
      wrong length for its algorithm or verifies false.

    The sidecar reports the node's answer on each message it holds for a
    verdict, and the sender of a message the node rejects loses gossipsub
    score. A message the node answers `ignore` is not forwarded either.
  - Gossipsub scores peers by the messages rejected (the node's or the
    size bound's) and by its own protocol penalty. Each message the node
    answers `reject`, or the size bound refuses, adds 1 to the sender's
    count on that topic, the count decays by 0.997 a second, and that part
    of the score is minus the sum of the squared counts. One such message
    takes the sender out of this node's meshes until the count decays
    (about 13 minutes). The protocol penalty keeps gossipsub's default: a
    GRAFT during backoff or an IWANT promise not kept adds 1 to a count
    that decays by 0.2 a second, at -10 times its square.
    Below -10 the node exchanges no gossip with the peer, below -50 it
    publishes nothing to it, and below -80 it drops everything the peer
    sends (9 messages the node rejects on one topic in a short time, or 20
    it rejects within a minute, on one topic or several).
  - The node and its sidecar speak IPC protocol version 3. A sidecar
    bundle on an earlier protocol version exits at startup with
    `protocol version mismatch`; the node keeps relaunching it with a
    growing delay and runs without gossip (HTTP fallback) until the bundle
    is rebuilt. `./run` rebuilds it when a file in `sidecar/src` is newer
    than it, and the Docker image always builds it; for a node started
    with `npm start` or `bun run start:*`, run `npm run sidecar:build`
    after the upgrade. Block validity does not change.
  - Every validator must run this release. Until every validator runs it,
    an upgraded node scores down an older peer that relays a message the
    upgraded node rejects, so upgrade all validators in one window.
- From the release that adds the fork `zkCanonicalSignals` (at height 0 in
  the mainnet set):
  - A genesis on a mainnet chain id must declare it, like every fork the
    build knows: add `"zkCanonicalSignals": { "activationHeight": 0 }` for a
    chain that starts on this release, or `null` to keep the earlier
    behaviour.
  - A ZK attestation's public signals (nullifier, context, Merkle root)
    count only in their canonical decimal form: digits only, no sign,
    whitespace or leading zero, below the BN254 field order. The node
    refuses any other form at admission (RPC, gossip and the mempool merge)
    on every schedule, with `Invalid public signals: a ZK public signal
    counts only in its canonical decimal form ...`; under the fork, block
    apply refuses it too, before the proof check and without using one of
    the block's proof checks. The SDK prover already emits this form, so no
    client change. Stored nullifiers and Merkle roots read as before.
  - During a rolling upgrade, and after it while a validator still pools
    such an attestation admitted before it (until that transaction leaves
    its pool), validators can differ on admitting such an attestation, which
    can cost an extra attempt at a height (see `releasedTxSet` above), or
    leave a validator on this release out of a height whose locked block
    holds such an attestation. Every validator must run this release before
    the activation height.
- From the release that adds the fork `feePayerBinding` (at height 0 in the
  mainnet set):
  - A transaction's fee is charged to the account whose nonce it spends,
    `from_ed25519_address`. A wallet that signs with Falcon or ML-DSA
    (`connectWallet(seed, { algorithm, dual_sign: true })`) names its PQC
    key as `from`, which holds nothing; before the fork confirm checks the
    fee against that key and refuses every such transaction (`[FEE ERROR]
    sender balance 0 < fee …`). After it, confirm checks the account for
    amount plus fee, and the block debits both from it. ed25519-signed
    transactions are charged as before.
  - Dormant by default. A genesis on a mainnet chain id must declare it,
    like every fork the build knows: `"feePayerBinding": { "activationHeight": 0 }`
    for a chain that starts on this release, or `null` to keep the earlier
    behaviour. A testnet or devnet genesis without the entry keeps it off.
    On a running chain it is switched on by a schedule change: the genesis
    owner publishes the genesis file with the entry set to a height above
    the tip + 50, and every validator mounts that file. A `null` entry
    leaves the fork schedule digest as it was. A block refuses a
    transaction with no fee payer only where `nonceEnforcement` is active
    (the apply-time edit check), so schedule `feePayerBinding` at or after
    `nonceEnforcement` (both are at 0 in the mainnet template and the
    devnet genesis).
  - It changes which account a block's fee edits debit, so a node without
    the fork and a node with it disagree on the state of every block that
    carries a PQC-signed transaction from the activation height. Every
    validator must run this release before that height. Before it nothing
    changes, and nodes on either release agree. Clients need no change.
- From the release that adds the fork `txShapeBinding` (at height 0 in the
  mainnet set):
  - A block and the pool refuse a client transaction whose `to` or `from`
    is not a string, that has no `amount` key, or whose `nonce` is not a
    non-negative safe integer; an identity transaction whose `context` is
    not the one its `method` names; and a d402 payment whose payload is not
    `{ to, amount, memo? }` with a canonical `to`, a positive whole amount
    and a memo of at most 1024 characters.
  - A d402 payment is charged the network fee it ships in
    `transaction_fee`, as a native send is. The SDK stamps that fee when it
    signs, so clients need no change.
  - Without the fork, independent of it: the node stores and serves a
    transaction's body as it was signed, and RPC confirm refuses an
    identity transaction whose context does not match its method.
  - Dormant by default. A genesis on a mainnet chain id must declare it:
    `"txShapeBinding": { "activationHeight": 0 }` for a chain that starts on
    this release, or `null` to keep the earlier behaviour. On a running
    chain it is switched on by a schedule change above the tip + 50. It
    changes which transactions a block applies and what a d402 payment
    pays, so every validator must run this release before that height.
- From the release that adds the fork `mempoolBalanceCheck` (at height 0 in
  the mainnet set):
  - Merge and gossip intake (`Mempool.receive` and `Mempool.ingestGossiped`)
    verify that each transaction's fee payer (`feePayer`) holds at least its
    own signed debits — the sum, in ledger units (OS once `osDenomination` is
    active, DEM before), of the balance-remove edits on the fee payer's
    account — plus the fee apply derives for it at the live tip (the uniform
    fee under `uniformTxFee` included, whatever the type); debits on other
    accounts are not part of this check. What the payer's pooled
    transactions still inside the reference window debit, and those admitted
    earlier in the same batch, is added first, and the check runs under the
    pool lock with the insert. A transaction fetched for a released
    list (or a locked candidate rebuild) is not balance-checked. Requires
    `releasedTxSet`, `blockCaps` and `nonceIntegrity` at its height or earlier
    (a node refuses to boot otherwise), and is meant to run with `editBinding`
    (all are scheduled at height 0 in mainnet and devnet genesis).
  - Dormant by default (`activationHeight: null`). Activation at height H
    binds from tip H (the block applied on tip H). A genesis on a mainnet
    chain id must declare `"mempoolBalanceCheck": { "activationHeight": 0 }`
    for a fresh chain, or `null` to keep it dormant. Every validator must run
    this release before the activation height so committee members apply the
    same merge admission rule. Clients need no change.
- From the release that adds the fork `seatHolderChallenge` (at height 0 in
  the mainnet set):
  - New fork `seatHolderChallenge`, dormant by default (`activationHeight:
    null`) and scheduled at height `0` in the mainnet genesis template
    (`docs/mainnet/genesis.template.json`) alongside `nftValidatorGating`
    (which it requires). `launch-go-no-go` requires it at height `0` on
    mainnet.
  - Under `seatHolderChallenge`, `validatorChallenge` accepts two 32-byte
    base58 `evidenceTx` forms verified from finalized `getParsedAccountInfo`
    state agreed across endpoints on at least two distinct host names: a
    token account currently holding the seat's NFT for another wallet
    (`mint` matches, `amount = 1`, `owner != recorded.owner`, `supply = 1`,
    `decimals = 0`), where only answers from the slot of the seat's proof on
    count (that slot is read from history, as for a rebind, so endpoints
    must keep full history), or the recorded mint address when its current
    `supply` is `0` (no history read). 64-byte transfer
    signatures keep the existing transfer verification rule. The steps are
    in [validator-staking.md](validator-staking.md).
  - Under `seatHolderChallenge`, a cross-owner NFT seat rebind reads the
    evicted seat's recorded proof slot as every rebind does. A proof later
    than it rebinds as before; a proof that is not later rebinds only when
    the proof's post-balance token account currently holds the NFT for the
    new owner (`supply = 1`, `decimals = 0`), counting only answers from the
    recorded proof's slot on, so an endpoint behind the seat's own transfer
    cannot evict it. Same-owner rebinds are unchanged. Under
    `seatHolderChallenge`, a cross-owner rebind is judged in up to two
    Solana read rounds, each waiting for every configured endpoint, within
    the 6 s seat-judging budget (`SEAT_JUDGE_TIMEOUT_MS` in
    `src/features/staking/seatAdmission.ts`), so every endpoint must answer
    within about 3 s. A member that cannot judge
    the rebind in time leaves it out of its merge (it is not refused, and is
    judged once the endpoints answer within the budget), and a height whose
    released list carries it may take another attempt. An operator can avoid
    this by challenging first and then staking plainly (one round).
  - A mainnet genesis sets `"seatHolderChallenge": { "activationHeight": 0 }`
    for a chain starting on this release: `launch-go-no-go` requires height
    `0` on mainnet. An undeclared fork stays off (`null`). A node whose
    build does not know the fork refuses to boot on a genesis that schedules
    it. On a running chain it is switched on by a schedule change above the
    tip + 50, and every validator must run this release before the
    activation height. No migrations or new environment variables are added.

## Known limits

- Debian packages installed with `apt-get` (curl, ca-certificates, xz)
  are resolved at build time. The two CI builds run minutes
  apart and resolve the same versions; a rebuild weeks later may not.
  Pinning them to a snapshot is the next step if a later rebuild has to
  match byte for byte.
- The reproducibility check covers `linux/amd64`, the platform validators
  run.
