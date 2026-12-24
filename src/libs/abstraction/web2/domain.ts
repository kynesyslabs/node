import axios, { type AxiosResponse } from "axios"
import https from "https"
import dns from "dns"
import ipaddr from "ipaddr.js"
import { Web2ProofParser, DOMAIN_PROOF_PATH, type Web2Claim } from "./parsers"
import { WEB2_REQUEST_TIMEOUT_MS } from "./boundedFetch"
import { SigningAlgorithm } from "@kynesyslabs/demosdk/types"
import { Config } from "@/config"
import log from "src/utilities/logger"

// Defined in ./parsers (the format choke point) and re-exported here so the
// existing import site (verifyWeb2Proof) keeps resolving it from ./web2/domain.
export { DOMAIN_PROOF_PATH }

/** Max bytes we read from a well-known file — the proof payload is tiny. */
const MAX_PROOF_BYTES = 4096
/** A host the caller names must resolve within this, or the fetch fails. */
const DNS_LOOKUP_DEADLINE_MS = 5_000

/** Non-public ranges tolerated only with the dev setting WEB2_INSECURE_TLS. */
const DEV_ALLOWED_RANGES = new Set(["loopback", "private", "uniqueLocal"])

/**
 * SSRF guard for the attacker-controlled proof URL.
 *
 * The proof URL is supplied by the caller, so without this a request could be
 * pointed at internal services or the cloud-metadata endpoint
 * (e.g. 169.254.169.254) and the response read back. We resolve every A/AAAA
 * record and reject non-public targets:
 *
 * - link-local (incl. metadata), multicast, broadcast, reserved and CGNAT are
 *   blocked in ALL environments;
 * - loopback / private / unique-local are blocked unless the node sets the
 *   dev setting WEB2_INSECURE_TLS (refused with PROD=true), so a node that
 *   only forgot PROD=true still cannot be pointed at its own network.
 *
 * @param allowLocal Permit loopback/private/unique-local.
 */
async function resolveAndValidateHost(
    hostname: string,
    allowLocal: boolean,
    lookupDeadlineMs = DNS_LOOKUP_DEADLINE_MS,
): Promise<{ address: string; family: number }> {
    let resolved: { address: string; family: number }[]
    let deadline: ReturnType<typeof setTimeout> | undefined
    try {
        resolved = await Promise.race([
            dns.promises.lookup(hostname, { all: true }),
            new Promise<never>((_, reject) => {
                deadline = setTimeout(() => reject(new Error("lookup deadline")), lookupDeadlineMs)
            }),
        ])
    } catch {
        throw new Error(`Could not resolve host: ${hostname}`)
    } finally {
        clearTimeout(deadline)
    }
    if (resolved.length === 0) {
        throw new Error(`Could not resolve host: ${hostname}`)
    }

    for (const { address } of resolved) {
        let addr = ipaddr.parse(address)
        // Classify the embedded v4 for IPv4-mapped IPv6 (::ffff:a.b.c.d).
        if (
            addr.kind() === "ipv6" &&
            (addr as ipaddr.IPv6).isIPv4MappedAddress()
        ) {
            addr = (addr as ipaddr.IPv6).toIPv4Address()
        }
        const range = addr.range()
        if (range === "unicast") continue
        if (allowLocal && DEV_ALLOWED_RANGES.has(range)) continue
        throw new Error(
            `Refusing to fetch from non-public address: ${hostname} (${address}, ${range})`,
        )
    }

    // Return the first validated address so the caller can pin the socket to it
    // (prevents DNS-rebinding between this check and connect time).
    return resolved[0]
}

/**
 * Fetch a domain ownership proof file over HTTPS.
 *
 * The TLS certificate, validated during the handshake, binds the response to
 * the requested hostname — so a successful fetch is itself proof that the
 * content was served from a host presenting a valid cert for that domain.
 *
 * Certificate validation and the SSRF public-address check are enforced
 * unless the node sets WEB2_INSECURE_TLS, a dev setting refused with
 * PROD=true, so local self-signed hosts (e.g. localhost) can be tested.
 *
 * @param url Full proof URL, e.g. https://example.com/.well-known/demos-cci.txt
 * @returns The trimmed file body and the verified hostname.
 */
