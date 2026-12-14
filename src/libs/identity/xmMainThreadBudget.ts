import { AsyncLocalStorage } from "node:async_hooks"
import { PoolBusyError } from "@/libs/blockchain/validation/txValidatorPool.errors"

/**
 * Per-source cap on main-thread xm signature verifies (chains not in
 * WORKER_XM_CHAINS) during one Mempool.receive call: stops starting new
 * verifies once a source hits MAIN_THREAD_XM_VERIFY_MAX verifies or
 * MAIN_THREAD_XM_VERIFY_MAX_MS of verify time (checked between verifies).
 */
export const MAIN_THREAD_XM_VERIFY_MAX = 50
export const MAIN_THREAD_XM_VERIFY_MAX_MS = 100

type SourceBudget = { left: number; msLeft: number }
type XmContext = { budget: SourceBudget; deadlineAt?: number } | "rebuild"
const xmContext = new AsyncLocalStorage<XmContext>()
const mainThreadQueue = { tail: Promise.resolve() as Promise<unknown> }
const hasRoom = (b: SourceBudget) => b.left > 0 && b.msLeft > 0
const expired = (deadlineAt?: number) => deadlineAt !== undefined && performance.now() >= deadlineAt

/** True inside a rebuild Mempool.receive (voted/listed txs bypass XM budgets and lane caps). */
export function isXmRebuild(): boolean {
    return xmContext.getStore() === "rebuild"
}

/** Runs `checks` without XM main-thread or worker-lane budgets. */
export function withRebuildXmChecks<T>(checks: () => Promise<T>): Promise<T> {
    return xmContext.run("rebuild", checks)
}

/** Creates per-source main-thread xm verify budgets sharing the process-wide queue. */
export function createMainThreadXmBudgets() {
    const bySource = new Map<string, SourceBudget>()
    const bucket = (key: string) =>
        bySource.get(key) ??
        bySource.set(key, { left: MAIN_THREAD_XM_VERIFY_MAX, msLeft: MAIN_THREAD_XM_VERIFY_MAX_MS }).get(key)!
    return {
        run<T>(source: string | undefined, fn: () => Promise<T>, deadlineAt?: number): Promise<T> {
            return xmContext.run({ budget: bucket(source ?? ""), deadlineAt }, fn)
        },
    }
}

/** Runs `verify` serialized on the shared queue under the active merge budget, or directly outside one. */
export function verifyWithinMainThreadBudget(verify: () => Promise<boolean>): Promise<boolean> {
    const ctx = xmContext.getStore()
    if (!ctx || ctx === "rebuild") return verify()
    if (!hasRoom(ctx.budget) || expired(ctx.deadlineAt)) return Promise.reject(new PoolBusyError())
    const turn = mainThreadQueue.tail.then(async () => {
        if (!hasRoom(ctx.budget) || expired(ctx.deadlineAt)) throw new PoolBusyError()
        await new Promise(resolve => setImmediate(resolve))
        if (!hasRoom(ctx.budget) || expired(ctx.deadlineAt)) throw new PoolBusyError()
        ctx.budget.left--
        const start = performance.now()
        try {
            return await verify()
        } finally {
            ctx.budget.msLeft -= performance.now() - start
        }
    })
    mainThreadQueue.tail = turn.catch(() => undefined)
    return turn
}
