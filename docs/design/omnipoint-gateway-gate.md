# OmniPoint gateway gate

On mainnet and the launch rehearsal, user traffic reaches validators only
through OmniPoint gateways. A node serves a user call only when a gateway it
knows signed the request for it. Peer, sync and health traffic stays open.

Code: `src/libs/network/gateway/`. Wiring: `server_rpc.ts` (gate middleware
before the rate limiter, POST check after the body is parsed),
`middleware/rateLimiter.ts` (`getClientIP`), `rpcBody.ts` (body hash check).

## Keys

`gatewayKeys.ts` lists the Ed25519 public keys per chain id (genesis
`properties.id`): mainnet 8587492, rehearsal 8587415. A chain with no entry
(devnets, tests) runs without the gate. The keys are in the source so a node
runner cannot turn the gate off by configuration. The private keys are held
off-repo and go only to whoever deploys the gateways.

## What a gateway sends

The client's own headers (`identity`, `signature`, `timestamp`, body-bound
headers) pass through unchanged. The gateway adds:

| Header | Value |
| --- | --- |
| `gateid` | gateway public key, hex |
| `gatetime` | unix ms; accepted within 5 minutes of the node clock |
| `gatebody` | POST: sha256 hex of the raw body bytes. Other methods: sha256 hex of `"<METHOD> <path><query>"`, e.g. `"GET /info?x=1"` |
| `gatefor` | the client IP the gateway received the request from (no port) |
| `gatesig` | Ed25519 signature, hex, over the UTF-8 bytes of the message below |

```
message = sha256hex(
  "DEMOS_HTTP_AUTH_V2:" + genesisHash + ":gateway:" + gateid + ":" + gatefor
  + ":" + gatetime + ":" + gatebody + ":" + targetNodePublicKey)
```

This is `httpAuthMessage` from `peerHttpAuth.ts` with identity
`gateway:<gateid>:<gatefor>` and the target node key (lowercase hex, no `0x`,
from its `GET /publickey`) as the audience. The `gateway:` identity keeps the
signature apart from client and peer signatures; signing `gatefor` lets the
node trust the client IP without trusting `X-Forwarded-For`.

A signed request is accepted once (replay cache keyed on the message).

## What the node does

1. Gateway headers present: verify them before the rate limiter; any failure
   is 401. On success the rate limiter counts the request against `gatefor`,
   and the POST body must hash to `gatebody`.
2. No gateway headers, gate on, and not from this host: routes other than the
   open ones (any method, `POST /tlsnotary/verify` included) and RPC calls on
   `POST /` other than the open ones get 403. A gateway-signed POST to any
   route must match `gatebody`.
3. "From this host" means a loopback socket with no proxy header
   (`X-Forwarded-For`, `X-Real-IP`, `Forwarded`, `CF-Connecting-IP`), so a
   reverse proxy on the same host does not open the gate.

## Open without a gateway

RPC methods: `hello_peer`, `mempool`, `consensus_routine`, `ping`, the sudo
methods (`rate-limit/unblock`, `getCampaignData`, `awardPoints`). Each of them
already needs a peer or sudo signature naming this node.

`gcr_routine`: `syncNewBlock`, `updateSyncData` (validator pushes, body-bound).

`nodeCall` messages, with the callers that need them:

| Message | Caller |
| --- | --- |
| `getBlocks`, `getBlockByNumber`, `getBlockTransactions` | `Sync.ts`, `committedBlock.ts` |
| `getTxsByHashes` | `Sync.ts`, `releasedTxSet.ts`, `commitLock/candidate.ts` |
| `getLastBlockNumber` | `Sync.ts`, `pollPeerHeights.ts` |
| `getPeerlist`, `getPeerlistHash` | `peerGossip.ts` |
| `getPeerConnectionString` | `peer/routines/getPeerConnectionString.ts` |
| `getGenesisDataHash` | `peerBootstrap.ts` |
| `getNetworkInfo` | `forkScheduleAgreement.ts` |
| `getL2PSParticipationById`, `getL2PSTransactions` | `L2PSConcurrentSync.ts` |
| `getPeerInfo`, `getPeerTime`, `getChainIdentity` | peer reads kept open |

GET: `/health`, `/health/*`, `/publickey`, `/genesisBlock` (a peer or gateway
needs the last two to sign for this node).

Every other method, including `execute`, `nativeBridge`, `bridge`,
`web2ProxyRequest`, `auth`, `verifyProof`, other `nodeCall` and `gcr_routine`
messages and GET routes such as `/info`, `/genesis` and `/storage-program/*`,
needs a gateway.

## OmniProtocol port

OmniPoint speaks HTTP only, so the Omni port has no gateway signature. On a
gated network (`gateway/omniGate.ts`):

- Open opcodes: handshake and `PROTO_*` frames, `PING`, `HELLO_PEER`,
  `GET_PEERLIST`, `GET_PEER_INFO`, mempool, peerlist and block sync,
  `GET_BLOCKS`, `GET_BLOCK_BY_NUMBER`, the consensus opcodes (0x30-0x3a), the
  sudo opcodes (0x60-0x62), `L2PS_SYNC_MEMPOOL`, `L2PS_GET_PARTICIPATION`.
- `NODE_CALL` is open as an opcode; the RPC request it carries goes through
  the same method list as HTTP. Nodes send all their peer calls this way.
- Every other opcode, and a `NODE_CALL` carrying a user method, is served
  only to a sender whose signature on that message verified and whose key is
  a validator, or to a loopback socket. Others get `ERROR_CODE_UNAUTHORIZED`
  (opcodes) or status 403 (`NODE_CALL`).

## Not covered here

The gateway side (signing, forwarding whitelist, GET forwarding) lives in the
OmniPoint repository.
