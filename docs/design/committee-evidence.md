# Committee evidence (`committeeEvidence`)

Status: implemented behind the `committeeEvidence` fork, at height 0 in the
mainnet genesis set. Needs `committeeBinding`, `peerlistFloor` and
`secretaryPassOver`, all at 0 there too.

Two round decisions used to depend on what each member saw for itself:
whether the secretary's merged peerlist is right, and who the secretary is.
One member that shows different things to different members could split the
committee on either, and the round never formed. Under this fork both come
from data every member holds the same copy of.

## Peerlist from signed reports

Before: each member checked the secretary's list against its own tally of
the contributions it had received pairwise. A member that sent its
contribution to only part of the committee left an identity one vote apart
between the two groups. Each group then refused any list the other would
accept, and the attempt ended at every secretary.

Rule:

1. **Report.** At the round's start each member signs one report:
   `demos-peerlist:<blockRef>:<parent hash>:<sha256 of the sorted ids>`.
   It lists the staked identities (at the parent height) that it saw at the
   parent block, sorted and unique. The report goes out in the `peerlist`
   field of the mempool merge, in both the request and the reply, in place of
   the raw observation table.
2. **Release.** The phase 3 greenlight, and any phase report answer that
   carries the list, sends `{ peers, reports }`: the merged list and the
   signed reports it was computed from. These are the secretary's own report
   and the reports it holds from bound-committee members.
3. **Check.** A member accepts the release when, and only when:
   - every report is from a distinct bound-committee member, for this
     `blockRef` and our parent hash, well formed, staked-only and signed;
   - there are at least `q` reports (the quorum of `shardSize`);
   - `peers` equals the tally of exactly those reports: the identities named
     by at least the `peerlistFloor` bar of them (`m - q + 1`), filtered to
     the staked set at the parent height, and sorted.

   The member's own observations do not enter the check, so every member
   gives the same verdict on the same release.

What the secretary still chooses: which reports to include, as long as
there are at least `q`. Among `q` included reports at most `m - q` come from
colluders, so at least `2q - m` are honest. `3q >= 2m + 1` for every
committee size (`q` is the quorum of `shardSize >= m`), so `2q - m >= m - q + 1`.
An identity every honest member saw always reaches the bar, and colluders
(at most `m - q`) cannot list anyone alone. The secretary can still move an
identity that only some honest members saw above or below the bar. The
earlier rule allowed the same in practice, and the cost was a refused round
instead. A secretary that withholds a release is passed over, as before.

A secretary that holds fewer than `q` reports ends the attempt instead of
releasing a list no member would accept.

## Secretary from chain data

Before: the attempt's target was the first bound-committee member not passed
over, but the secretary was the first live member that held our tip in our
own view (`canLead`), after a 2 s wait for the head. When the secretary went
quiet, its replacement was chosen the same way. A head that showed its tip to
only some members left the committee following two secretaries.

Rule: the secretary is the attempt's target, the first bound-committee member
a quorum has not passed over at this height in the lap. That is chain data
plus quorum-signed pass-over statements. Members can still hold different
statements while the pass-over exchange is in flight, so two members may
briefly draw different targets; both attempts then end and sign, and the
statements converge in the next exchange. That costs an attempt, never a
second block. There is no local substitute:

- if the target is not a reachable member of our shard, the attempt ends at
  once and we sign its pass-over;
- if the target stops serving mid-attempt, the attempt ends and we sign its
  pass-over. The next target is drawn when a quorum has signed.

Cost: a head that is really offline now costs one attempt plus the pass-over
exchange (`PASS_OVER_WAIT_MS`), where a live member used to take over after
2 s. It is measured in the devnet drill before launch.

## Activation

The node refuses a genesis that schedules `committeeEvidence` before
`committeeBinding`, `peerlistFloor` or `secretaryPassOver`.

Every member of a round must run the same rule. Mixed versions would read the
`peerlist` field in two shapes and pick different secretaries. So the fork
activates at a height (0 for mainnet), like the rules it builds on.
