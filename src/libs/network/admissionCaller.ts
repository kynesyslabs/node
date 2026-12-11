import { AsyncLocalStorage } from "node:async_hooks"

/**
 * Who a transaction being admitted came from: the client address of the RPC
 * request (as the rate limiter resolves it), or the gossip peer that relayed
 * it. Node-local, for budgets that must not let one source take a check
 * every other source needs; never part of what validators agree on.
 */
export type AdmissionCaller = { kind: "client"; id: string } | { kind: "peer"; id: string }

const current = new AsyncLocalStorage<AdmissionCaller>()

export function withAdmissionCaller<T>(caller: AdmissionCaller, run: () => T): T {
    return current.run(caller, run)
}

/** The caller of the admission running now, or null outside a request or relay. */
export function admissionCaller(): AdmissionCaller | null {
    return current.getStore() ?? null
}
