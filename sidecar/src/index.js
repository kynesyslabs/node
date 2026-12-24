// Demos gossip sidecar: a Node.js libp2p host driven by the Bun node over
// a Unix-socket NDJSON bridge (specs/gossip-sidecar.md). It moves bytes
// and maintains the mesh — no chain logic lives here.
import "./polyfill.js"
import fs from "node:fs"
import net from "node:net"
import path from "node:path"
import { createHash } from "node:crypto"
import { inspect } from "node:util"
import readline from "node:readline"
import {
    BlockPolicy,
    BLOCKS_TOPIC,
    PRECOMMITS_TOPIC,
    txDepthValidator,
    validatePrecommitShape,
} from "./blockPolicy.js"

import { createLibp2p } from "libp2p"
import { tcp } from "@libp2p/tcp"
import { noise } from "@chainsafe/libp2p-noise"
import { yamux } from "@chainsafe/libp2p-yamux"
import { identify } from "@libp2p/identify"
import { ping } from "@libp2p/ping"
import { gossipsub } from "@chainsafe/libp2p-gossipsub"
import { multiaddr } from "@multiformats/multiaddr"
import { generateKeyPairFromSeed } from "@libp2p/crypto/keys"
import {
    generateMnemonic,
    mnemonicToEntropy,
    validateMnemonic,
} from "@scure/bip39"
import { wordlist } from "@scure/bip39/wordlists/english.js"

import { parseTopicLimits, topicValidatorsFor, withinTopicLimit } from "./limits.js"
import { SourceBudget, TX_SOURCE_BUDGET, TX_STALE_PENALTY } from "./sourceBudget.js"
import { keepScoreOnReconnect, peerScoring, VERDICT_TIMEOUT_MS, Verdicts } from "./verdicts.js"

// v3: a message carries an id the parent answers with a verdict, which a v2
// parent does not send.
// v4: the precommits topic, which a v3 sidecar does not carry.
const PROTOCOL_VERSION = 4
const HEIGHTS_TOPIC = "demos/heights/1"
const TXS_TOPIC = "demos/txs/1"
// Subscribed on command from the Bun side: only staked nodes ingest txs.
const ALWAYS_TOPICS = [HEIGHTS_TOPIC, BLOCKS_TOPIC, PRECOMMITS_TOPIC]
const ALL_TOPICS = [HEIGHTS_TOPIC, BLOCKS_TOPIC, TXS_TOPIC, PRECOMMITS_TOPIC]
// Reserved for phase 2: set_validators, request, respond

// Messages per topic held for the parent's verdict, at most, and an eighth of
// that per peer; at the parent's size bounds that is blocks 64 x (1 MiB +
// 4 KiB) = 64.25 MiB, txs 128 x 256 KiB = 32 MiB, heights 256 x 1 KiB. One
// height brings a block copy from each committee member that finalised it.
const PENDING_VERDICTS = {
    [BLOCKS_TOPIC]: 64, [TXS_TOPIC]: 128, [HEIGHTS_TOPIC]: 256, [PRECOMMITS_TOPIC]: 256,
}

const PORT = parseInt(process.env.GOSSIP_PORT ?? "9095", 10)
const KEY_FILE = process.env.GOSSIP_KEY_FILE ?? ".demos_gossip_key"
const IPC_PATH =
    process.env.GOSSIP_IPC_PATH ?? path.join(".", `gossip-${PORT}.sock`)
const STATS_INTERVAL_MS = 1000
const CLIENT_GONE_EXIT_MS = 5000

// Gossipsub mesh parameters: target degree, the lower/upper bounds the
// heartbeat re-grafts/prunes toward, and the outbound-connection quota
// (must be <= Dlo and <= D/2).
//
// TEST values: a degree-1 mesh forces multi-hop relay on a handful of
// nodes, which a full mesh would never exercise.
//
// Production defaults: MESH_DEGREE = 8, MESH_DEGREE_LOW = 6,
// MESH_DEGREE_HIGH = 12, MESH_OUTBOUND_MIN = 2, FLOOD_PUBLISH = true.
const MESH_DEGREE = 8
const MESH_DEGREE_LOW = 6
const MESH_DEGREE_HIGH = 12
const MESH_OUTBOUND_MIN = 2

