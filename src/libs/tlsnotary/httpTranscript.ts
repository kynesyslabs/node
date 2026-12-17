/**
 * HTTP/1.1 parsing over a TLSNotary transcript, reading authenticated bytes
 * only. The verifier zeroes every byte outside the authed ranges, but a zero
 * stands for an unknown byte of the real transcript, not for a zero; so no
 * structure (line ends, names, framing, body) may be taken from such a byte.
 *
 * Pure and deterministic: a verdict here is part of the consensus verdict on
 * an identity link. Refusal texts are for logs only.
 */

type Ranges = readonly (readonly [number, number])[]

export interface AuthedBytes {
    bytes: Uint8Array
    authed: Ranges
}

export interface HeaderLine {
    /** Lowercased header name. */
    name: string
    /** The value, when every byte of it is authenticated; else null. */
    value: string | null
    /** Whether the value is revealed (a value is revealed whole or not at all). */
    valueRevealed: boolean
}

export interface ParsedRequest {
    method: string
    target: string
    version: string
    headers: HeaderLine[]
    /**
     * Whether the server answers this request alone: its head hides no
     * byte, or it reveals `Connection: close` before its first hidden byte.
     * A hidden value could otherwise end it and carry a second request.
     */
    answeredAlone: boolean
}

export interface ParsedResponse {
    status: number
    /** Headers of the interim 1xx responses before the final one, in order. */
    interim: HeaderLine[][]
    headers: HeaderLine[]
    /** The decoded body (framing removed), every byte authenticated. */
    body: Uint8Array
}

export type Parsed<T> = { ok: true; value: T } | { ok: false; reason: string }

/**
 * Transcript rules that depend on the height judged. With `singleExchange`
 * (txShapeBinding) a hidden span can only be a header value: every header
 * line reveals its name, colon and line end, a response hides only
 * Set-Cookie values, and a response without framing must reveal
 * `Connection: close`. A whole hidden line could hold the rest of one
 * request and a second one, answered by a second response read as this one.
 */
export interface TranscriptRules {
    singleExchange?: boolean
    /**
     * Under singleExchange: the request is answered alone (see
     * ParsedRequest.answeredAlone); unset counts as not. When it is not, a
     * response may hide a value only behind a revealed Content-Length longer
     * than what it hides: a hidden Set-Cookie value could hold the end of one
     * response and the head of the next.
     */
    requestAnsweredAlone?: boolean
    /**
     * Under singleExchange, for a request not answered alone: the method of
     * the request the response answers. A response to HEAD has no body, so
     * its Content-Length bounds nothing; unset counts as such a method.
     */
    requestMethod?: string
}

/** Response headers whose value may stay hidden under singleExchange. */
const HIDDEN_RESPONSE_VALUES = new Set(["set-cookie"])

/** Which header values may stay hidden: any (null) or only the listed. */
type HiddenValues = ReadonlySet<string> | null

const fail = <T>(reason: string): Parsed<T> => ({ ok: false, reason })

const CR = 0x0d
const LF = 0x0a
const COLON = 0x3a
const SP = 0x20
const HTAB = 0x09

/** At most this many header lines; real API responses carry about thirty. */
const MAX_HEADER_LINES = 128

/** At most this many interim 1xx responses before the final one. */
const MAX_INTERIM_RESPONSES = 8

const TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/

function maskOf({ bytes, authed }: AuthedBytes): Uint8Array {
    const mask = new Uint8Array(bytes.length)
    for (const [start, end] of authed) mask.fill(1, start, end)
    return mask
}

const allAuthed = (mask: Uint8Array, start: number, end: number): boolean => {
    for (let i = start; i < end; i++) if (!mask[i]) return false
    return true
}

const anyAuthed = (mask: Uint8Array, start: number, end: number): boolean => {
    for (let i = start; i < end; i++) if (mask[i]) return true
    return false
}

/** Index of the first authenticated CRLF CRLF at or after `from`, else -1. */
function headEnd(bytes: Uint8Array, mask: Uint8Array, from = 0): number {
    for (let i = from; i + 3 < bytes.length; i++) {
        if (
            bytes[i] === CR &&
            bytes[i + 1] === LF &&
            bytes[i + 2] === CR &&
            bytes[i + 3] === LF &&
            allAuthed(mask, i, i + 4)
        ) {
            return i
        }
    }
    return -1
}

