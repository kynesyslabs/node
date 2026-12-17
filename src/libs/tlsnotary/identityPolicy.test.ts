/**
 * judgeIdentityTranscript on hand-written, fully revealed transcripts. The
 * request line is what differs between provers: tlsn-js (the SDK's prover)
 * writes the absolute form, `GET https://api.github.com/user HTTP/1.1`, which
 * a devnet run with the SDK showed; curl-style clients write `/user`.
 */
import { describe, expect, it } from "bun:test"
import {
    TLSN_IDENTITY_ENDPOINTS,
    TLSN_KEYLESS_IDENTITY_ENDPOINTS,
    judgeIdentityTranscript,
    tlsnIdentityEndpoint,
    tlsnIdentityEndpoints,
} from "./identityPolicy"
import type { AcceptedPresentation } from "./presentationGate"

const SENDER = "0x" + "ab".repeat(32)
const REQUEST_TX = "cd".repeat(32)
const BODY = JSON.stringify({ login: "octocat", id: 583231 })

function presentation(target: string, host = "api.github.com"): AcceptedPresentation {
    const sent = new TextEncoder().encode(
        `GET ${target} HTTP/1.1\r\n` +
            "connection: close\r\n" +
            `host: ${host}\r\n` +
            `x-demos-bind: demos-tlsn:v1:github:${SENDER}:${REQUEST_TX}\r\n` +
            "accept: application/json\r\n\r\n",
    )
    const recv = new TextEncoder().encode(
        "HTTP/1.1 200 OK\r\n" +
            "content-type: application/json\r\n" +
            `content-length: ${BODY.length}\r\n\r\n` +
            BODY,
    )
    return {
        attestationId: "ee".repeat(32),
        serverName: "api.github.com",
        time: 1_800_000_000,
        verifyingKey: { alg: "k256", hex: "02" + "11".repeat(32) },
        sent,
        sentAuthed: [[0, sent.length]],
        recv,
        recvAuthed: [[0, recv.length]],
    }
}

describe("identity link request target", () => {
    it("accepts the origin form", () => {
        const v = judgeIdentityTranscript(presentation("/user"), "github", SENDER)
        expect(v.ok).toBe(true)
        if (v.ok) expect(v.facts).toMatchObject({ username: "octocat", userId: "583231" })
    })

    it("accepts the absolute form tlsn-js sends", () => {
        const v = judgeIdentityTranscript(presentation("https://api.github.com/user"), "github", SENDER)
        expect(v.ok).toBe(true)
        if (v.ok) expect(v.facts).toMatchObject({ username: "octocat", userId: "583231" })
    })

    it.each([
        ["another resource", "https://api.github.com/users/octocat"],
        ["a query", "https://api.github.com/user?x=1"],
        ["another scheme", "http://api.github.com/user"],
        ["another host", "https://example.com/user"],
        ["a userinfo part", "https://u@api.github.com/user"],
        ["a port", "https://api.github.com:443/user"],
        ["an upper-case host", "https://API.GITHUB.COM/user"],
    ])("refuses an absolute target naming %s", (_label, target) => {
        const v = judgeIdentityTranscript(presentation(target), "github", SENDER)
        expect(v.ok).toBe(false)
        if (!v.ok) expect(v.reason).toContain("links need GET /user")
    })

    it("still checks the Host header on an absolute target", () => {
        const v = judgeIdentityTranscript(presentation("https://api.github.com/user", "example.com"), "github", SENDER)
        expect(v).toEqual({ ok: false, reason: "request Host is not api.github.com" })
    })
})

/** A fully revealed X API v2 `GET /2/users/me` exchange. */
function twitterPresentation(
    body: unknown,
    { target = "https://api.x.com/2/users/me", server = "api.x.com", purpose = "twitter" } = {},
): AcceptedPresentation {
    const json = JSON.stringify(body)
    const sent = new TextEncoder().encode(
        `GET ${target} HTTP/1.1\r\n` +
            "connection: close\r\n" +
            `host: ${server}\r\n` +
            `x-demos-bind: demos-tlsn:v1:${purpose}:${SENDER}:${REQUEST_TX}\r\n` +
            "accept: application/json\r\n\r\n",
    )
    const recv = new TextEncoder().encode(
        "HTTP/1.1 200 OK\r\n" +
            "content-type: application/json\r\n" +
            `content-length: ${json.length}\r\n\r\n` +
            json,
    )
    return {
        attestationId: "ee".repeat(32),
        serverName: server,
        time: 1_800_000_000,
        verifyingKey: { alg: "k256", hex: "02" + "11".repeat(32) },
        sent,
        sentAuthed: [[0, sent.length]],
        recv,
        recvAuthed: [[0, recv.length]],
    }
}

