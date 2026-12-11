# Committee re-draw (`committeeRedraw`)

Status: proposal for review. Nothing is implemented. The rule in "Handover"
changes the conditions under which the chain is safe and needs a decision
before any code is written (see "Open decisions").

Written against `stabilisation`; the documents it refers to
(`committee-binding.md`, `commit-lock.md`, `peerlist-floor.md`,
`committee-evidence.md`) live in `docs/design/` on that branch.

Notation as in `committee-binding.md`: `n` = shardSize (10), `q` =
floor(2n/3) + 1 (7), `f` = floor((n - 1) / 3) (3).

## Problem

Under `committeeBinding` the committee C for block h is a function of the
chain up to h - 1, and an offline member is a missing vote, never replaced.
When more than `n - q` members of C (4 of 10) do not vote, block h cannot be
certified. Every retry at h draws the same C, because the seed and the pool
only change when a block is committed. The chain stops until those members
return or operators restart the network.

The members do not have to be attackers: one operator running several
validators that go down together is enough. An attacker gets the same
result by waiting until 4 of its validators are drawn and then staying
silent.

`committee-binding.md` ("Liveness trade-off") records this and leaves the
in-protocol escape out of scope. This document is that escape.

## What is already in place

- Liveness is already checked before selection and bound to the chain. The
  pool C is drawn from is the peerlist committed in block h - 1,
  intersected with the staked set. The peerlist is tallied from signed
  member reports (`committeeEvidence`) and is covered by the block hash, so
  no single node decides who is live and nobody can swap a member in
  afterwards.
- What is missing is a way to update that view without a block. A height
  that cannot commit cannot record that some of its committee went away.
- More than `n - q` silent members is past the fault bound of C itself. No
  rule inside C recovers from it. `secretaryPassOver` does not help: a
  pass-over needs `q` signatures from the same committee.

So the fix has to let validators outside C replace it, on evidence that
every node, including one syncing later, can check.

## Rule

### Draw index

Each height has a draw index `d`, an integer from 0. The committee of
height h at draw d:

- Pool: `getBoundPool(h - 1)`, unchanged and the same for every draw.
- Seed: for `d = 0` the common validator seed of h - 1, as today. For
  `d > 0`, `sha256("demos-redraw:<seed>:<d>")`.
- `C(h, d)` = `drawBoundCommittee(seed_d, pool, n, pins)`.

`d` is a counter, not the round. A round is the secretary's timestamp
(`commit-lock.md`), so a committee seeded on it would give the secretary
one fresh committee per second, the grinding channel `committee-binding.md`
closes. Every `C(h, d)` is fixed once block h - 1 is committed.

Draw 0 is exactly today's committee, so a height that commits at draw 0
produces the same block as without the fork.

### Skip statement

A member of the pool (not only of the committee) signs

    demos-skip:<h>:<seed>:<d>:<lock draw>:<lock round>:<lock hash>

(`0:0:-` without a lock)

when all of these hold:

1. Its tip is h - 1 and it holds no certified block at h.
2. Its network clock is past `deadline(d) + margin`, where `deadline(d)` =
   parent timestamp + consensusTime + (d + 1) x `REDRAW_TIMEOUT`. Every
   window is anchored on the parent, which does not survive a long outage:
   see open decision 7.
3. For `d > 0`, it holds a valid skip certificate for `d - 1`.
4. It has durably recorded the statement, as the prevote record is today.
   A member of `C(h, d)` records with it that it stops prevoting and
   precommitting in draw d.

The lock fields name the highest proof of lock (POL) for height h the
signer knows, its own or one relayed to it, with the POL and the block
inputs attached. "Highest" is by (draw, round) here and everywhere below:
the later draw first, then the later round. Rounds are secretary
timestamps and nothing forces a later draw to use later ones, so the round
alone does not order locks across draws. A POL is `q` prevotes of the committee of the draw it was
taken in, which is why the statement names that draw; anyone can verify it
and anyone can relay it.

Two matching rules for committee members:

- A member of `C(h, d)` does not prevote or precommit in draw d once its
  clock is past `deadline(d) - margin`.
- A member that writes a lock sends the POL to the whole pool, not only to
  the committee.

### Skip certificate