/** [start, end) of each line of [from, to), split at authenticated CRLFs. */
function linesOf(bytes: Uint8Array, mask: Uint8Array, from: number, to: number): [number, number][] {
    const lines: [number, number][] = []
    let start = from
    for (let i = from; i + 1 < to; i++) {
        if (bytes[i] === CR && bytes[i + 1] === LF && mask[i] && mask[i + 1]) {
            lines.push([start, i])
            start = i + 2
            i++
        }
    }
    lines.push([start, to])
    return lines
}

const latin1 = (bytes: Uint8Array, start: number, end: number): string =>
    Buffer.from(bytes.subarray(start, end)).toString("latin1")

/**
 * Header lines of [from, to). A line is either a header whose name and colon
 * are authenticated and whose value is revealed whole or not at all, or a
 * line with no authenticated byte (a hidden header). Anything else is
 * refused: whatever it reveals could be the value of a credential header.
 */
function headersOf(
    bytes: Uint8Array,
    mask: Uint8Array,
    from: number,
    to: number,
    rules: TranscriptRules = {},
    hiddenValues: HiddenValues = null,
): Parsed<HeaderLine[]> {
    if (from >= to) return { ok: true, value: [] }
    const lines = linesOf(bytes, mask, from, to)
    if (lines.length > MAX_HEADER_LINES) return fail("too many header lines")
    const headers: HeaderLine[] = []
    for (const [start, end] of lines) {
        if (!anyAuthed(mask, start, end)) {
            if (rules.singleExchange) return fail("a header line is hidden whole")
            continue
        }
        let colon = -1
        for (let i = start; i < end; i++) {
            if (!mask[i]) break
            if (bytes[i] === COLON) {
                colon = i
                break
            }
        }
        if (colon <= start) {
            return fail("a header line reveals bytes but hides its name")
        }
        const name = latin1(bytes, start, colon)
        if (!TOKEN.test(name)) return fail(`malformed header name ${JSON.stringify(name)}`)
        let v = colon + 1
        while (v < end && mask[v] && (bytes[v] === SP || bytes[v] === HTAB)) v++
        let vEnd = end
        while (vEnd > v && mask[vEnd - 1] && (bytes[vEnd - 1] === SP || bytes[vEnd - 1] === HTAB)) vEnd--
        const full = allAuthed(mask, v, vEnd)
        const revealed = anyAuthed(mask, v, vEnd)
        // A hidden span inside a value may hold a line end and the name of
        // another header, so bytes revealed after it could be a credential
        // read as part of this header.
        if (revealed && !full) return fail(`the ${name.toLowerCase()} header value is partly revealed`)
        if (rules.singleExchange && !full && hiddenValues && !hiddenValues.has(name.toLowerCase())) {
            return fail(`the ${name.toLowerCase()} header value is hidden`)
        }
        headers.push({
            name: name.toLowerCase(),
            value: full ? latin1(bytes, v, vEnd) : null,
            valueRevealed: revealed,
        })
    }
    return { ok: true, value: headers }
}

/**
 * The single request the sent transcript holds: an authenticated request
 * line, its headers, and nothing after the blank line (an identity request
 * is a GET without a body, and a second request would be answered by a
 * second response the rules do not read). With `allowBody` the request may
 * carry one body framed by a revealed Content-Length that ends the
 * transcript: the body itself may stay hidden, since the server reads
 * exactly that many bytes and a second request could only follow it.
 */
export function parseAuthedRequest(
    sent: AuthedBytes,
    options: { allowBody?: boolean } & TranscriptRules = {},
): Parsed<ParsedRequest> {
    const { bytes } = sent
    const mask = maskOf(sent)
    const end = headEnd(bytes, mask)
    if (end < 0) return fail("request has no authenticated end of headers")
    const bodyStart = end + 4
    if (!options.allowBody && bodyStart !== bytes.length) {
        return fail("sent transcript holds more than one bodiless request")
    }
    const [first, ...rest] = linesOf(bytes, mask, 0, end)
    if (!allAuthed(mask, first[0], first[1])) {
        return fail("request line is not fully revealed")
    }
    const parts = latin1(bytes, first[0], first[1]).split(" ")
    if (parts.length !== 3 || !TOKEN.test(parts[0]) || parts[1].length === 0) {
        return fail("malformed request line")
    }
    const [method, target, version] = parts
    if (version !== "HTTP/1.1") return fail(`request is ${version}, not HTTP/1.1`)
    const headers = rest.length === 0 ? { ok: true as const, value: [] } : headersOf(bytes, mask, rest[0][0], end, options)
    if (headers.ok === false) return fail(headers.reason)
    if (options.allowBody) {
        const framing = requestBodyLength(headers.value)
        if (framing.ok === false) return fail(framing.reason)
        if (bodyStart + framing.value !== bytes.length) {
            return fail("request body does not end the sent transcript at its Content-Length")
        }
        // A wholly hidden line could be a Transfer-Encoding the server frames
        // the body by instead, turning its tail into a second request.
        if (framing.value > 0 && headers.value.length !== rest.length) {
            return fail("a request with a body hides a whole header line")
        }
    }
    const answeredAlone = closedBeforeHidden(bytes, mask, rest, bodyStart)
    return { ok: true, value: { method, target, version, headers: headers.value, answeredAlone } }
}