export async function fetchDomainProof(
    url: string,
    deadlineMs = WEB2_REQUEST_TIMEOUT_MS,
): Promise<{ hostname: string; body: string; bytes: number }> {
    const parsed = new URL(url)
    if (parsed.protocol !== "https:") {
        throw new Error("Domain proof URL must use https")
    }

    const insecure = Config.getInstance().outbound.web2InsecureTls === true
    // The deadline covers the lookup too: the request gets only what is left.
    const started = Date.now()

    // SSRF guard: block internal / metadata targets. Loopback/private hosts are
    // permitted only with the dev setting, so local test servers stay reachable.
    const pinned = await resolveAndValidateHost(
        parsed.hostname,
        insecure,
        Math.min(DNS_LOOKUP_DEADLINE_MS, deadlineMs),
    )
    const remainingMs = deadlineMs - (Date.now() - started)
    if (remainingMs <= 0) throw new Error("Domain proof fetch deadline passed during the host lookup")

    // Pin the socket to the validated IP so DNS cannot rebind to an internal
    // address between the check above and connect time. The URL still carries
    // the original hostname, so the Host header and TLS SNI / cert validation
    // are unchanged; only the address the socket dials is forced.
    const agent = new https.Agent({
        rejectUnauthorized: !insecure,
        lookup: (
            _hostname: string,
            options: { all?: boolean },
            callback: (...args: any[]) => void,
        ) => {
            if (options && options.all) {
                callback(null, [
                    { address: pinned.address, family: pinned.family },
                ])
            } else {
                callback(null, pinned.address, pinned.family)
            }
        },
    } as https.AgentOptions)

    // axios' timeout restarts on every byte, so an origin that trickles its
    // reply holds the socket for as long as it likes: one deadline for the
    // whole fetch aborts it and closes the socket.
    const abort = new AbortController()
    const deadline = setTimeout(() => abort.abort(), remainingMs)
    let response: AxiosResponse<string>
    try {
        response = await axios.get<string>(url, {
            signal: abort.signal,
            httpsAgent: agent,
            responseType: "text",
            maxContentLength: MAX_PROOF_BYTES,
            maxRedirects: 0,
            timeout: 10_000,
            // The proof file is plain text; never follow it as JSON.
            transformResponse: r => r,
            headers: { Accept: "text/plain" },
        })
    } finally {
        clearTimeout(deadline)
        // One agent per fetch: close its sockets rather than wait for idle GC
        agent.destroy()
    }

    const raw = typeof response.data === "string" ? response.data : String(response.data)
    return { hostname: parsed.hostname, body: raw.trim(), bytes: Buffer.byteLength(raw) }
}

export class DomainProofParser extends Web2ProofParser {
    private static instance: DomainProofParser

    constructor() {
        super()
    }

    async readData(
        proofUrl: string,
        claim?: Web2Claim,
    ): Promise<{ message: string; type: SigningAlgorithm; signature: string }> {
        this.verifyProofFormat(proofUrl, "domain")

        // The same outbound budget getDomainProof and the web2 proxy draw on,
        // charged to the transaction's signer.
        const { Web2FetchLimiter, WEB2_FETCH_LIMITED, web2CallerForAddress } = await import(
            "@/features/web2/web2FetchLimiter"
        )
        // Under an identity admission the fetch ends at its deadline, so the
        // slot is not held after the transaction is refused for running late.
        const { admissionTimeLeftMs } = await import("@/libs/identity/admissionDeadline")
        const timeLeftMs = admissionTimeLeftMs()
        if (timeLeftMs !== undefined && timeLeftMs <= 0) {
            throw new Error("Domain proof fetch deadline passed before it started")
        }
        const { admissionCaller } = await import("@/libs/network/admissionCaller")
        const source = admissionCaller()
        const releaseSource = source
            ? Web2FetchLimiter.instance.acquireSourceShare(`${source.kind}:${source.id}`)
            : () => {}
        if (!releaseSource) {
            throw new Error(`${WEB2_FETCH_LIMITED}: this source already runs its share of web2 fetches`)
        }
        const admission = Web2FetchLimiter.instance.acquire(web2CallerForAddress(claim?.sender))
        if (!admission.lease) {
            releaseSource()
            throw new Error(`${WEB2_FETCH_LIMITED}: ${admission.refusal.message}`)
        }
        let body: string
        let bytes = 0
        try {
            ;({ body, bytes } = await fetchDomainProof(
                proofUrl,
                timeLeftMs === undefined ? WEB2_REQUEST_TIMEOUT_MS : Math.min(WEB2_REQUEST_TIMEOUT_MS, timeLeftMs),
            ))
        } catch (error) {
            const errorMsg =
                error instanceof Error ? error.message : String(error)
            // Full detail (resolved IP / range from the SSRF guard) stays in the
            // server log; the thrown message is static so verifyWeb2Proof cannot
            // leak internal network info back to the caller.
            log.error(
                `[DOMAIN] Failed to fetch proof for ${proofUrl}: ${errorMsg}`,
            )
            throw new Error("Failed to fetch domain proof")
        } finally {
            admission.lease.release(bytes)
            releaseSource()
        }

        const payload = this.parsePayload(body)
        if (!payload) {
            throw new Error("Invalid domain proof format")
        }

        return payload
    }

    static async getInstance() {
        if (!this.instance) {
            this.instance = new this()
        }
        return this.instance
    }
}
