import { uint8ArrayToHex } from "@kynesyslabs/demosdk/encryption"
import type { RPCResponse } from "@kynesyslabs/demosdk/types"
import TxValidatorPool from "@/libs/blockchain/validation/txValidatorPool"
import { verifiedSignersOf } from "@/libs/blockchain/validation/verifyBlock"
import { assertSigningAllowed } from "src/libs/identity/signingRecord"
import { getErrorMessage } from "@/utilities/errorMessage"
import type Peer from "src/libs/peer/Peer"
import { getSharedState } from "src/utilities/sharedState"
import log from "src/utilities/logger"
import { isSignatureMap } from "../commitLock/votes"
import { quorumThreshold } from "../quorum"

/**
 * Under `secretaryPassOver` an attempt's target is the first member of the
 * bound committee (in order) a quorum of it has not signed as passed over at
 * the height in the lap; a lap ends once all are. A member whose attempt
 * ended without the block signs its target and exchanges with those it drew.
 */

export const PASS_OVER_DOMAIN = "demos-passover"
// The next draw waits for the exchange's first call (DEFAULT_RPC_TIMEOUT_MS)
// and longCall's pause before a retry; a retry's answer counts a draw later.
export const PASS_OVER_WAIT_MS = 3_500

/** The message a pass-over statement signs. */
export function passOverMessage(
    height: number,
    seed: string,
    lap: number,
    secretary: string,
): string {
    return `${PASS_OVER_DOMAIN}:${height}:${seed}:${lap}:${secretary}`
}

/** Statements by `lap:secretary`, then by signer. */
export type PassOverStatements = Record<string, Record<string, string>>

/** The statements of one height, drawn from one parent: the last one opened. */
let held: {
    height: number
    seed: string
    committee: string[]
    statements: Map<string, Record<string, string>>
    exchange?: { lap: number; secretary: string; settled: boolean }
} | null = null

/** Opens the record of `height`; another height or parent seed starts empty. */
export function openPassOver(
    height: number,
    seed: string,
    committee: string[],
): void {
    if (held?.height === height && held.seed === seed) return
    held = { height, seed, committee: [...committee], statements: new Map() }
}

/** Members a block's quorum signed as passed over at `height` in `lap`, held or in `map`. */
export function passedOverAt(
    height: number,
    lap: number,
    map?: PassOverStatements,
): Set<string> {
    const passed = new Set<string>()
    if (held?.height !== height) return passed
    const quorum = quorumThreshold(getSharedState.shardSize)
    for (const secretary of held.committee) {
        const key = `${lap}:${secretary}`
        const signers = map ? map[key] : held.statements.get(key)
        if (isSignatureMap(signers) && Object.keys(signers).length >= quorum) passed.add(secretary)
    }
    return passed
}

// The first lap with fewer than `min` passed over, from 0, or for `map` from its
// lowest `<lap>:<member>` key's lap up to our open lap (we hold none above it).
function openLap(height: number, min = 1, map?: PassOverStatements): number {
    let lap = 0
    for (let l = map ? openLap(height) : -1; l >= 0; l--) {
        if (held.committee.some(member => `${l}:${member}` in map)) lap = l
    }
    while (passedOverAt(height, lap, map).size >= min) lap++
    return lap
}

function record(lap: number, secretary: string, signer: string, sig: string) {
    const key = `${lap}:${secretary}`
    const signers = held.statements.get(key) ?? {}
    if (!(signer in signers)) signers[signer] = sig
    held.statements.set(key, signers)
}

/** Every statement held at `height`, or those in laps `from` and `from + 1`. */
export function heldPassOver(height: number, from = -1): PassOverStatements {
    const out: PassOverStatements = {}
    if (held?.height !== height) return out
    for (const [key, signers] of held.statements) {
        const lap = parseInt(key) - from
        if (from < 0 || lap === 0 || lap === 1) out[key] = { ...signers }
    }
    return out
}

/**
 * Takes in the statements of `incoming` that committee members signed over
 * this height, parent seed, lap and member, lowest lap first, in laps up to
 * the open one as it reads; higher laps come on later exchanges.
 */