// With flood publish on, a node's OWN messages go to all topic peers,
// bypassing the mesh — it must be off for relay tests to mean anything.
// Keep it on in production: it is the attack-resistant first hop.
const FLOOD_PUBLISH = true

// PRUNE messages carry alternate peers, so the mesh doubles as discovery.
const PEER_EXCHANGE = true

// Publishing into an empty mesh is a silent no-op instead of an error; the
// node gates publishing on readiness itself.
const ALLOW_PUBLISH_TO_ZERO_PEERS = true

const slog = (msg) => process.stderr.write(`[SIDECAR] ${msg}\n`)

// The parent's size and tx depth bounds. Without them an oversized message
// would be relayed across the mesh and only dropped by each node after
// delivery, so the sidecar does not start.
let topicLimits, validateTxDepth
try {
    validateTxDepth = txDepthValidator(process.env.GOSSIP_TX_ENVELOPE_DEPTH, noteTxDepthRefusal)
    topicLimits = parseTopicLimits(process.env.GOSSIP_TOPIC_MAX_BYTES, ALL_TOPICS)
} catch (e) {
    slog(`cannot start without topic bounds: ${e.message}`)
    process.exit(1)
}

const REFUSAL_LOG_INTERVAL_MS = 30_000
let oversizedSinceLog = 0
let lastOversizedLogAt = 0

// One line per interval however many arrive: every stderr line is logged
// by the parent.
function noteOversized(topic, length) {
    oversizedSinceLog++
    const now = Date.now()
    if (now - lastOversizedLogAt < REFUSAL_LOG_INTERVAL_MS) return
    slog(
        `refused ${oversizedSinceLog} oversized message(s) before relay; last: ${length} bytes on ${topic}`,
    )
    lastOversizedLogAt = now
    oversizedSinceLog = 0
}

let txDepthRefusals = 0
let depthRefusalsSinceLog = 0
let lastDepthLogAt = 0

function noteTxDepthRefusal() {
    txDepthRefusals++
    depthRefusalsSinceLog++
    const now = Date.now()
    if (now - lastDepthLogAt < REFUSAL_LOG_INTERVAL_MS) return
    slog(`refused ${depthRefusalsSinceLog} message(s) over the depth limit on ${TXS_TOPIC}`)
    lastDepthLogAt = now
    depthRefusalsSinceLog = 0
}

function componentLogger() {
    const makeLogger = (component) => {
        const noop = () => {}
        const logger = noop
        logger.error = (...args) => {
            const message = args
                .map((a) => {
                    if (a instanceof Error) return a.stack ?? a.message
                    if (typeof a === "object" && a !== null) {
                        return inspect(a, { depth: 3, breakLength: Infinity })
                    }
                    return String(a)
                })
                .join(" ")
            slog(`libp2p:${component} ERROR ${message}`)
        }
        logger.trace = noop
        logger.enabled = false
        logger.newScope = (name) => makeLogger(`${component}:${name}`)
        return logger
    }
    return { forComponent: makeLogger }
}

// Message IDs are the hash of the full payload. A claimed transaction or
// block hash must not stand in for the message: the parent validates the
// content only after gossipsub has deduplicated by ID, so an invalid
// payload carrying a real hash would make the real message a duplicate.
// Identical re-broadcasts collapse; the parent dedups by transaction and block hash.
// A known block hash is relayed once, then later copies are dropped.
function gossipMsgId(msg) {
    return new Uint8Array(
        createHash("sha256")
            .update(msg.topic ?? "")
            .update("\0")
            .update(msg.data)
            .digest(),
    )
}

