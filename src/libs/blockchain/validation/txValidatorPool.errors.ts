/** The general lane of the signature worker pool holds its cap of requests. */
export class PoolBusyError extends Error {
    constructor() {
        super("signature worker pool is busy")
        this.name = "PoolBusyError"
    }
}
