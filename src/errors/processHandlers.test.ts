/**
 * The post-quantum libraries the identity loads register process handlers
 * that re-throw an uncaught error, which ends the process. Each case runs in
 * a child process: the guard replaces process.on for the whole process.
 */

import { describe, expect, it } from "bun:test"
import { join } from "node:path"

const guard = join(import.meta.dir, "processHandlers.ts")

/**
 * Runs a child Bun: `before` runs before the node's own handlers are set
 * (as a module imported ahead of them does), `after` once they are.
 */
function child(after: string, guarded: boolean, before = ""): { out: string; code: number | null } {
    const script = `
        const { keepOnlyOwnErrorHandlers } = await import(${JSON.stringify(guard)})
        ${before}
        const own = () => console.log("handled")
        const ownRejection = () => console.log("handled rejection")
        process.on("uncaughtException", own)
        process.on("unhandledRejection", ownRejection)
        ${guarded ? "keepOnlyOwnErrorHandlers(new Set([own, ownRejection]))" : ""}
        ${after}
        setTimeout(() => { console.log("alive"); process.exit(0) }, 100)
    `
    const r = Bun.spawnSync([process.execPath, "-e", script], { cwd: join(import.meta.dir, "../..") })
    return { out: r.stdout.toString(), code: r.exitCode }
}

const rethrowing = `process.on("uncaughtException", e => { throw e })
        process.on("unhandledRejection", e => { throw e })`
const stray = `setTimeout(() => { throw new Error("stray") }, 10)`

describe("process handlers of uncaught errors", () => {
    it("removes a re-throwing handler a library registered before the node's own", () => {
        const guarded = child(stray, true, rethrowing)
        expect(guarded.out).toContain("handled")
        expect(guarded.out).toContain("alive")
        expect(guarded.code).toBe(0)
        expect(child(stray, false, rethrowing).out).not.toContain("alive")
    })

    it("keeps a library loaded after the guard from re-throwing an uncaught error", () => {
        const body = `${rethrowing}
        ${stray}`
        const guarded = child(body, true)
        expect(guarded.out).toContain("handled")
        expect(guarded.out).toContain("alive")
        expect(guarded.code).toBe(0)

        const unguarded = child(body, false)
        expect(unguarded.out).not.toContain("alive")
        expect(unguarded.code).not.toBe(0)
    })

    it("keeps an unhandled rejection from ending the process once a library re-throws it", () => {
        const body = `${rethrowing}
        Promise.reject(new Error("stray rejection"))`
        expect(child(body, true).out).toContain("alive")
        expect(child(body, false).out).not.toContain("alive")
    })

    it("keeps the real PQC library's handler from ending the process", () => {
        const lib = `await import("superdilithium")`
        expect(child(stray, true, lib).out).toContain("alive")
        expect(child(stray, false, lib).out).not.toContain("alive")
    })
})
