import { TX_MAX_NESTING } from "src/libs/blockchain/validation/postgresStorable"

/**
 * JSON from the network is parsed only when its shape is one a protocol
 * message can have. JSON.parse runs on the main thread, which the node's RPC,
 * Omni server and consensus share, and its cost grows with the number of
 * arrays and objects a document opens: a 4 MiB body of `[[[...]]]` takes
 * hundreds of milliseconds where a 4 MiB string takes a few. Bounding nesting
 * depth and the containers per byte keeps every body near the cost of a flat
 * one; strings, numbers and other values are left unbounded, since honest
 * payloads carry byte arrays as long lists of numbers.
 */

/**
 * Deepest nesting a message may have: the deepest transaction admission
 * takes, plus room for the RPC, block and envelope objects that carry it.
 * A reply carrying a valid transaction must parse wherever it arrives, or a
 * block holding one could not be fetched. Parse cost is held by the
 * per-byte container bound below, not by depth.
 */
export const MAX_JSON_DEPTH = TX_MAX_NESTING + 16

/**
 * Bytes of document per array or object it may open. Transactions, blocks
 * and proofs open one per 100 bytes or more; even a list of number pairs
 * like `[1,2],` stays above this. At this density a 4 MiB document parses
 * in about 10 ms on Bun, against about 130 ms for 4 MiB of `[[[...]]]`.
 */
export const JSON_BYTES_PER_CONTAINER = 6

/**
 * Bytes of a client's request per array or object it may open. At six bytes
 * a 4 MiB body of `[0,0],` costs twice a body of bare numbers to parse (and
 * over 100 ms on a validator's CPU); at sixteen, it costs what the numbers
 * do. One request's transaction, call or storage data opens one per 100
 * bytes or more; only combined documents (merges, blocks) need the six.
 */
export const CLIENT_JSON_BYTES_PER_CONTAINER = 16

/**
 * Methods whose body combines many requests (a pool merge): only a proven
 * validator's call on one of these is parsed without the client bounds, and
 * only once its bytes are charged to that validator's merge budget. Its other
 * calls, consensus messages included (a hash, signatures, a lap of passes),
 * are one request each.
 */
export const BULK_PEER_METHODS: ReadonlySet<string> = new Set(["mempool"])

/** Containers any document may open, however short. */
export const MIN_JSON_CONTAINERS = 4096

/**
 * Bytes of document per object member it may hold when no tighter bound is
 * given. JSON.parse allocates for every member, so a flat body of short
 * members costs many times a body of long strings. The shortest member with
 * a name, `"a":0,`, takes six bytes; honest documents spend more per member.
 */
export const JSON_BYTES_PER_MEMBER = 6

/** Object members any document may hold, however short. */
export const MIN_JSON_MEMBERS = 4096

/**
 * Distinct member names one client request (a transaction, a call) may use.
 * Storage data, the largest free-form part of a transaction, is at most
 * 1 MiB and could carry about 150k names; a request past this one is refused
 * at intake as a policy, not judged invalid, so blocks and merges, which
 * combine many requests, are parsed without it. At this bound a body parses
 * in about 20 ms on Bun, against about 600 ms for 4 MiB of distinct names.
 */
export const CLIENT_JSON_MAX_KEY_NAMES = 65536

/**
 * Members one object of a client request may hold. JSON.parse builds each
 * object member by member, and repeated names cost it as much as new ones
 * past the name bound; storage data maps stay far below this.
 */
export const CLIENT_JSON_MAX_MEMBERS_PER_OBJECT = 65536

/**
 * Members all the objects of one client request may hold together. The
 * largest request, 1 MiB of storage data, holds at most about 175k even at
 * six bytes per member.
 */
export const CLIENT_JSON_MAX_MEMBERS = 4 * CLIENT_JSON_MAX_MEMBERS_PER_OBJECT

/** The bounds a client's request body is parsed under. */
export const CLIENT_JSON_LIMITS: Readonly<JsonLimits> = Object.freeze({
    bytesPerContainer: CLIENT_JSON_BYTES_PER_CONTAINER,
    maxKeyNames: CLIENT_JSON_MAX_KEY_NAMES,
    maxMembers: CLIENT_JSON_MAX_MEMBERS,
    maxMembersPerObject: CLIENT_JSON_MAX_MEMBERS_PER_OBJECT,
})