`SC(h, d)` is a set of valid skip statements for (h, seed, d) from at least
`qp` = floor(2|pool|/3) + 1 distinct pool members. It moves the height to
draw `d + 1`.

Lock carry-over: if any statement in the certificates for draws 0..d names
a lock, the candidate at draw `d + 1` is the block of the highest one,
ordered by (draw, round), rebuilt from its inputs. Members of
`C(h, d + 1)` take it as their lock, as they take a `getLock` reply today,
and move off it only for a POL that is higher in the same order.

Two valid certificates for one draw can hold different statements and so
name different locks, and a member can learn a higher POL from an earlier
draw later, through `getLock`. The certificate a member holds is therefore
not the last word on its lock; the block carries the proof (below).

### Block and sync

- `validation_data.draw` carries `d`; absent means 0.
- For `d > 0`, `validation_data.skips` carries `SC(h, 0)` to
  `SC(h, d - 1)`. `d` is capped at `MAX_REDRAWS`.
- For `d > 0` the prevote and precommit messages also carry the draw, so a
  signature given in one draw cannot count in another. Two draws from one
  pool share most of their members.
- Sync recomputes the pool, checks every skip certificate against it,
  recomputes `C(h, d)`, and counts `q` precommits of that committee.
- If the carried certificates name a lock, the block must be the block of
  a lock from a draw below `d` that is at least as high as every lock they
  name. Either a certificate names that lock, or the block carries its POL
  in `validation_data.lock` (draw, round, prevotes), which sync checks
  against the committee of that draw. So a member that started from a
  certificate naming X at (0, 100) and moved to Y at (0, 101) produces a
  block that verifies with that certificate and Y's POL. A POL of draw `d`
  itself does not satisfy the rule: a fresh block cannot displace a named
  lock by reaching a POL in its own draw.

## Handover: where the safety argument changes

`commitLock` is safe because two quorums of one committee share more than
`f` members. `C(h, d)` and `C(h, d + 1)` are different sets, so that
argument does not cross a re-draw. The case to exclude:

1. `q` members of `C(h, d)` precommit X. The member holding the
   certificate is cut off, or withholds it.
2. The pool signs `SC(h, d)`; `C(h, d + 1)` certifies Y.
3. The certificate for X surfaces. Both blocks verify.

I found no reorg path in the node: a certified block that differs from the
one held at its height is counted and reported (`checkConflictingBlock`,
`conflicting_block_total`), not switched to. If that is right, two
certified blocks at one height are a permanent split. Worth confirming.

What the rule above gives: if X is certified at draw d, at least `q - f`
honest members of `C(h, d)` precommitted it, each after writing its lock
and sending the POL to the pool. They did so before `deadline(d) - margin`.
If messages between honest nodes arrive within `margin` (delay plus clock
skew), every honest pool member holds that POL before it signs a skip
statement, so every honest statement names a lock on X. A certificate needs
`qp` statements, more than a Byzantine third of the pool can supply, so it
contains an honest one. Draw `d + 1` must then propose X.

No higher lock names another block:

- Same draw, later round: a POL in draw d after X's certificate is also
  for X (`commit-lock.md`).
- Earlier draw: a lock from a draw below d is lower in the order whatever
  its round. A POL for Z from draw 0 at round 1000 does not outrank X
  certified in draw 1 at round 990.
- Later draw: every honest member of `C(h, d + 1)` starts locked on X and
  prevotes another block only for a POL higher than (d, r). Such a POL
  needs `q` prevotes of `C(h, d + 1)`, and at most `f` of its members
  prevote without one. So every POL of draw `d + 1` is for X, its skip
  certificate again names X as the highest lock, and the same holds for
  each draw after it.

Which assumption carries which step:

- At most `f` Byzantine members in every drawn committee (the assumption of
  `committee-binding.md`, now for each draw): needed for "a later POL in
  draw d is also for X", and for the new committee not to certify a second
  block by itself. The silent members count towards it. Four silent
  attackers in one committee are already past it; what they can do there
  is stall, which is the case this fork answers, and the handover step
  needs only one honest precommitter of X.
- Fewer than a third of the pool is Byzantine (new): a skip certificate
  then holds an honest statement.
- During a handover, honest nodes reach each other within `margin` (new).

