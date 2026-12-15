import { AsyncLocalStorage } from "node:async_hooks"

/**
 * The deadline (performance.now()) of the identity admission running now.
 * Admission answers its caller at the deadline; work it started, such as a
 * proof fetch, reads this to end at the same time instead of keeping the
 * slot it holds until its own, longer timeout.
 */
const current = new AsyncLocalStorage<number>()

export function withAdmissionDeadline<T>(deadlineAt: number, run: () => T): T {
    return current.run(deadlineAt, run)
}

/** Milliseconds left before the running admission's deadline, or undefined outside one. */
export function admissionTimeLeftMs(): number | undefined {
    const deadlineAt = current.getStore()
    return deadlineAt === undefined ? undefined : deadlineAt - performance.now()
}