/** JSON whose shape the bounds refuse; a SyntaxError, as malformed JSON is. */
export class JsonShapeError extends SyntaxError {
    constructor(reason: string) {
        super(`JSON refused before parsing: ${reason}`)
        this.name = "JsonShapeError"
    }
}

export interface JsonLimits {
    maxDepth?: number
    maxContainers?: number
    /** When maxContainers is absent: bytes per container (JSON_BYTES_PER_CONTAINER by default). */
    bytesPerContainer?: number
    /**
     * Distinct member names a document may use, array indices ("0", "1"...)
     * not counted. JSON.parse pays most for names it has not seen in the
     * document: 8 MiB of `{"a1":0,"a2":0,...}` takes 150-300 ms on Bun,
     * against 15 ms for the same bytes reusing a few names. Unbounded when
     * absent: data users write (storage fields) may carry any names, so a
     * document combining many transactions (a block, a merge) has no bound
     * here; one request does (CLIENT_JSON_LIMITS).
     */
    maxKeyNames?: number
    /**
     * Names already counted against maxKeyNames, for a message made of
     * several JSON documents that share one bound.
     */
    seenNames?: Set<string>
    /**
     * Object members the document may hold, repeated names included. When
     * absent, one per JSON_BYTES_PER_MEMBER bytes (at least MIN_JSON_MEMBERS).
     */
    maxMembers?: number
    /**
     * Members already counted against maxMembers, for a message made of
     * several JSON documents that share one bound.
     */
    seenMembers?: { count: number }
    /** Members any one object may hold, repeated names included. */
    maxMembersPerObject?: number
}

const INDEX_NAME = /^(?:0|[1-9][0-9]{0,9})$/
// Array indices stop at 2^32 - 2; a larger ten-digit name is a new string
// property like any other name.
const MAX_ARRAY_INDEX = 4_294_967_294

/** Whether `name` is an array index, which the engine keeps out of shapes. */
function isIndexName(name: string): boolean {
    return INDEX_NAME.test(name) && (name.length < 10 || Number(name) <= MAX_ARRAY_INDEX)
}
const COLON = 58

const QUOTE = 34
const BACKSLASH = 92
const OPEN_ARRAY = 91
const OPEN_OBJECT = 123
const CLOSE_ARRAY = 93
const CLOSE_OBJECT = 125
const COMMA = 44

/**
 * Why `text` is refused before parsing, or null when its nesting and
 * container count are within the bounds. One pass that skips each string's
 * content with a native search and stops at the first bound crossed, so a
 * refused document costs almost nothing and an accepted one a small part of
 * its parse. It does not validate JSON: JSON.parse still does.
 */
export function jsonShapeProblem(text: string, limits?: JsonLimits): string | null {
    const maxDepth = limits?.maxDepth ?? MAX_JSON_DEPTH
    const maxContainers = limits?.maxContainers ?? Math.max(
        MIN_JSON_CONTAINERS,
        Math.floor(text.length / (limits?.bytesPerContainer ?? JSON_BYTES_PER_CONTAINER)),
    )
    const maxKeyNames = limits?.maxKeyNames
    const names = maxKeyNames === undefined ? null : (limits?.seenNames ?? new Set<string>())
    const maxMembers = limits?.maxMembers ?? Math.max(
        MIN_JSON_MEMBERS,
        Math.floor(text.length / JSON_BYTES_PER_MEMBER),
    )
    const maxPerObject = limits?.maxMembersPerObject
    const seen = limits?.seenMembers ?? { count: 0 }
    // Members of each open object, innermost last; arrays hold -1.
    const open: number[] = []
    let depth = 0
    let containers = 0
    for (let i = 0; i < text.length; i++) {
        const c = text.charCodeAt(i)
        if (c === QUOTE) {
            const end = closingQuote(text, i)
            // JSON.parse reports the unterminated string
            if (end < 0) return null
            if (isMemberName(text, end)) {
                if (++seen.count > maxMembers) {
                    return `more than ${maxMembers} object members`
                }
                const top = open.length - 1
                if (maxPerObject !== undefined && top >= 0 && open[top] >= 0 && ++open[top] > maxPerObject) {
                    return `an object with more than ${maxPerObject} members`
                }
                if (names !== null) {
                    // Raw spelling: two escapes of one name count twice,
                    // which only refuses sooner.
                    const name = text.slice(i + 1, end)
                    if (!isIndexName(name) && names.add(name).size > maxKeyNames!) {
                        return `more than ${maxKeyNames} distinct member names`
                    }
                }
            }
            i = end
        } else if (c === OPEN_ARRAY || c === OPEN_OBJECT) {
            if (++depth > maxDepth) {
                return `nested deeper than ${maxDepth}`
            }
            if (++containers > maxContainers) {
                return `more than ${maxContainers} arrays and objects`
            }
            open.push(c === OPEN_OBJECT ? 0 : -1)
        } else if (c === CLOSE_ARRAY || c === CLOSE_OBJECT) {
            depth--
            open.pop()
        }
    }
    return null
}

