/**
 * The node's policy for an uncaught error is to log it and keep serving.
 * The Emscripten builds of the post-quantum signature libraries register
 * their own process handlers when they load, and those re-throw (and turn
 * every unhandled rejection into a throw), which Node treats as fatal: any
 * stray error anywhere then stops the validator. Once the node's handlers
 * are installed they are the only ones, for handlers already registered and
 * for any a module adds later.
 */

type ErrorEvent = "uncaughtException" | "unhandledRejection"
const GUARDED: ReadonlySet<string> = new Set<ErrorEvent>(["uncaughtException", "unhandledRejection"])
type Register = (event: string | symbol, listener: (...args: any[]) => void) => NodeJS.Process

/** Keeps `owned` as the process's only handlers of uncaught errors. Returns the handlers it removed. */
export function keepOnlyOwnErrorHandlers(owned: ReadonlySet<(...args: any[]) => void>): number {
    let removed = 0
    for (const event of GUARDED) {
        for (const listener of process.listeners(event as ErrorEvent)) {
            if (owned.has(listener as (...args: any[]) => void)) continue
            process.removeListener(event as ErrorEvent, listener as (...args: any[]) => void)
            removed++
        }
    }
    const guard = (register: Register): Register =>
        function (this: NodeJS.Process, event, listener) {
            if (GUARDED.has(String(event)) && !owned.has(listener)) return this
            return register.call(this, event, listener)
        }
    process.on = guard(process.on as Register) as typeof process.on
    process.addListener = guard(process.addListener as Register) as typeof process.addListener
    process.prependListener = guard(process.prependListener as Register) as typeof process.prependListener
    process.once = guard(process.once as Register) as typeof process.once
    process.prependOnceListener = guard(process.prependOnceListener as Register) as typeof process.prependOnceListener
    return removed
}