// The key file holds a 24-word BIP39 mnemonic; its 32-byte entropy is the
// Ed25519 seed, so the same words always derive the same peerId. 
async function loadOrCreateTransportKey(keyFile) {
    try {
        if (fs.existsSync(keyFile)) {
            const mnemonic = fs.readFileSync(keyFile, "utf8").trim()
            if (validateMnemonic(mnemonic, wordlist)) {
                return generateKeyPairFromSeed(
                    "Ed25519",
                    mnemonicToEntropy(mnemonic, wordlist),
                )
            }
            slog(
                `transport key at ${keyFile} is not a valid mnemonic (legacy or corrupt); regenerating`,
            )
        }
    } catch (e) {
        slog(`transport key at ${keyFile} unreadable (${e.message}); regenerating`)
    }
    const mnemonic = generateMnemonic(wordlist, 256)
    fs.writeFileSync(keyFile, mnemonic + "\n", { mode: 0o600 })
    return generateKeyPairFromSeed(
        "Ed25519",
        mnemonicToEntropy(mnemonic, wordlist),
    )
}

// --- libp2p host ---

const privateKey = await loadOrCreateTransportKey(KEY_FILE)
const node = await createLibp2p({
    privateKey,
    logger: componentLogger(),
    addresses: { listen: [`/ip4/0.0.0.0/tcp/${PORT}`] },
    transports: [tcp()],
    connectionEncrypters: [noise()],
    streamMuxers: [yamux()],
    services: {
        identify: identify(),
        // the default connection monitor heartbeats over /ipfs/ping/1.0.0
        // every 10s; without this handler every heartbeat logs a
        // protocol-selection error on one side and a stream reset on the other
        ping: ping(),
        pubsub: gossipsub({
            D: MESH_DEGREE,
            Dlo: MESH_DEGREE_LOW,
            Dhi: MESH_DEGREE_HIGH,
            Dout: MESH_OUTBOUND_MIN,
            floodPublish: FLOOD_PUBLISH,
            doPX: PEER_EXCHANGE,
            allowPublishToZeroTopicPeers: ALLOW_PUBLISH_TO_ZERO_PEERS,
            msgIdFn: gossipMsgId,
            // A received message is forwarded once verdicts.js reports accept.
            asyncValidation: true,
            ...peerScoring(ALL_TOPICS),
        }),
    },
})
const pubsub = node.services.pubsub
if (!keepScoreOnReconnect(pubsub.score)) {
    slog("cannot start: gossipsub's peer score has no addPeer or peerStats map")
    process.exit(1)
}
const verdicts = new Verdicts(
    (id, source, result) => pubsub.reportMessageValidationResult(id, source, result),
    PENDING_VERDICTS, VERDICT_TIMEOUT_MS, slog,
)
// GOSSIP_SOURCE_BLOCK_BURST raises a peer's block budget for the relay tests,
// whose one sender publishes far more blocks than any real peer relays.
const sourceBlockBurst = parseInt(process.env.GOSSIP_SOURCE_BLOCK_BURST ?? "", 10)
const blockPolicy = new BlockPolicy(Date.now, Number.isInteger(sourceBlockBurst) && sourceBlockBurst > 0
    ? { burst: sourceBlockBurst, perSec: sourceBlockBurst }
    : {})
// Before any subscription, so no message is forwarded unchecked. A block is
// held to its size bound before the known-block check parses it.
const txSources = new SourceBudget(TX_SOURCE_BUDGET)
verdicts.onStale = (topic, source, bytes) => {
    if (topic === TXS_TOPIC) txSources.drain(source, bytes * TX_STALE_PENALTY)
}
const topicValidators = topicValidatorsFor(ALL_TOPICS, topicLimits, noteOversized, {
    [TXS_TOPIC]: (peer, msg) => txSources.take(peer, msg.data.length) ? validateTxDepth(peer, msg) : "ignore",
    [BLOCKS_TOPIC]: (peer, msg) => blockPolicy.validate(peer, msg),
    [PRECOMMITS_TOPIC]: validatePrecommitShape,
})
for (const [topic, validate] of topicValidators) {
    pubsub.topicValidators.set(topic, validate)
}
for (const topic of ALWAYS_TOPICS) pubsub.subscribe(topic)
slog(`libp2p up: peerId ${node.peerId.toString()} port ${PORT}`)