/** Whether the string that ends at `close` is followed by a colon. */
function isMemberName(text: string, close: number): boolean {
    for (let at = close + 1; at < text.length; at++) {
        const c = text.charCodeAt(at)
        if (c === COLON) return true
        if (c !== 32 && c !== 9 && c !== 10 && c !== 13) return false
    }
    return false
}

/** The index of the quote that ends the string opened at `open`, or -1. */
function closingQuote(text: string, open: number): number {
    let at = open
    for (;;) {
        at = text.indexOf('"', at + 1)
        if (at < 0) return -1
        let backslashes = 0
        while (text.charCodeAt(at - 1 - backslashes) === BACKSLASH) backslashes++
        if (backslashes % 2 === 0) return at
    }
}

/**
 * Whether JSON.parse would give the string `expected` as the `key` member of
 * the object `text` holds: the last such member, as JSON.parse keeps, with
 * escapes decoded. One pass that skips string contents and nested values, so
 * a body can be refused for its method before it is parsed. It does not
 * validate JSON: JSON.parse still does.
 */
export function topLevelMemberIs(text: string, key: string, expected: string): boolean {
    let depth = 0
    let topIsObject = false
    let atKey = false
    let inMember = false
    let matches = false
    for (let i = 0; i < text.length; i++) {
        const c = text.charCodeAt(i)
        if (c === QUOTE) {
            const end = closingQuote(text, i)
            if (end < 0) return false
            if (depth === 1 && atKey) {
                inMember = jsonStringIs(text, i, end, key)
                if (inMember) matches = false
            } else if (depth === 1 && inMember) {
                matches = jsonStringIs(text, i, end, expected)
                inMember = false
            }
            atKey = false
            i = end
        } else if (c === OPEN_ARRAY || c === OPEN_OBJECT) {
            if (depth === 1) inMember = false
            if (++depth === 1) {
                topIsObject = c === OPEN_OBJECT
                atKey = topIsObject
            }
        } else if (c === CLOSE_ARRAY || c === CLOSE_OBJECT) {
            depth--
        } else if (c === COMMA && depth === 1) {
            atKey = topIsObject
            inMember = false
        }
    }
    return matches
}

/** The UTF-16 unit each one-letter JSON escape stands for, by that letter. */
const ESCAPED: Record<number, number> = { 34: 34, 47: 47, 92: 92, 98: 8, 102: 12, 110: 10, 114: 13, 116: 9 }
const LETTER_U = 117

/**
 * Whether the JSON string from `open` to `close` (its quotes) decodes to
 * `expected`. Decodes escapes as it compares and stops at the first unit
 * that differs, so a document of many keys costs one pass.
 */
function jsonStringIs(text: string, open: number, close: number, expected: string): boolean {
    let at = open + 1
    for (let k = 0; k < expected.length; k++) {
        if (at >= close) return false
        let unit = text.charCodeAt(at)
        if (unit !== BACKSLASH) {
            at++
        } else if (text.charCodeAt(at + 1) === LETTER_U) {
            unit = Number.parseInt(text.slice(at + 2, at + 6), 16)
            at += 6
        } else {
            unit = ESCAPED[text.charCodeAt(at + 1)]
            at += 2
        }
        if (unit !== expected.charCodeAt(k)) return false
    }
    return at === close
}

/** JSON.parse for network input: throws JsonShapeError past the bounds. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function parseBoundedJson<T = any>(text: string, limits?: JsonLimits): T {
    const problem = jsonShapeProblem(text, limits)
    if (problem !== null) throw new JsonShapeError(problem)
    return JSON.parse(text) as T
}
