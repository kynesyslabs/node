import { AsyncLocalStorage } from "node:async_hooks"

import type { IdentityAdmissionMode } from "@/libs/blockchain/validation/identityAdmission"

/**
 * The deadline (performance.now()) of the identity admission running now.
 * Admission answers its caller at the deadline; work it started, such as a
 * proof fetch, reads this to end at the same time instead of keeping the
 * slot it holds until its own, longer timeout.
 */
const current = new AsyncLocalStorage<{ deadlineAt: number; mode?: IdentityAdmissionMode }>()

export function withAdmissionDeadline<T>(deadlineAt: number, run: () => T, mode?: IdentityAdmissionMode): T {
    return current.run({ deadlineAt, mode }, run)
}

/** Milliseconds left before the running admission's deadline, or undefined outside one. */
export function admissionTimeLeftMs(): number | undefined {
    const store = current.getStore()
    return store === undefined ? undefined : store.deadlineAt - performance.now()
}

/** The mode of the identity admission running now, or undefined outside one (the RPC confirm path). */
export function runningAdmissionMode(): IdentityAdmissionMode | undefined {
    return current.getStore()?.mode
}
