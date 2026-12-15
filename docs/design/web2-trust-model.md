# Web2 results: what the chain attests

## What a web2Request result is

A `web2Request` transaction carries the response of an HTTP request that one
node made: the RPC node the client sent the request to (its DAHR session).
That node fetches the origin, hashes the body and the response headers, and
the transaction records the status, those hashes and the node's signed
response. The node checks that the result a broadcast carries is the response
it fetched itself (`claimedResultMatches`), and a broadcast fetches the origin
at most once per session.

## What the other validators check

Only the fetching node saw the origin's answer. The other validators do not
fetch it again at apply:

- an origin may answer differently a moment later, or per client, so a
  second fetch is not a check of the first;
- a request may not be idempotent (a POST, a counter, a one-time token), so
  a second fetch changes the origin;
- every validator fetching every request multiplies the load on origins and
  makes block apply wait on the internet.

The chain therefore records **which node attested the response**, not proof
that the origin sent it. A web2 result is as trustworthy as the RPC node that
fetched it.

## What to use when the data must be proven

- **Plain `web2Request`**: data where trusting the chosen RPC node is
  acceptable (display data, the client's own node, low-value reads). Run or
  pick the RPC node you trust.
- **TLSNotary**: data a contract, a payment or a third party relies on. A
  TLSN proof shows that the origin's TLS server sent the data, and the
  validators verify the proof itself, without trusting the node that relayed
  it. See [tlsn-notary.md](../runbooks/tlsn-notary.md).

Never base a value decision on a plain web2 result fetched by a node that
the deciding party does not control.