export async function admitPassOver(
    height: number,
    incoming: unknown,
): Promise<void> {
    const current = held
    if (current?.height !== height) return
    const { seed, committee } = current
    const statements = incoming as PassOverStatements | null
    // Reads `<lap>:<member>` keys only, in lap order, up to the open lap and the
    // next. The open lap only grows as we record: counted again only past it.
    for (let lap = 0, open = openLap(height), last = open + 1; lap <= last; lap++) {
        if (lap > open && lap > (open = openLap(height))) return
        for (const secretary of committee) {
            const key = `${lap}:${secretary}`
            const signatures = statements?.[key]
            if (!isSignatureMap(signatures)) continue
            if (Object.keys(signatures).length > committee.length) continue
            // A signer already recorded here is not checked again.
            const recorded = current.statements.get(key) ?? {}
            const fresh = Object.fromEntries(
                Object.entries(signatures).filter(([s]) => !(s in recorded)),
            )
            if (Object.keys(fresh).length === 0) continue
            const signers = await verifiedSignersOf(
                passOverMessage(height, seed, lap, secretary),
                fresh,
                new Set(committee),
            )
            if (held !== current) return
            for (const s of signers) record(lap, secretary, s, fresh[s])
            // Members relay only verified statements: stop at one that fails.
            if (signers.size < Object.keys(fresh).length) return
        }
    }
}

// Signs that target `secretary` in `lap` is passed over at `height`, checking
// before and after the sign that this key may sign; exchanges with `members`.
export async function passOverAndExchange(
    height: number,
    lap: number,
    secretary: string,
    members: Peer[],
): Promise<void> {
    const current = held
    if (current?.height !== height) return
    current.exchange = { lap, secretary, settled: false }
    const exchange = current.exchange
    // Settled however it ends, so the next draw waits only for the quorum.
    try {
        assertSigningAllowed(getSharedState.identityFile)
        const signed = await TxValidatorPool.getInstance().sign(
            getSharedState.signingAlgorithm,
            new TextEncoder().encode(
                passOverMessage(height, current.seed, lap, secretary),
            ),
            "consensus",
        )
        assertSigningAllowed(getSharedState.identityFile)
        if (held !== current) return
        const self = getSharedState.publicKeyHex
        record(lap, secretary, self, uint8ArrayToHex(signed.signature))
        // Two laps at any lap: our draw lap and the one before it.
        const n = current.committee.length
        const sent = heldPassOver(height, Math.max(0, openLap(height, n) - 1))
        const request = {
            method: "consensus_routine",
            params: [{ method: "passOver", params: [height, sent] }],
        }
        // An answer's two laps: a key per member, each with a signer and its
        // signature per member (66 + 130 hex, 202 quoted) < 256 bytes apiece.
        const maxResponseBytes = 2 * n * (n + 1) * 256
        await Promise.all(
            members
                .filter(member => member.identity !== self)
                .map(async member => {
                    try {
                        const response = await member.longCall(request, true, {
                            allowedCodes: [400],
                            retries: 2,
                            sleepTime: 500,
                            protocol: "http",
                            maxResponseBytes,
                            offlineOnTimeout: false,
                        })
                        if (response.result !== 200) return
                        const extra = response.extra as { statements?: unknown } | null
                        await admitPassOver(height, extra?.statements)
                    } catch (e) {
                        log.warning(
                            `[passOver] Exchange with ${member.identity} at block ${height} failed: ${getErrorMessage(e)}`,
                        )
                    }
                }),
        )
    } finally {
        exchange.settled = true
    }
}

// Waits up to PASS_OVER_WAIT_MS for the last exchange at `height` to settle and a quorum (late ones count) to pass over its target.
export async function awaitPassOver(height: number): Promise<void> {
    const exchange = held?.height === height ? held.exchange : undefined
    if (!exchange) return
    const deadline = performance.now() + PASS_OVER_WAIT_MS
    const { lap, secretary } = exchange
    while (performance.now() < deadline) {
        if (exchange.settled && passedOverAt(height, lap).has(secretary)) return
        await new Promise(resolve => setTimeout(resolve, 50))
    }
}

// A member's statements: take in what verifies. Answer with ours in its draw
// lap (counted unverified in its map) and the next: what it can take in.
export async function managePassOver(
    sender: string,
    params: unknown,
): Promise<RPCResponse> {
    const [height, statements] = Array.isArray(params) ? params : []
    if (!held || held.height !== height || !held.committee.includes(sender)) {
        return {
            result: 400,
            response: "No draw at that height with the sender in its committee",
            require_reply: false,
            extra: null,
        }
    }
    const from = openLap(height, held.committee.length, Object(statements))
    await admitPassOver(height, statements)
    return {
        result: 200,
        response: "Pass-over statements taken",
        require_reply: false,
        extra: { statements: heldPassOver(height, from) },
    }
}

// eslint-disable-next-line @typescript-eslint/naming-convention
export function __resetPassOver(): void {
    held = null
}