/**
 * Whether [0, headEnd) hides no byte, or its first Connection header line
 * reads exactly `close` and, line end included, comes before its first
 * hidden byte, with no bare CR or LF before it. Such a line is this
 * request's: no line end can come before it unrevealed. The server then
 * closes after its response and reads no other request.
 */
function closedBeforeHidden(bytes: Uint8Array, mask: Uint8Array, lines: [number, number][], headEnd: number): boolean {
    const firstHidden = mask.subarray(0, headEnd).indexOf(0)
    if (firstHidden < 0) return true
    for (const [start, end] of lines) {
        if (end + 2 > firstHidden) return false
        // A lenient server splits at a bare CR or LF: this line could then
        // end the request.
        if (bytes.subarray(start, end).some(b => b === CR || b === LF)) return false
        const line = /^connection:[ \t]*(.*?)[ \t]*$/i.exec(latin1(bytes, start, end))
        // The first Connection line decides, as servers that read only it do.
        if (line) return line[1].toLowerCase() === "close"
    }
    return false
}

// Only Content-Length framing: a hidden chunked body could hide where it
// ends, and with it the start of a second request.
function requestBodyLength(headers: HeaderLine[]): Parsed<number> {
    if (headers.some(h => h.name === "transfer-encoding")) {
        return fail("request body is not framed by Content-Length")
    }
    const lengths = headers.filter(h => h.name === "content-length")
    if (lengths.length === 0) return { ok: true, value: 0 }
    if (lengths.length > 1) return fail("content-length header repeated")
    const value = lengths[0].value
    if (value === null) return fail("request content-length is not revealed")
    if (!/^[0-9]{1,9}$/.test(value)) return fail("malformed request content-length")
    return { ok: true, value: Number(value) }
}

/** The one header named `name`, or a refusal when it is missing or repeated. */
export function singleHeader(headers: HeaderLine[], name: string): Parsed<HeaderLine> {
    const found = headers.filter(h => h.name === name)
    if (found.length === 0) return fail(`no revealed ${name} header`)
    if (found.length > 1) return fail(`${name} header repeated`)
    return { ok: true, value: found[0] }
}

function decodeChunked(
    bytes: Uint8Array,
    mask: Uint8Array,
    from: number,
    dataMayBeHidden = false,
): Parsed<Uint8Array> {
    const parts: Uint8Array[] = []
    let total = 0
    let at = from
    for (;;) {
        let lineEnd = -1
        for (let i = at; i + 1 < bytes.length; i++) {
            if (bytes[i] === CR && bytes[i + 1] === LF) {
                lineEnd = i
                break
            }
        }
        if (lineEnd < 0 || !allAuthed(mask, at, lineEnd + 2)) {
            return fail("chunk size line is missing or not revealed")
        }
        // Chunk extensions are legal but no API the rules read sends them.
        const sizeText = latin1(bytes, at, lineEnd)
        if (!/^[0-9a-fA-F]{1,8}$/.test(sizeText)) return fail("malformed chunk size")
        const size = parseInt(sizeText, 16)
        at = lineEnd + 2
        if (size === 0) {
            // No trailers: the terminating CRLF must end the transcript.
            if (at + 2 !== bytes.length || bytes[at] !== CR || bytes[at + 1] !== LF || !allAuthed(mask, at, at + 2)) {
                return fail("chunked body does not end the transcript")
            }
            break
        }
        if (at + size + 2 > bytes.length) return fail("chunk runs past the transcript")
        if (!allAuthed(mask, dataMayBeHidden ? at + size : at, at + size + 2)) {
            return fail("chunk is not fully revealed")
        }
        if (bytes[at + size] !== CR || bytes[at + size + 1] !== LF) return fail("chunk is not CRLF-terminated")
        parts.push(bytes.subarray(at, at + size))
        total += size
        at += size + 2
    }
    const body = new Uint8Array(total)
    let o = 0
    for (const p of parts) {
        body.set(p, o)
        o += p.length
    }
    return { ok: true, value: body }
}