// --- IPC bridge ---

let client = null
let clientGoneTimer = null

function send(obj) {
    // Callbacks such as peer disconnects may fire while the node closes IPC.
    if (!client || client.destroyed || !client.writable) return
    client.write(JSON.stringify({ v: PROTOCOL_VERSION, ...obj }) + "\n")
}

// Inbound evidence for the Bun-side liveness judge: messages received per
// topic since the previous stats line, plus the time of the last one. The
// sidecar reports; it never judges the mesh itself, because inbound silence
// alone cannot tell a dead transport from dead peers.
const inboundSinceLastStats = {}
let lastInboundAt = 0

function statsPayload() {
    const perTopic = {}
    for (const topic of ALL_TOPICS) {
        perTopic[topic] = {
            subscribers: pubsub.getSubscribers(topic).length,
            mesh: pubsub.getMeshPeers(topic).length,
            subscribed: pubsub.getTopics().includes(topic),
            inbound: inboundSinceLastStats[topic] ?? 0,
        }
        inboundSinceLastStats[topic] = 0
    }
    const stats = { connections: node.getConnections().length, perTopic, lastInboundAt, txDepthRefusals }
    txDepthRefusals = 0
    return stats
}

node.addEventListener("peer:connect", (evt) => {
    slog(`peer connected: ${evt.detail.toString()}`)
    send({
        type: "peer",
        event: "connect",
        peerId: evt.detail.toString(),
        connections: node.getConnections().length,
    })
})
node.addEventListener("peer:disconnect", (evt) => {
    slog(`peer disconnected: ${evt.detail.toString()}`)
    send({
        type: "peer",
        event: "disconnect",
        peerId: evt.detail.toString(),
        connections: node.getConnections().length,
    })
})
pubsub.addEventListener("gossipsub:message", (evt) => {
    const { msg, msgId, propagationSource } = evt.detail
    inboundSinceLastStats[msg.topic] = (inboundSinceLastStats[msg.topic] ?? 0) + 1
    lastInboundAt = Date.now()
    const held = verdicts.hold(msg.topic, msgId, propagationSource.toString(), msg.data.length)
    // A transaction the node cannot judge now is dropped, not handed over
    // to be parsed anyway; blocks and heights still go, as sync relies on them.
    if (!held && msg.topic === TXS_TOPIC) return
    send({
        type: "message",
        topic: msg.topic,
        from: msg.from?.toString?.() ?? "",
        // The connected peer that handed it over, which pays for it
        source: propagationSource.toString(),
        data: Buffer.from(msg.data).toString("base64"),
        // Only a held message is answered; verdicts.js answered the rest.
        ...(held && { id: msgId }),
    })
})