const ME = { data: { id: "2244994945", name: "X Dev", username: "XDevelopers" } }
const KEYLESS = tlsnIdentityEndpoints(true)

describe("twitter TLSN endpoint", () => {
    it("is in the keylessWeb2Identity table only", () => {
        expect(Object.keys(TLSN_IDENTITY_ENDPOINTS).sort()).toEqual(["discord", "github"])
        expect(Object.keys(TLSN_KEYLESS_IDENTITY_ENDPOINTS).sort()).toEqual(["discord", "github", "twitter"])
        expect(tlsnIdentityEndpoint("twitter", tlsnIdentityEndpoints(false))).toBeNull()
        expect(tlsnIdentityEndpoint("twitter")).toBeNull()
        expect(tlsnIdentityEndpoint("twitter", KEYLESS)).toMatchObject({
            server: "api.x.com",
            method: "GET",
            path: "/2/users/me",
        })
        // The other contexts read the same endpoints under both tables.
        expect(KEYLESS.github).toBe(TLSN_IDENTITY_ENDPOINTS.github)
        expect(KEYLESS.discord).toBe(TLSN_IDENTITY_ENDPOINTS.discord)
    })

    it("reads data.username and the decimal-string data.id", () => {
        const extract = TLSN_KEYLESS_IDENTITY_ENDPOINTS.twitter.extract
        expect(extract(ME)).toEqual({ username: "XDevelopers", userId: "2244994945" })
        expect(extract({ data: { id: "0", username: "a" } })).toEqual({ username: "a", userId: "0" })
    })

    it.each([
        ["no data", {}],
        ["data null", { data: null }],
        ["data an array", { data: [ME.data] }],
        ["the account at the top level", ME.data],
        ["a numeric id", { data: { id: 2244994945, username: "XDevelopers" } }],
        ["a padded id", { data: { id: "02244994945", username: "XDevelopers" } }],
        ["a signed id", { data: { id: "-1", username: "XDevelopers" } }],
        ["an id of 33 digits", { data: { id: "1".repeat(33), username: "XDevelopers" } }],
        ["no username", { data: { id: "2244994945" } }],
        ["an empty username", { data: { id: "2244994945", username: "" } }],
        ["a username over 256", { data: { id: "2244994945", username: "x".repeat(257) } }],
    ])("finds no account with %s", (_label, body) => {
        expect(TLSN_KEYLESS_IDENTITY_ENDPOINTS.twitter.extract(body as Record<string, unknown>)).toBeNull()
    })

    it("links from a GET /2/users/me transcript under the keyless table", () => {
        const v = judgeIdentityTranscript(twitterPresentation(ME), "twitter", SENDER, KEYLESS)
        expect(v.ok).toBe(true)
        if (v.ok) expect(v.facts).toMatchObject({ username: "XDevelopers", userId: "2244994945", serverName: "api.x.com" })
        const origin = judgeIdentityTranscript(twitterPresentation(ME, { target: "/2/users/me" }), "twitter", SENDER, KEYLESS)
        expect(origin.ok).toBe(true)
    })

    it("refuses the same transcript under the table before the fork", () => {
        expect(judgeIdentityTranscript(twitterPresentation(ME), "twitter", SENDER)).toEqual({
            ok: false,
            reason: "TLSN context twitter cannot be linked with a TLSNotary proof",
        })
    })

    it("refuses another server", () => {
        const v = judgeIdentityTranscript(
            twitterPresentation(ME, { target: "https://api.twitter.com/2/users/me", server: "api.twitter.com" }),
            "twitter",
            SENDER,
            KEYLESS,
        )
        expect(v).toEqual({ ok: false, reason: "presentation is from api.twitter.com, twitter links come from api.x.com" })
    })

    it("refuses another resource and a bind for another context", () => {
        const other = judgeIdentityTranscript(
            twitterPresentation(ME, { target: "https://api.x.com/2/users/by/username/XDevelopers" }),
            "twitter",
            SENDER,
            KEYLESS,
        )
        expect(other).toMatchObject({ ok: false, reason: expect.stringContaining("links need GET /2/users/me") })
        const bind = judgeIdentityTranscript(twitterPresentation(ME, { purpose: "github" }), "twitter", SENDER, KEYLESS)
        expect(bind).toEqual({ ok: false, reason: "X-Demos-Bind names github, the link is for twitter" })
    })

    it("refuses a response with a numeric id or without data", () => {
        for (const body of [{ data: { id: 2244994945, username: "XDevelopers" } }, { errors: [] }]) {
            expect(judgeIdentityTranscript(twitterPresentation(body), "twitter", SENDER, KEYLESS)).toEqual({
                ok: false,
                reason: "response has no twitter account",
            })
        }
    })
})

