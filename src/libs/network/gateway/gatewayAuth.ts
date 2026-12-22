import ipaddr from "ipaddr.js"
import { Hashing } from "@kynesyslabs/demosdk/encryption"

import { getSharedState } from "src/utilities/sharedState"
import { verifyEd25519Native } from "src/libs/crypto/ed25519Native"
import { SeenAuthMessages } from "../authReplayCache"
import { audienceKey, httpAuthMessage } from "../peerHttpAuth"
import { AUTH_TIMESTAMP_MAX_AGE_MS, checkAuthTimestamp } from "../verifySignature"
import { GatewayContext, setGatewayContext } from "./gatewayContext"
import { GATEWAY_KEYS } from "./gatewayKeys"

export { getGatewayContext } from "./gatewayContext"

/** Headers an OmniPoint gateway adds; the client's own auth headers pass through unchanged. */
export const GATE_HEADERS = {
    id: "gateid",
    signature: "gatesig",
    timestamp: "gatetime",
    bodyHash: "gatebody",
    client: "gatefor",
} as const

export type GatewayVerdict = { ok: true; context: GatewayContext } | { ok: false; error: string }

const PROXY_HEADERS = ["x-forwarded-for", "x-real-ip", "forwarded", "cf-connecting-ip"]

const seenGatewayMessages = new SeenAuthMessages(200_000)

/** The gateway keys of the network this node runs, lowercase. */
export function gatewayKeys(chainId = getSharedState.chainId): readonly string[] {
    return chainId === null ? [] : (GATEWAY_KEYS[chainId] ?? []).map(key => key.toLowerCase())
}

/** Whether user calls on this node need a gateway signature. */
export function gateEnabled(): boolean {
    return gatewayKeys().length > 0
}

/** What a gateway signs in place of a body hash for a request without a body. */
export function targetHash(method: string, url: URL): string {
    return Hashing.sha256(`${method.toUpperCase()} ${url.pathname}${url.search}`)
}

/** The identity field of the signed message: the gateway and the client it speaks for. */
export function gatewayIdentity(gateway: string, clientIP: string): string {
    return `gateway:${gateway}:${clientIP}`
}

/**
 * Whether `req` comes from this host itself: a loopback socket and no proxy
 * header. A reverse proxy on the same host forwards with such headers, so
 * the traffic it passes on is not taken for local.
 */
export function isDirectLoopback(req: Request, socketAddress: string | undefined): boolean {
    if (!socketAddress || PROXY_HEADERS.some(name => req.headers.has(name))) return false
    try {
        return ipaddr.process(socketAddress.replace(/^\[|\]$/g, "")).range() === "loopback"
    } catch {
        return false
    }
}

/**
 * Checks the gateway headers of `req`. Null when it carries none or the gate
 * is off on this network; the request is then treated as a direct one.
 */
export function verifyGatewayRequest(req: Request, url: URL): GatewayVerdict | null {
    const header = (name: string) => req.headers.get(name)
    const gateway = header(GATE_HEADERS.id)?.toLowerCase().replace(/^0x/, "")
    if (!gateway) return null
    const keys = gatewayKeys()
    if (keys.length === 0) return null

    if (!keys.includes(gateway)) return { ok: false, error: "Unknown gateway" }
    const timestamp = header(GATE_HEADERS.timestamp) ?? ""
    const timestampError = checkAuthTimestamp(timestamp)
    if (timestampError) return { ok: false, error: `Gateway ${timestampError}` }

    const bodyHash = header(GATE_HEADERS.bodyHash)?.toLowerCase() ?? ""
    if (!/^[0-9a-f]{64}$/.test(bodyHash)) return { ok: false, error: "Malformed gateway body hash" }
    if (req.method !== "POST" && bodyHash !== targetHash(req.method, url)) {
        return { ok: false, error: "Gateway signature is for another route" }
    }

    const clientHeader = header(GATE_HEADERS.client) ?? ""
    if (!ipaddr.isValid(clientHeader)) return { ok: false, error: "Malformed gateway client address" }
    const client = ipaddr.process(clientHeader)
    // Loopback stays this host's own; a gateway never speaks for it.
    if (client.range() === "loopback") return { ok: false, error: "Gateway client address is loopback" }
    const clientIP = client.toString()

    const genesisHash = getSharedState.genesisBlockHash
    const ours = getSharedState.publicKeyHex
    if (!genesisHash || !ours) return { ok: false, error: "Node identity not known yet" }

    const signature = header(GATE_HEADERS.signature) ?? ""
    if (!/^[0-9a-fA-F]{128}$/.test(signature)) return { ok: false, error: "Malformed gateway signature" }

    const message = httpAuthMessage(
        genesisHash,
        gatewayIdentity(gateway, clientHeader),
        timestamp,
        bodyHash,
        audienceKey(ours),
    )
    const valid = verifyEd25519Native(
        new TextEncoder().encode(message),
        Buffer.from(signature, "hex"),
        Buffer.from(gateway, "hex"),
    )
    if (!valid) return { ok: false, error: "Invalid gateway signature" }
    if (!seenGatewayMessages.claim(message, Number(timestamp) + AUTH_TIMESTAMP_MAX_AGE_MS)) {
        return { ok: false, error: "Replayed gateway request" }
    }

    const context = { gateway, clientIP, bodyHash }
    setGatewayContext(req, context)
    return { ok: true, context }
}