interface ResponseHead {
    status: number
    headers: HeaderLine[]
    /** Index of the first byte after the blank line. */
    next: number
}

function responseHeadAt(
    bytes: Uint8Array,
    mask: Uint8Array,
    at: number,
    rules: TranscriptRules,
): Parsed<ResponseHead> {
    const end = headEnd(bytes, mask, at)
    if (end < 0) return fail("response has no authenticated end of headers")
    const [first, ...rest] = linesOf(bytes, mask, at, end)
    if (!allAuthed(mask, first[0], first[1])) {
        return fail("status line is not fully revealed")
    }
    const status = /^HTTP\/1\.1 ([1-5][0-9]{2})(?: .*)?$/.exec(latin1(bytes, first[0], first[1]))
    if (!status) return fail("malformed status line")
    const headers =
        rest.length === 0
            ? { ok: true as const, value: [] }
            : headersOf(bytes, mask, rest[0][0], end, rules, HIDDEN_RESPONSE_VALUES)
    if (headers.ok === false) return fail(headers.reason)
    if (rules.singleExchange && rules.requestAnsweredAlone !== true) {
        const hidden = hiddenNotBehindLength(bytes, mask, Number(status[1]), rules.requestMethod, rest, at, end + 4)
        if (hidden) return fail(hidden)
    }
    return { ok: true, value: { status: Number(status[1]), headers: headers.value, next: end + 4 } }
}

/**
 * Why a response to a request not answered alone may not hide what it
 * hides, or null. A hidden value must come after this response's revealed
 * Content-Length (which responseEnd then holds to end the transcript), and
 * the response must hide fewer bytes than that length: a span joining this
 * response to a second one would hold this whole body, so the second
 * response's own framing cannot hide inside it. A response without a body
 * (interim, 204, 304, or to HEAD or an unknown method) has none to bound a
 * hidden span by.
 */
function hiddenNotBehindLength(
    bytes: Uint8Array,
    mask: Uint8Array,
    status: number,
    requestMethod: string | undefined,
    lines: [number, number][],
    at: number,
    next: number,
): string | null {
    const head = mask.subarray(at, next)
    const firstHidden = head.indexOf(0)
    if (firstHidden < 0) return null
    const refusal =
        "a response hides a value outside its revealed Content-Length, and the request does not reveal Connection: close before its hidden bytes"
    const bodiless = status < 200 || status === 204 || status === 304
    if (bodiless || requestMethod === undefined || requestMethod.toUpperCase() === "HEAD") return refusal
    let hiddenBytes = 0
    for (const byte of head) if (!byte) hiddenBytes++
    for (const [start, end] of lines) {
        if (end + 2 > at + firstHidden) break
        const length = /^content-length:[ \t]*([0-9]{1,9})[ \t]*$/i.exec(latin1(bytes, start, end))
        if (length) return hiddenBytes < Number(length[1]) ? null : refusal
    }
    return refusal
}

function responseHeadsOf(
    bytes: Uint8Array,
    mask: Uint8Array,
    rules: TranscriptRules,
): Parsed<{ interim: HeaderLine[][]; final: ResponseHead }> {
    const interim: HeaderLine[][] = []
    let at = 0
    for (;;) {
        const head = responseHeadAt(bytes, mask, at, rules)
        if (head.ok === false) return fail(head.reason)
        if (head.value.status >= 200) return { ok: true, value: { interim, final: head.value } }
        // After a 101 the connection speaks another protocol: no final
        // HTTP response follows.
        if (head.value.status === 101) return fail("response switches protocols")
        if (interim.length === MAX_INTERIM_RESPONSES) return fail("too many interim responses")
        interim.push(head.value.headers)
        at = head.value.next
    }
}

/**
 * The status and header blocks of the response, under the same rules as
 * parseAuthedResponse, with the body free to stay hidden: a stored
 * presentation may reveal only part of it. The final response must still
 * be the only one and end the transcript, by revealed framing, so a
 * response the server sent to a request hidden inside the sent transcript
 * can never be read as part of this one. `requestMethod` is the method of
 * the request it answers (a HEAD response has no body).
 */
export function parseAuthedResponseHead(
    recv: AuthedBytes,
    requestMethod: string,
    rules: TranscriptRules = {},
): Parsed<{ status: number; interim: HeaderLine[][]; headers: HeaderLine[] }> {
    const { bytes } = recv
    const mask = maskOf(recv)
    const heads = responseHeadsOf(bytes, mask, { ...rules, requestMethod })
    if (heads.ok === false) return fail(heads.reason)
    const { interim, final } = heads.value
    const end = responseEnd(bytes, mask, final, requestMethod)
    if (end.ok === false) return fail(end.reason)
    return { ok: true, value: { status: final.status, interim, headers: final.headers } }
}