describe("identity link under singleExchange", () => {
    it("refuses a profile read through a hidden second request, which the old rules accepted", () => {
        const p = presentation("/user")
        // Hide the accept line whole: under the old rules it is skipped.
        const sent = new TextDecoder().decode(p.sent)
        const from = sent.indexOf("accept:")
        const to = sent.indexOf("\r\n", from)
        p.sentAuthed = [
            [0, from],
            [to, p.sent.length],
        ]
        expect(judgeIdentityTranscript(p, "github", SENDER).ok).toBe(true)
        const v = judgeIdentityTranscript(p, "github", SENDER, undefined, { singleExchange: true })
        expect(v.ok).toBe(false)
        if (v.ok === false) expect(v.reason).toContain("hidden whole")
    })

    it("refuses another account's profile read through a hidden token and a hidden Set-Cookie value", () => {
        const sent =
            "GET /user HTTP/1.1\r\nhost: api.github.com\r\n" +
            "authorization: Bearer mine\r\n\r\nGET /users/octocat HTTP/1.1\r\nauthorization: Bearer mine\r\n" +
            `x-demos-bind: demos-tlsn:v1:github:${SENDER}:${REQUEST_TX}\r\n\r\n`
        const recv =
            "HTTP/1.1 200 OK\r\nset-cookie: s=1\r\ncontent-length: 2\r\n\r\n{}" +
            "HTTP/1.1 200 OK\r\nset-cookie: t=2\r\n" +
            `content-length: ${BODY.length}\r\n\r\n${BODY}`
        const hide = (text: string, from: string, to: string): [number, number][] => {
            const a = text.indexOf(from) + from.length
            const b = text.indexOf(to, a)
            return [
                [0, a],
                [b, text.length],
            ]
        }
        const p = presentation("/user")
        p.sent = new TextEncoder().encode(sent)
        p.sentAuthed = hide(sent, "authorization: ", "\r\nx-demos-bind")
        p.recv = new TextEncoder().encode(recv)
        p.recvAuthed = hide(recv, "set-cookie: ", "\r\ncontent-length: " + BODY.length)
        expect(judgeIdentityTranscript(p, "github", SENDER, undefined, { singleExchange: true })).toEqual({
            ok: false,
            reason: expect.stringContaining("Connection: close"),
        })
    })

    it("accepts what the SDK sends: Connection: close in many spellings before a hidden token, Set-Cookie hidden", () => {
        const sent =
            "GET /user HTTP/1.1\r\nhost: api.github.com\r\n" +
            "connection: close\r\n".repeat(16) +
            "authorization: Bearer mine\r\n" +
            `x-demos-bind: demos-tlsn:v1:github:${SENDER}:${REQUEST_TX}\r\n\r\n`
        const recv =
            "HTTP/1.1 200 OK\r\nset-cookie: s=1\r\ntransfer-encoding: chunked\r\n\r\n" +
            `${BODY.length.toString(16)}\r\n${BODY}\r\n0\r\n\r\n`
        const hidden = (text: string, after: string, before: string): [number, number][] => {
            const a = text.indexOf(after) + after.length
            return [
                [0, a],
                [text.indexOf(before, a), text.length],
            ]
        }
        const p = presentation("/user")
        p.sent = new TextEncoder().encode(sent)
        p.sentAuthed = hidden(sent, "authorization: ", "\r\nx-demos-bind")
        p.recv = new TextEncoder().encode(recv)
        p.recvAuthed = hidden(recv, "set-cookie: ", "\r\ntransfer-encoding")
        const v = judgeIdentityTranscript(p, "github", SENDER, undefined, { singleExchange: true })
        expect(v.ok).toBe(true)
        // The same proof with the token before Connection: close is refused.
        const late = sent.replace("connection: close\r\n".repeat(16), "")
            .replace("x-demos-bind", "connection: close\r\nx-demos-bind")
        p.sent = new TextEncoder().encode(late)
        p.sentAuthed = hidden(late, "authorization: ", "\r\nconnection: close")
        expect(judgeIdentityTranscript(p, "github", SENDER, undefined, { singleExchange: true }).ok).toBe(false)
    })

    it("keeps accepting a fully revealed link", () => {
        const v = judgeIdentityTranscript(presentation("/user"), "github", SENDER, undefined, { singleExchange: true })
        expect(v.ok).toBe(true)
    })
})