The second one is the cost. Today safety does not depend on timing: a
partition stalls the chain but cannot split it. With this fork a partition
that lasts through a handover, isolates the locked honest members and
leaves 2/3 of the pool connected can split it. The assumption applies only
while a height is being skipped, never to a height that commits at draw 0.

## Liveness

A re-draw helps only when the pool is larger than n; with a pool of n or
fewer, every draw is the whole pool. It needs `qp` of the pool online to
sign the skip.

The tables in this section and the next assume no pinned identities
(`unpinnedCommittee`, at 0 in the mainnet genesis template). A pinned
identity keeps its seat in every draw, so a re-draw never replaces it. With
the three pins offline and one more offline validator, a draw recovers only
if that one is left out of the seven remaining seats: 36% for a pool of 14
and 59% for a pool of 20, against 79% and 96% below. A coalition that holds
pins starts every draw with those seats.

Chance that one re-draw has at most `n - q` offline members (n = 10):

| Pool | Offline in pool | One draw recovers |
| ---- | --------------- | ----------------- |
| 14   | 4               | 79%               |
| 20   | 4               | 96%               |
| 20   | 6               | 69%               |
| 40   | 4               | 99.8%             |
| 40   | 8               | 91%               |
| 40   | 12              | 66%               |

A draw that also fails is skipped the same way. A stalled height costs
`REDRAW_TIMEOUT` per draw.

The re-draw heals the height, not the pool. A member reports a peer for
the peerlist when that peer's gossiped sync state sits at the member's tip
(`collectLocalSyncObservations`); voting is not part of it. A crashed
validator falls behind once blocks move again and leaves the list within a
block or two. A validator that keeps syncing and refuses to vote stays in
the pool and stalls the next committee that draws four like it. Against
deliberate silence the fork therefore needs the participation filter below
with it.

Still stalled, as today: fewer than `qp` of the pool online, or
`MAX_REDRAWS` draws exhausted. Both remain an operator decision.

## What a coalition gains

Every `C(h, d)` is known in advance, so a coalition holding more than
`n - q` seats in draw d can stay silent to force draw `d + 1`, and repeat
while it keeps at least 4 seats, hoping for a draw where it holds `q`. Each
forced draw costs `REDRAW_TIMEOUT` of visible downtime and names the silent
members in the logs. Chance per height that a coalition holding `c` of the
pool reaches `q` seats:

| Pool | Coalition | No re-draw | Up to 3 re-draws | Up to 8 |
| ---- | --------- | ---------- | ---------------- | ------- |
| 30   | 7         | 5.9e-5     | 6.9e-5           | 6.9e-5  |
| 30   | 10        | 4.8e-3     | 8.3e-3           | 8.6e-3  |
| 40   | 10        | 6.0e-4     | 7.4e-4           | 7.4e-4  |
| 40   | 13        | 6.5e-3     | 1.1e-2           | 1.1e-2  |

So a coalition near a third of the pool not quite doubles its chance.

The cap also decides how often the same coalition can stall every draw of
a height, which leaves the chain stopped as today. It holds 4 or more
seats in one draw with chance `p`, so in all of them with `p^(cap + 1)`:

| Pool | Coalition | `p`  | Cap 3  | Cap 8  |
| ---- | --------- | ---- | ------ | ------ |
| 30   | 7         | 0.14 | 4.2e-4 | 2.5e-8 |
| 30   | 10        | 0.44 | 3.7%   | 6.1e-4 |
| 40   | 10        | 0.20 | 1.5e-3 | 4.5e-7 |
| 40   | 13        | 0.41 | 2.9%   | 3.6e-4 |

A low cap limits capture slightly and stalls far more often; the two pull
in opposite directions. A coalition with a third of the pool can also
refuse to sign skips, whatever the cap.

## What changes

- `forkConfig`: `committeeRedraw`, dormant; requires `committeeBinding`
  and `commitLock`.
- `getShard.ts`: `getBoundCommittee(parent, seed, draw)`.
- New `routines/redraw.ts`: skip statements, their exchange over the pool,
  certificates. `passOver.ts` is the template (signed per-height statements,
  verified with `verifiedSignersOf`, exchanged and capped); the signer set
  is the pool and a certificate changes the committee.