function responseEnd(
    bytes: Uint8Array,
    mask: Uint8Array,
    head: ResponseHead,
    requestMethod: string,
): Parsed<true> {
    const { status, headers, next } = head
    const te = headers.filter(h => h.name === "transfer-encoding")
    const cl = headers.filter(h => h.name === "content-length")
    if (te.length > 1 || cl.length > 1) return fail("framing header repeated")
    if (te.length === 1 && cl.length === 1) return fail("both Content-Length and Transfer-Encoding")
    if (requestMethod === "HEAD" || status === 204 || status === 304) {
        return next === bytes.length ? { ok: true, value: true } : fail("bytes follow a response without a body")
    }
    if (te.length === 1) {
        if (te[0].value === null || te[0].value.toLowerCase() !== "chunked") {
            return fail("unsupported Transfer-Encoding")
        }
        const walked = decodeChunked(bytes, mask, next, true)
        return walked.ok === false ? fail(walked.reason) : { ok: true, value: true }
    }
    if (cl.length === 1) {
        if (cl[0].value === null || !/^(0|[1-9][0-9]{0,8})$/.test(cl[0].value)) {
            return fail("Content-Length is not revealed or not a length")
        }
        if (next + Number(cl[0].value) !== bytes.length) return fail("Content-Length does not end the transcript")
        return { ok: true, value: true }
    }
    return closesConnection(headers)
}

// Read to the close: a hidden span could hold the real framing header, so
// the server must say in the open that it closed after this response.
function closesConnection(headers: HeaderLine[]): Parsed<true> {
    const connection = headers.filter(h => h.name === "connection")
    if (connection.length !== 1 || connection[0].value?.toLowerCase() !== "close") {
        return fail("response is not framed by a revealed Content-Length, chunked coding or Connection: close")
    }
    return { ok: true, value: true }
}

/**
 * The response the received transcript holds: any interim 1xx responses
 * (103 Early Hints), then the final one. Each interim block is read as a
 * header block, so its successor's headers are never taken for body bytes.
 * The final body is framed by Content-Length, by chunked transfer coding,
 * or, with neither, by the end of the connection (the notary saw the close,
 * so the transcript ends where the body does). Every byte the body takes
 * must be authenticated, and the body must end the transcript.
 */
export function parseAuthedResponse(recv: AuthedBytes, rules: TranscriptRules = {}): Parsed<ParsedResponse> {
    const { bytes } = recv
    const mask = maskOf(recv)
    const heads = responseHeadsOf(bytes, mask, rules)
    if (heads.ok === false) return fail(heads.reason)
    const { interim, final } = heads.value
    const { status, headers, next: bodyStart } = final

    const te = headers.filter(h => h.name === "transfer-encoding")
    const cl = headers.filter(h => h.name === "content-length")
    const ce = headers.filter(h => h.name === "content-encoding")
    if (te.length > 1 || cl.length > 1 || ce.length > 1) return fail("framing header repeated")
    if (te.length === 1 && cl.length === 1) return fail("both Content-Length and Transfer-Encoding")
    if (ce.length === 1 && (ce[0].value === null || ce[0].value.toLowerCase() !== "identity")) {
        return fail("response body is content-encoded")
    }

    let body: Uint8Array
    if (te.length === 1) {
        if (te[0].value === null || te[0].value.toLowerCase() !== "chunked") {
            return fail("unsupported Transfer-Encoding")
        }
        const decoded = decodeChunked(bytes, mask, bodyStart)
        if (decoded.ok === false) return fail(decoded.reason)
        body = decoded.value
    } else if (cl.length === 1) {
        if (cl[0].value === null || !/^(0|[1-9][0-9]{0,8})$/.test(cl[0].value)) {
            return fail("Content-Length is not revealed or not a length")
        }
        const length = Number(cl[0].value)
        if (bodyStart + length !== bytes.length) {
            return fail("Content-Length does not end the transcript")
        }
        if (!allAuthed(mask, bodyStart, bytes.length)) return fail("response body is not fully revealed")
        body = bytes.subarray(bodyStart)
    } else {
        if (rules.singleExchange) {
            const closed = closesConnection(headers)
            if (closed.ok === false) return fail(closed.reason)
        }
        if (!allAuthed(mask, bodyStart, bytes.length)) return fail("response body is not fully revealed")
        body = bytes.subarray(bodyStart)
    }
    return { ok: true, value: { status, interim, headers: headers, body } }
}
