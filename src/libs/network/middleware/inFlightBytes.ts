/** Bytes one caller and all callers together may have in flight. */
export interface InFlightLimits {
    perCaller: number
    total: number
}

/**
 * Request body bytes held by requests still being served, per caller and in
 * total. A request reserves its declared length before its body is read and
 * releases it once answered, so callers that open many requests at once,
 * from one address or many, cannot make the node buffer and parse more than
 * the bounds at any moment.
 */
export class InFlightBytes {
    private readonly byCaller = new Map<string, number>()
    private held = 0

    constructor(private readonly limits: InFlightLimits) {}

    /**
     * Reserves `bytes` for `caller`, or returns null when that would cross
     * either bound. The returned release is safe to call more than once.
     */
    reserve(caller: string, bytes: number): (() => void) | null {
        const callerHeld = this.byCaller.get(caller) ?? 0
        if (
            callerHeld + bytes > this.limits.perCaller ||
            this.held + bytes > this.limits.total
        ) {
            return null
        }
        this.byCaller.set(caller, callerHeld + bytes)
        this.held += bytes

        let released = false
        return () => {
            if (released) return
            released = true
            const left = (this.byCaller.get(caller) ?? 0) - bytes
            if (left > 0) this.byCaller.set(caller, left)
            else this.byCaller.delete(caller)
            this.held -= bytes
        }
    }

    /** Bytes reserved now, by everyone or by one caller. */
    inFlight(caller?: string): number {
        return caller === undefined ? this.held : this.byCaller.get(caller) ?? 0
    }
}