- `commitLock`: draw in the prevote and precommit messages, in the lock
  store and the prevote record; the stop-voting record; POL sent to the
  pool; a lock taken from a skip certificate.
- `PoRBFT.ts`: the attempt reads the current draw before it draws the
  committee; the deadline checks.
- `verifyBlock.ts` (`signerRuleOf`, `tallySigners`): committee by draw,
  skip certificates, lock carry-over.
- `finality/verify.ts`: a proof names the draw; a client that supplies
  `rules.committee` supplies the committee of that draw.
- `stallDetection.ts`, `secretaryManager`: committee by draw.
- Tests: the safety suite of `committee-binding.md` extended over draws;
  the handover case above; a partition during a handover; a lock from an
  earlier draw with a later round; a network that returns after every
  window has passed.

Before the fork height nothing changes.

## Companion and interim measures

None of these unblocks a stalled height. They make one less likely, and
they can ship before the fork.

- Participation filter (needed with the fork, see "Liveness"). Leave out
  of the pool a validator that was drawn into its last K committees and
  took part in none, by a pool rule every node computes from chain data,
  behind its own fork. Absence from a block's certificate is not that
  evidence. A block needs only `q` precommits; the producer stops
  collecting a grace period after it holds them and decides which ones the
  block carries, so it can leave a live member out every time. The
  evidence has to be something the member can put on chain itself, for
  example its own precommit for a block it was drawn for, submitted within
  a window after that block. A validator is then left out only when it is
  in no certificate and supplied no such proof over K committees. This
  needs its own design, including the way back in for a validator that
  returns.
- A cost for silence. The consensus and chain code has no slashing or
  jailing today; a drawn member that stays silent loses nothing.
- Operations. The stalled producer already names the offline members of C
  (`setCommitteeOffline`), with an alert on it.

## Open decisions

1. Whether safety may depend on timing during a handover at all. The
   alternative is to keep today's rule and treat a stalled committee as an
   operator incident.
2. A committee bar on the certificate: also require statements from
   `n - q + 1` members of `C(h, d)`. Any certificate for X then shares a
   member with them, which holds without the timing assumption unless that
   member hides its lock. The bar does not prevent that; it only leaves
   evidence afterwards, and only if a rule makes it so: a skip statement
   by a key that also signed a precommit at that height, in a draw up to
   d, must name a lock at least as high as that precommit. The two
   signatures together then show a broken rule whichever came first, with
   no need to show what the signer held. They exist as a pair only once
   the withheld precommit surfaces, which is after the split, and nothing
   in the node acts on such evidence today. The bar also blocks the skip
   when more than `q - 1` members of C are unreachable.
3. `REDRAW_TIMEOUT` and `margin`. The timeout must exceed the time an
   honest committee needs to converge through retries and pass-over laps;
   minutes, not seconds.
4. `MAX_REDRAWS`, and whether the block carries every certificate or only
   the last one plus the highest lock.
5. Whether draw `d + 1` leaves out members of `C(h, d)` that signed no skip
   statement. It raises the chance of recovery, but whoever assembles the
   certificate chooses which statements it holds, so it is a way to keep
   honest members out.
6. Whether a block's timestamp must be at or after `deadline(d - 1)`, as a
   check sync can make. A block carried over from a lock keeps its original
   timestamp and would need an exception.

7. Windows after a long outage. Every `deadline(d)` counts from the parent
   timestamp. If the network is down for longer than consensusTime +
   (`MAX_REDRAWS` + 1) x `REDRAW_TIMEOUT`, every allowed draw is past its
   stop-voting time when validators return: no committee may vote and the
   height stays stalled with everyone online. The rule above is incomplete
   without an answer. One candidate: a skip statement names a target draw
   ("every draw below d is skipped") and the target is the draw whose
   window the signer's clock is in, so one certificate takes a returning
   network to a draw with time left. The draw index then grows with
   elapsed time and `MAX_REDRAWS` cannot stay a cap on it. The handover
   argument has to be redone for a certificate that skips several draws at
   once.

## Activation

Dormant by default (`activationHeight: null`). It changes which blocks
verify, so a running chain needs a coordinated height, and a chain started
from genesis sets it there.
