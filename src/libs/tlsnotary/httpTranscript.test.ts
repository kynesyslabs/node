import { describe, expect, it } from "bun:test"
import { existsSync, readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import {
    parseAuthedRequest,
    parseAuthedResponse,
    parseAuthedResponseHead,
    singleHeader,
    type AuthedBytes,
} from "./httpTranscript"

/**
 * A transcript where `[` and `]` mark hidden spans: the brackets are dropped
 * and the bytes between them are zeroed, as the verifier zeroes unrevealed
 * bytes, and left out of the authed ranges.
 */
function transcript(marked: string): AuthedBytes {
    const bytes: number[] = []
    const authed: [number, number][] = []
    let hidden = false
    let start = 0
    for (const ch of marked) {
        if (ch === "[" || ch === "]") {
            if (!hidden && bytes.length > start) authed.push([start, bytes.length])
            hidden = ch === "["
            if (!hidden) start = bytes.length
            continue
        }
        bytes.push(hidden ? 0 : ch.charCodeAt(0))
    }
    if (!hidden && bytes.length > start) authed.push([start, bytes.length])
    return { bytes: new Uint8Array(bytes), authed }
}

const body = (r: ReturnType<typeof parseAuthedResponse>) =>
    r.ok === false ? `refused: ${r.reason}` : Buffer.from(r.value.body).toString("latin1")
const reason = (r: { ok: boolean; reason?: string }) => (r.ok ? "accepted" : r.reason)

const GET = "GET /user HTTP/1.1\r\nhost: api.example\r\n"

describe("parseAuthedRequest", () => {
    it("reads the request line and headers, skipping hidden lines", () => {
        const r = parseAuthedRequest(transcript(`${GET}[authorization: Bearer x]\r\nx-demos-bind: v\r\n\r\n`))
        expect(r.ok).toBe(true)
        if (!r.ok) return
        expect([r.value.method, r.value.target, r.value.version]).toEqual(["GET", "/user", "HTTP/1.1"])
        expect(r.value.headers.map(h => h.name)).toEqual(["host", "x-demos-bind"])
    })

    it("reports a header whose value is hidden as present but not revealed", () => {
        const r = parseAuthedRequest(transcript(`${GET}authorization: [Bearer x]\r\n\r\n`))
        expect(r.ok && r.value.headers[1]).toEqual({ name: "authorization", value: null, valueRevealed: false })
    })

    it("refuses a partly revealed value", () => {
        expect(reason(parseAuthedRequest(transcript(`${GET}cookie: a=[secret]\r\n\r\n`)))).toContain(
            "cookie header value is partly revealed",
        )
    })

    it("refuses a value whose hidden span could end the line and hide a credential's name", () => {
        // Hidden: "\r\nauthorization: "; the token after it is revealed.
        const r = parseAuthedRequest(transcript(`${GET}x-note: ok[\r\nauthorization: ]Bearer t0ken\r\n\r\n`))
        expect(reason(r)).toContain("x-note header value is partly revealed")
    })

    it("refuses a line that reveals bytes but hides its name", () => {
        expect(reason(parseAuthedRequest(transcript(`${GET}[authoriz]ation: Bearer x\r\n\r\n`)))).toContain(
            "hides its name",
        )
    })

    it("does not split lines at a hidden CRLF", () => {
        // The hidden span could be anything; the revealed tail must not
        // become a header line of its own.
        const r = parseAuthedRequest(transcript(`${GET}x-a: 1[\r\n]x-demos-bind: forged\r\n\r\n`))
        expect(reason(r)).toContain("x-a header value is partly revealed")
    })

    it("refuses a second request or a body after the headers", () => {
        expect(reason(parseAuthedRequest(transcript(`${GET}\r\n${GET}\r\n`)))).toContain("more than one")
        expect(reason(parseAuthedRequest(transcript(`${GET}\r\nbody`)))).toContain("more than one")
    })

    it("with allowBody, accepts one Content-Length body, hidden or revealed, that ends the transcript", () => {
        const POST = "POST /v1/data HTTP/1.1\r\nhost: api.example\r\n"
        const opts = { allowBody: true }
        expect(reason(parseAuthedRequest(transcript(`${POST}content-length: 7\r\n\r\n[{"a":1}]`), opts))).toBe(
            "accepted",
        )
        expect(reason(parseAuthedRequest(transcript(`${POST}content-length: 7\r\n\r\n{"a":1}`), opts))).toBe(
            "accepted",
        )
        expect(reason(parseAuthedRequest(transcript(`${GET}\r\n`), opts))).toBe("accepted")
    })

    it("with allowBody, refuses a second request, unframed, chunked or hidden-length bodies", () => {
        const POST = "POST /v1/data HTTP/1.1\r\nhost: api.example\r\n"
        const opts = { allowBody: true }
        const r = (marked: string) => reason(parseAuthedRequest(transcript(marked), opts))
        expect(r(`${POST}content-length: 2\r\n\r\nab${GET}\r\n`)).toContain("does not end")
        expect(r(`${POST}content-length: 9\r\n\r\nab`)).toContain("does not end")
        expect(r(`${GET}\r\n${GET}\r\n`)).toContain("does not end")
        expect(r(`${POST}transfer-encoding: chunked\r\n\r\n2\r\nab\r\n0\r\n\r\n`)).toContain(
            "not framed by Content-Length",
        )
        expect(r(`${POST}content-length: [2]\r\n\r\nab`)).toContain("not revealed")
        expect(r(`${POST}content-length: 2\r\ncontent-length: 2\r\n\r\nab`)).toContain("repeated")
        expect(r(`${POST}content-length: -2\r\n\r\n`)).toContain("malformed")
        expect(r(`${POST}content-length: 2\r\n[transfer-encoding: chunked]\r\n\r\nab`)).toContain("hides a whole header line")
    })

    it("refuses a hidden end of headers, request line or other HTTP versions", () => {
        expect(reason(parseAuthedRequest(transcript(`${GET}[\r\n\r\n]`)))).toContain("no authenticated end")
        expect(reason(parseAuthedRequest(transcript("GET /[user] HTTP/1.1\r\n\r\n")))).toContain("not fully revealed")
        expect(reason(parseAuthedRequest(transcript("GET /user HTTP/1.0\r\n\r\n")))).toContain("not HTTP/1.1")
        expect(reason(parseAuthedRequest(transcript("GET  /user HTTP/1.1\r\n\r\n")))).toContain("malformed")
    })

    it("refuses too many header lines", () => {
        const many = Array.from({ length: 200 }, (_, i) => `x-${i}: v\r\n`).join("")
        expect(reason(parseAuthedRequest(transcript(`${GET}${many}\r\n`)))).toContain("too many")
    })
})

describe("singleHeader", () => {
    it("refuses a missing or repeated header", () => {
        const r = parseAuthedRequest(transcript(`${GET}host: other\r\n\r\n`))
        if (r.ok === false) throw new Error(r.reason)
        expect(reason(singleHeader(r.value.headers, "host"))).toContain("repeated")
        expect(reason(singleHeader(r.value.headers, "x-demos-bind"))).toContain("no revealed")
    })
})

const OK = "HTTP/1.1 200 OK\r\n"

describe("parseAuthedResponse", () => {
    it("reads a Content-Length body", () => {
        const r = parseAuthedResponse(transcript(`${OK}content-length: 7\r\n\r\n{"a":1}`))
        expect(body(r)).toBe("{\"a\":1}")
        expect(r.ok && r.value.status).toBe(200)
    })

    it("refuses a Content-Length that does not end the transcript", () => {
        expect(body(parseAuthedResponse(transcript(`${OK}content-length: 5\r\n\r\n{"a":1}`)))).toContain(
            "does not end",
        )
        expect(body(parseAuthedResponse(transcript(`${OK}content-length: 9\r\n\r\n{"a":1}`)))).toContain(
            "does not end",
        )
    })

    it("refuses a hidden or malformed Content-Length", () => {
        expect(body(parseAuthedResponse(transcript(`${OK}content-length: [7]\r\n\r\n{"a":1}`)))).toContain(
            "not revealed",
        )
        expect(body(parseAuthedResponse(transcript(`${OK}content-length: +7\r\n\r\n{"a":1}`)))).toContain(
            "not a length",
        )
    })

    it("decodes a chunked body without trailers", () => {
        const r = parseAuthedResponse(transcript(`${OK}transfer-encoding: chunked\r\n\r\n3\r\n{"a\r\n4\r\n":1}\r\n0\r\n\r\n`))
        expect(body(r)).toBe("{\"a\":1}")
    })

    it("refuses chunked bodies with trailers, hidden sizes or bytes after the end", () => {
        const te = `${OK}transfer-encoding: chunked\r\n\r\n`
        expect(body(parseAuthedResponse(transcript(`${te}2\r\n{}\r\n0\r\nx-t: 1\r\n\r\n`)))).toContain("does not end")
        expect(body(parseAuthedResponse(transcript(`${te}[2]\r\n{}\r\n0\r\n\r\n`)))).toContain("not revealed")
        expect(body(parseAuthedResponse(transcript(`${te}2;x=y\r\n{}\r\n0\r\n\r\n`)))).toContain("malformed chunk")
        expect(body(parseAuthedResponse(transcript(`${te}2\r\n{}\r\n0\r\n\r\nmore`)))).toContain("does not end")
        expect(body(parseAuthedResponse(transcript(`${te}9\r\n{}\r\n`)))).toContain("runs past")
        expect(body(parseAuthedResponse(transcript(`${te}2\r\n{}xx0\r\n\r\n`)))).toContain("not CRLF-terminated")
    })

    it("reads a body framed by the end of the connection", () => {
        expect(body(parseAuthedResponse(transcript(`${OK}connection: close\r\n\r\n{"a":1}`)))).toBe("{\"a\":1}")
    })

    it("refuses a body that is not fully revealed", () => {
        expect(body(parseAuthedResponse(transcript(`${OK}\r\n{"a":[1]}`)))).toContain("not fully revealed")
        expect(body(parseAuthedResponse(transcript(`${OK}content-length: 7\r\n\r\n{"a":[1]}`)))).toContain(
            "not fully revealed",
        )
        const te = `${OK}transfer-encoding: chunked\r\n\r\n`
        expect(body(parseAuthedResponse(transcript(`${te}2\r\n{[}]\r\n0\r\n\r\n`)))).toContain("not fully revealed")
    })

    it("refuses ambiguous framing and encoded bodies", () => {
        expect(
            body(parseAuthedResponse(transcript(`${OK}content-length: 2\r\ntransfer-encoding: chunked\r\n\r\n{}`))),
        ).toContain("both")
        expect(body(parseAuthedResponse(transcript(`${OK}content-length: 2\r\ncontent-length: 2\r\n\r\n{}`)))).toContain(
            "repeated",
        )
        expect(body(parseAuthedResponse(transcript(`${OK}content-encoding: gzip\r\n\r\n{}`)))).toContain("encoded")
        expect(body(parseAuthedResponse(transcript(`${OK}content-encoding: identity\r\n\r\n{}`)))).toBe("{}")
        expect(body(parseAuthedResponse(transcript(`${OK}transfer-encoding: gzip\r\n\r\n{}`)))).toContain(
            "unsupported",
        )
    })

    it("reads interim 1xx blocks as headers, not as the final body", () => {
        const r = parseAuthedResponse(
            transcript(`HTTP/1.1 103 Early Hints\r\nlink: </a.css>\r\n\r\nHTTP/1.1 100 Continue\r\n\r\n${OK}set-cookie: [s=1]\r\n\r\n{}`),
        )
        expect(r.ok && [r.value.status, r.value.interim.map(b => b.map(h => h.name)), r.value.headers]).toEqual([
            200,
            [["link"], []],
            [{ name: "set-cookie", value: null, valueRevealed: false }],
        ])
        expect(body(r)).toBe("{}")
    })

    it("refuses a protocol switch, a hidden interim block and endless interim blocks", () => {
        expect(body(parseAuthedResponse(transcript(`HTTP/1.1 101 Switching Protocols\r\n\r\n${OK}\r\n{}`)))).toContain(
            "switches protocols",
        )
        expect(body(parseAuthedResponse(transcript(`HTTP/1.1 103 [Early Hints]\r\n\r\n${OK}\r\n{}`)))).toContain(
            "status line is not fully revealed",
        )
        const hints = "HTTP/1.1 103 Early Hints\r\n\r\n".repeat(9)
        expect(body(parseAuthedResponse(transcript(`${hints}${OK}\r\n{}`)))).toContain("too many interim")
        expect(body(parseAuthedResponse(transcript("HTTP/1.1 103 Early Hints\r\n\r\n")))).toContain(
            "no authenticated end",
        )
    })

    it("reads the status of a refusing response, and refuses a hidden or malformed status line", () => {
        const r = parseAuthedResponse(transcript("HTTP/1.1 401 Unauthorized\r\n\r\n{}"))
        expect(r.ok && r.value.status).toBe(401)
        expect(body(parseAuthedResponse(transcript("HTTP/1.1 [200] OK\r\n\r\n{}")))).toContain("not fully revealed")
        expect(body(parseAuthedResponse(transcript("HTTP/1.0 200 OK\r\n\r\n{}")))).toContain("malformed status")
        expect(body(parseAuthedResponse(transcript(`${OK}x: y`)))).toContain("no authenticated end")
    })
})

describe("parseAuthedResponseHead", () => {
    it("reads the status and every header block, whatever the body reveals", () => {
        const r = parseAuthedResponseHead(
            transcript("HTTP/1.1 103 Early Hints\r\nlink: </a>\r\n\r\nHTTP/1.1 200 OK\r\nset-cookie: [s=1]\r\ncontent-length: 9\r\n\r\n{\"a\":[123]}"),
            "GET",
        )
        expect(r.ok).toBe(true)
        if (!r.ok) return
        expect(r.value.status).toBe(200)
        expect(r.value.interim.map(b => b.map(h => h.name))).toEqual([["link"]])
        expect(r.value.headers.map(h => [h.name, h.valueRevealed])).toEqual([
            ["set-cookie", false],
            ["content-length", true],
        ])
        // The same transcript is no response to read a body from.
        expect(parseAuthedResponse(transcript("HTTP/1.1 200 OK\r\ncontent-length: 3\r\n\r\n[abc]")).ok).toBe(false)
    })

    it("refuses a head whose status line or end is hidden", () => {
        expect(reason(parseAuthedResponseHead(transcript("HTTP/1.1 [200] OK\r\n\r\n"), "GET"))).toContain("status line")
        expect(reason(parseAuthedResponseHead(transcript("HTTP/1.1 200 OK\r\nx: y[\r\n\r\n]"), "GET"))).toContain("end of headers")
    })

    it("accepts one response framed by revealed headers, with its body hidden", () => {
        const head = (marked: string, method = "GET") => reason(parseAuthedResponseHead(transcript(marked), method))
        expect(head("HTTP/1.1 200 OK\r\ncontent-length: 3\r\n\r\n[abc]")).toBe("accepted")
        expect(head("HTTP/1.1 200 OK\r\ntransfer-encoding: chunked\r\n\r\n3\r\n[abc]\r\n0\r\n\r\n")).toBe("accepted")
        expect(head("HTTP/1.1 200 OK\r\nconnection: close\r\n\r\n[abc]")).toBe("accepted")
        expect(head("HTTP/1.1 204 No Content\r\n\r\n")).toBe("accepted")
        expect(head("HTTP/1.1 200 OK\r\ncontent-length: 3\r\n\r\n", "HEAD")).toBe("accepted")
    })

    it("refuses a second response after the first, or a body it cannot frame", () => {
        const head = (marked: string, method = "GET") => reason(parseAuthedResponseHead(transcript(marked), method))
        const two = "HTTP/1.1 200 OK\r\ncontent-length: 2\r\n\r\nokHTTP/1.1 200 OK\r\ncontent-length: 2\r\n\r\nok"
        expect(head(two)).toContain("does not end the transcript")
        expect(head("HTTP/1.1 200 OK\r\ntransfer-encoding: chunked\r\n\r\n2\r\nok\r\n0\r\n\r\nHTTP/1.1 200 OK\r\n\r\n")).toContain(
            "does not end the transcript",
        )
        expect(head("HTTP/1.1 200 OK\r\ntransfer-encoding: chunked\r\n\r\n[2\r\nok\r\n]0\r\n\r\n")).toContain("chunk size")
        expect(head("HTTP/1.1 200 OK\r\nset-cookie: [x\r\ncontent-length: 2]\r\n\r\nokHTTP/1.1 200 OK\r\n\r\n")).toContain(
            "Connection: close",
        )
        expect(head("HTTP/1.1 200 OK\r\ncontent-length: [2]\r\n\r\nok")).toContain("not revealed")
        expect(head("HTTP/1.1 204 No Content\r\n\r\nHTTP/1.1 200 OK\r\n\r\n")).toContain("without a body")
    })
})

describe("singleExchange rules", () => {
    const strict = { singleExchange: true }
    const BIND = "x-demos-bind: v\r\n"
    // Request 1's tail and a whole second request hidden as one line.
    const SPLICED_SENT =
        `${GET}${BIND}[connection: keep-alive\r\n\r\nGET /users/victim HTTP/1.1\r\nhost: api.example]\r\n\r\n`
    // Response 1 and the head of response 2 hidden as one line.
    const SPLICED_RECV =
        'HTTP/1.1 200 OK\r\ncontent-type: application/json\r\n[content-length: 2\r\n\r\n{}HTTP/1.1 200 OK\r\nx: y]\r\n' +
        'connection: close\r\n\r\n{"login":"victim"}'

    it("refuses a request line hidden whole, which the old rules skipped", () => {
        expect(parseAuthedRequest(transcript(SPLICED_SENT)).ok).toBe(true)
        expect(reason(parseAuthedRequest(transcript(SPLICED_SENT), strict))).toContain("hidden whole")
        expect(reason(parseAuthedRequest(transcript(SPLICED_SENT), { ...strict, allowBody: true }))).toContain(
            "hidden whole",
        )
    })

    it("refuses every variant that hides whole lines", () => {
        const many = Array.from({ length: 300 }, (_, i) => `[x-${i}: v]\r\n`).join("")
        for (const sent of [
            `${GET}${many}${BIND}\r\n`,
            `${GET}${BIND}[a: b\r\n\r\n${GET}\r\n${GET}x]\r\n\r\n`,
        ]) {
            expect(reason(parseAuthedRequest(transcript(sent), strict))).not.toBe("accepted")
        }
    })

    it("accepts what the SDK reveals: every name, hidden credential values", () => {
        const sent = `${GET}authorization: [Bearer x]\r\nx-api-key: [k]\r\n${BIND}connection: close\r\n\r\n`
        const r = parseAuthedRequest(transcript(sent), strict)
        expect(r.ok).toBe(true)
        if (r.ok) expect(r.value.headers.map(h => h.name)).toEqual(["host", "authorization", "x-api-key", "x-demos-bind", "connection"])
    })

    it("refuses a response line hidden whole, which the old rules skipped", () => {
        expect(body(parseAuthedResponse(transcript(SPLICED_RECV)))).toBe('{"login":"victim"}')
        expect(body(parseAuthedResponse(transcript(SPLICED_RECV), strict))).toContain("hidden whole")
        expect(reason(parseAuthedResponseHead(transcript(SPLICED_RECV), "GET", strict))).toContain("hidden whole")
    })

    it("lets a response hide only Set-Cookie values", () => {
        const head = (h: string) => `HTTP/1.1 200 OK\r\n${h}\r\ncontent-length: 2\r\n\r\n{}`
        const alone = { ...strict, requestAnsweredAlone: true }
        expect(body(parseAuthedResponse(transcript(head("set-cookie: [s=1]")), alone))).toBe("{}")
        expect(body(parseAuthedResponse(transcript(head("x-request-id: [abc]")), strict))).toContain(
            "x-request-id header value is hidden",
        )
        expect(reason(parseAuthedResponseHead(transcript(head("x-request-id: [abc]")), "GET", strict))).toContain(
            "x-request-id header value is hidden",
        )
        expect(body(parseAuthedResponse(transcript(head("x-request-id: [abc]"))))).toBe("{}")
    })

    it("applies the same rules to interim responses", () => {
        const recv = "HTTP/1.1 103 Early Hints\r\n[link: </a>]\r\n\r\nHTTP/1.1 200 OK\r\ncontent-length: 2\r\n\r\n{}"
        expect(body(parseAuthedResponse(transcript(recv)))).toBe("{}")
        expect(body(parseAuthedResponse(transcript(recv), strict))).toContain("hidden whole")
    })

    it("reads an unframed body only when the server revealed Connection: close", () => {
        const open = "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\n\r\n{}"
        const closed = "HTTP/1.1 200 OK\r\nconnection: close\r\n\r\n{}"
        expect(body(parseAuthedResponse(transcript(open)))).toBe("{}")
        expect(body(parseAuthedResponse(transcript(open), strict))).toContain("Connection: close")
        expect(body(parseAuthedResponse(transcript(closed), strict))).toBe("{}")
    })
})

describe("singleExchange: a hidden value spanning two exchanges", () => {
    const BIND = "x-demos-bind: v\r\n"
    // Request 1 ends inside its hidden Authorization value, which carries a
    // second request; no Connection: close comes before it.
    const SENT = `${GET}authorization: [Bearer x\r\n\r\nGET /users/victim HTTP/1.1\r\nauthorization: Bearer x]\r\n${BIND}\r\n`
    const SENT_CLOSED = `${GET}connection: close\r\nauthorization: [Bearer x]\r\n${BIND}\r\n`
    const VICTIM = '{"login":"victim"}'
    // Response 1's tail and response 2's head hidden as one Set-Cookie value.
    const BRIDGED =
        'HTTP/1.1 200 OK\r\nset-cookie: [s=1\r\ncontent-length: 2\r\n\r\n{}HTTP/1.1 200 OK\r\nset-cookie: t=2]\r\n' +
        `content-length: ${VICTIM.length}\r\n\r\n${VICTIM}`
    const request = (sent: string) => {
        const r = parseAuthedRequest(transcript(sent), { singleExchange: true })
        if (!r.ok) throw new Error(r.reason)
        return r.value
    }
    const rulesFor = (sent: string) => {
        const r = request(sent)
        return { singleExchange: true, requestAnsweredAlone: r.answeredAlone, requestMethod: r.method }
    }

    it("tells a request the server answers alone from one that may carry a second", () => {
        expect(request(SENT).answeredAlone).toBe(false)
        expect(request(SENT_CLOSED).answeredAlone).toBe(true)
        expect(request(`${GET}${BIND}connection: close\r\n\r\n`).answeredAlone).toBe(true)
        expect(request(`${GET}authorization: [Bearer x]\r\nconnection: close\r\n\r\n`).answeredAlone).toBe(false)
        expect(request(`${GET}x-connection: close\r\nauthorization: [x]\r\n\r\n`).answeredAlone).toBe(false)
        // The first Connection line decides, and only an exact close counts.
        expect(request(`${GET}connection: keep-alive, close\r\nauthorization: [x]\r\n\r\n`).answeredAlone).toBe(false)
        expect(
            request(`${GET}connection: keep-alive\r\nconnection: close\r\nauthorization: [x]\r\n\r\n`).answeredAlone,
        ).toBe(false)
        expect(request(`${GET}Connection: CLOSE\r\nconnection: close\r\nauthorization: [x]\r\n\r\n`).answeredAlone).toBe(
            true,
        )
        // A bare line feed a lenient server splits at.
        expect(request(`${GET}x-a: b\nGET /x HTTP/1.1\r\nconnection: close\r\nauthorization: [x]\r\n\r\n`).answeredAlone).toBe(
            false,
        )
    })

    it("refuses response 2's body read through a hidden Set-Cookie value, which the rules accepted", () => {
        const before = { singleExchange: true, requestAnsweredAlone: true }
        expect(body(parseAuthedResponse(transcript(BRIDGED), before))).toBe(VICTIM)
        for (const rules of [rulesFor(SENT), { singleExchange: true }]) {
            expect(body(parseAuthedResponse(transcript(BRIDGED), rules))).toContain("Connection: close")
            expect(reason(parseAuthedResponseHead(transcript(BRIDGED), "GET", rules))).toContain("Connection: close")
        }
    })

    it("lets a value hide behind this response's revealed Content-Length, when it hides less than that length", () => {
        const honest = (cookie: string) =>
            `HTTP/1.1 200 OK\r\ncontent-length: ${VICTIM.length}\r\nset-cookie: [${cookie}]\r\n\r\n${VICTIM}`
        expect(body(parseAuthedResponse(transcript(honest("s=1")), rulesFor(SENT)))).toBe(VICTIM)
        expect(body(parseAuthedResponse(transcript(honest("s".repeat(VICTIM.length))), rulesFor(SENT)))).toContain(
            "Connection: close",
        )
        const chunked = "HTTP/1.1 200 OK\r\ntransfer-encoding: chunked\r\nset-cookie: [s=1]\r\n\r\n2\r\n{}\r\n0\r\n\r\n"
        expect(body(parseAuthedResponse(transcript(chunked), rulesFor(SENT)))).toContain("Connection: close")
    })

    it("refuses a bridge that also hides response 2's Content-Length, its body as long as response 1's", () => {
        // Response 1's length matches response 2's body: only one length shows.
        const body1 = "x".repeat(VICTIM.length)
        const bridged =
            `HTTP/1.1 200 OK\r\ncontent-length: ${VICTIM.length}\r\nset-cookie: [s=1\r\n\r\n${body1}` +
            `HTTP/1.1 200 OK\r\ncontent-length: ${VICTIM.length}\r\nset-cookie: t=2]\r\n\r\n${VICTIM}`
        expect(body(parseAuthedResponse(transcript(bridged), { singleExchange: true, requestAnsweredAlone: true }))).toBe(
            VICTIM,
        )
        expect(body(parseAuthedResponse(transcript(bridged), rulesFor(SENT)))).toContain("Connection: close")
        const twoLengths =
            `HTTP/1.1 200 OK\r\ncontent-length: 2\r\nset-cookie: [s=1\r\n\r\n{}HTTP/1.1 200 OK\r\nset-cookie: t=2]\r\n` +
            `content-length: ${VICTIM.length}\r\n\r\n${VICTIM}`
        expect(body(parseAuthedResponse(transcript(twoLengths), rulesFor(SENT)))).not.toBe(VICTIM)
    })

    it("lets no bodiless response hide a value for a request not answered alone", () => {
        // Two HEAD responses joined in one hidden Set-Cookie value.
        const head = (cookie: string) =>
            `HTTP/1.1 200 OK\r\ncontent-length: 1000\r\nset-cookie: [${cookie}]\r\n\r\n`
        const bridged = head("a=1\r\n\r\nHTTP/1.1 200 OK\r\ncontent-length: 1000\r\nset-cookie: b=2")
        const headSent = SENT.replace(/^GET /, "HEAD ")
        expect(reason(parseAuthedResponseHead(transcript(bridged), "HEAD", { singleExchange: true, requestAnsweredAlone: true }))).toBe(
            "accepted",
        )
        expect(reason(parseAuthedResponseHead(transcript(bridged), "HEAD", rulesFor(headSent)))).toContain(
            "Connection: close",
        )
        expect(reason(parseAuthedResponseHead(transcript(head("a=1")), "HEAD", rulesFor(headSent)))).toContain(
            "Connection: close",
        )
        for (const status of ["204 No Content", "304 Not Modified"]) {
            const recv = `HTTP/1.1 ${status}\r\ncontent-length: 1000\r\nset-cookie: [a=1]\r\n\r\n`
            expect(reason(parseAuthedResponseHead(transcript(recv), "GET", rulesFor(SENT)))).toContain("Connection: close")
        }
        // No method given: no length is trusted.
        const honest = `HTTP/1.1 200 OK\r\ncontent-length: ${VICTIM.length}\r\nset-cookie: [s=1]\r\n\r\n${VICTIM}`
        expect(body(parseAuthedResponse(transcript(honest), { singleExchange: true, requestAnsweredAlone: false }))).toContain(
            "Connection: close",
        )
        expect(body(parseAuthedResponse(transcript(honest), rulesFor(SENT)))).toBe(VICTIM)
    })

    it("lets no interim response hide a value for a request not answered alone", () => {
        const recv = `HTTP/1.1 103 Early Hints\r\nset-cookie: [s=1]\r\n\r\nHTTP/1.1 200 OK\r\ncontent-length: ${VICTIM.length}\r\n\r\n${VICTIM}`
        expect(body(parseAuthedResponse(transcript(recv), rulesFor(SENT)))).toContain("Connection: close")
        expect(body(parseAuthedResponse(transcript(recv), rulesFor(SENT_CLOSED)))).toBe(VICTIM)
    })

    it("judges each response's head from its own start", () => {
        const recv =
            "HTTP/1.1 103 Early Hints\r\nlink: </a>\r\n\r\n" +
            `HTTP/1.1 200 OK\r\ncontent-length: ${VICTIM.length}\r\nset-cookie: [s=1]\r\n\r\n${VICTIM}`
        expect(body(parseAuthedResponse(transcript(recv), rulesFor(SENT)))).toBe(VICTIM)
    })

    it("lets any response hide Set-Cookie values when the request is answered alone", () => {
        const chunked = "HTTP/1.1 200 OK\r\nset-cookie: [s=1]\r\ntransfer-encoding: chunked\r\n\r\n2\r\n{}\r\n0\r\n\r\n"
        expect(body(parseAuthedResponse(transcript(chunked), rulesFor(SENT_CLOSED)))).toBe("{}")
        expect(reason(parseAuthedResponseHead(transcript(chunked), "GET", rulesFor(SENT_CLOSED)))).toBe("accepted")
    })
})

describe("singleExchange on the recorded vectors", () => {
    const dir = join(import.meta.dir, "../../../testing/tlsn-vectors")
    const accepted = readdirSync(dir).filter(name => {
        const meta = join(dir, name, "meta.json")
        const out = join(dir, name, "output.json")
        return existsSync(meta) && existsSync(out) && JSON.parse(readFileSync(meta, "utf8")).nodePolicy === "accept"
    })

    it("finds the vectors", () => {
        expect(accepted).toContain("valid-github")
        expect(accepted).toContain("valid-local")
    })

    it.each(accepted)("%s parses under the new rules as under the old", name => {
        const out = JSON.parse(readFileSync(join(dir, name, "output.json"), "utf8"))
        const sent = { bytes: Buffer.from(out.sent, "hex"), authed: out.sentAuthed }
        const recv = { bytes: Buffer.from(out.recv, "hex"), authed: out.recvAuthed }
        const strict = { singleExchange: true }
        const req = parseAuthedRequest(sent, strict)
        expect(reason(req)).toBe("accepted")
        expect(req).toEqual(parseAuthedRequest(sent))
        expect(reason(parseAuthedResponseHead(recv, "GET", strict))).toBe("accepted")
        const res = parseAuthedResponse(recv, strict)
        expect(body(res)).toBe(body(parseAuthedResponse(recv)))
    })
})