async function handleCommand(cmd) {
    switch (cmd.type) {
        case "remember_block": {
            blockPolicy.remember(cmd.hash)
            break
        }
        case "verdict": {
            verdicts.settle(cmd.id, cmd.result, cmd.stale === true)
            break
        }
        case "hello": {
            if (cmd.v !== PROTOCOL_VERSION) {
                slog(`protocol version mismatch: client v${cmd.v}, ours v${PROTOCOL_VERSION}`)
                process.exit(1)
            }
            verdicts.connected = true
            send({ type: "hello" })
            send({
                type: "ready",
                peerId: node.peerId.toString(),
                addrs: node.getMultiaddrs().map((a) => a.toString()),
            })
            send({ type: "stats", ...statsPayload() })
            break
        }
        case "publish": {
            try {
                const data = Buffer.from(cmd.data, "base64")
                // Topic validators do not run on a node's own messages.
                if (!withinTopicLimit(topicLimits, cmd.topic, data.length)) {
                    throw new Error(
                        `message of ${data.length} bytes is over the size bound for ${cmd.topic}`,
                    )
                }
                await pubsub.publish(cmd.topic, data)
                send({ type: "publish_result", topic: cmd.topic, ok: true })
            } catch (e) {
                slog(`publish to ${cmd.topic} failed: ${e.message}`)
                send({
                    type: "publish_result",
                    topic: cmd.topic,
                    ok: false,
                    error: e.message,
                })
            }
            break
        }
        case "dial": {
            for (const addr of cmd.addrs ?? []) {
                const idIdx = addr.lastIndexOf("/p2p/")
                const targetId = idIdx === -1 ? null : addr.slice(idIdx + 5)
                if (
                    targetId &&
                    node
                        .getConnections()
                        .some((c) => c.remotePeer.toString() === targetId)
                ) {
                    slog(`already connected to ${targetId}, skipping dial`)
                    continue
                }
                slog(`dialing ${addr}`)
                node.dial(multiaddr(addr))
                    .then(() => slog(`dial succeeded: ${addr}`))
                    .catch((e) => slog(`dial ${addr} failed: ${e.message}`))
            }
            break
        }
        case "stats": {
            send({ type: "stats", ...statsPayload() })
            break
        }
        case "subscribe": {
            if (!ALL_TOPICS.includes(cmd.topic)) {
                slog(`subscribe to unknown topic ${cmd.topic} refused`)
                break
            }
            if (!pubsub.getTopics().includes(cmd.topic)) {
                pubsub.subscribe(cmd.topic)
                slog(`subscribed to ${cmd.topic}`)
            }
            break
        }
        case "unsubscribe": {
            if (ALWAYS_TOPICS.includes(cmd.topic)) {
                slog(`unsubscribe from ${cmd.topic} refused: always-on topic`)
                break
            }
            if (pubsub.getTopics().includes(cmd.topic)) {
                pubsub.unsubscribe(cmd.topic)
                slog(`unsubscribed from ${cmd.topic}`)
            }
            break
        }
        default:
            slog(`unknown command type: ${cmd.type}`)
    }
}

try {
    fs.unlinkSync(IPC_PATH)
} catch {
    /* no stale socket */
}

const server = net.createServer((socket) => {
    if (client && !client.destroyed) {
        slog("second IPC client rejected")
        socket.destroy()
        return
    }
    slog("IPC client connected")
    client = socket
    if (clientGoneTimer) clearTimeout(clientGoneTimer)
    const rl = readline.createInterface({ input: socket })
    // readline re-emits the socket's errors (EPIPE when the node goes away
    // mid-write); unhandled, one would crash the sidecar during teardown.
    rl.on("error", (e) => slog(`IPC read error: ${e.code ?? e.message}`))
    rl.on("line", (line) => {
        let cmd
        try {
            cmd = JSON.parse(line)
        } catch {
            slog(`unparseable IPC line (${line.length} bytes)`)
            return
        }
        handleCommand(cmd).catch((e) => slog(`command ${cmd.type} threw: ${e.message}`))
    })
    socket.on("close", () => {
        slog("IPC client disconnected")
        client = null
        verdicts.disconnect()
        clientGoneTimer = setTimeout(() => {
            slog(`no IPC client for ${CLIENT_GONE_EXIT_MS}ms; exiting`)
            process.exit(0)
        }, CLIENT_GONE_EXIT_MS)
    })
    socket.on("error", () => socket.destroy())
})

server.listen(IPC_PATH, () => {
    fs.chmodSync(IPC_PATH, 0o600)
    slog(`IPC listening on ${IPC_PATH}`)
})


const PARENT_PID = process.ppid
setInterval(() => {
    if (process.ppid !== PARENT_PID) {
        slog(`parent ${PARENT_PID} is gone (ppid now ${process.ppid}); exiting`)
        process.exit(0)
    }
    send({ type: "stats", ...statsPayload() })
}, STATS_INTERVAL_MS)

// Orphan prevention: die with the parent.
process.stdin.resume()
process.stdin.on("end", () => {
    slog("stdin closed; exiting")
    process.exit(0)
})
process.stdin.on("close", () => process.exit(0))

process.on("SIGTERM", async () => {
    await node.stop().catch(() => {})
    process.exit(0)
})
