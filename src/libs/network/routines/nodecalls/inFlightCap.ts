import { RPCResponse } from "@kynesyslabs/demosdk/types"

// The shape finalityShared's refusal gives; importing it from there would
// load the chain modules into the handler registry's import cycle.
const BUSY: RPCResponse = {
    result: 503,
    response: { error: "busy", retryAfterSeconds: 1 },
    extra: { reason: "busy" },
    require_reply: false,
}

/**
 * A node-wide limit on replies of one kind being built at once. Anonymous
 * callers can ask for segments and proofs as often as the per-IP POST quota
 * allows, and each holds megabytes while it is built; past the limit a call
 * is answered 503 busy at once.
 */
export class InFlightCap {
    private running = 0

    constructor(readonly max: number) {}

    async run(work: () => Promise<RPCResponse>): Promise<RPCResponse> {
        if (this.running >= this.max) {
            return { ...BUSY }
        }
        this.running++
        try {
            return await work()
        } finally {
            this.running--
        }
    }
}

/** getBlockSegment: up to 8 MiB of block content each. */
export const segmentBuilds = new InFlightCap(4)
/** getTransactionProof: every result leaf of a block each. */
export const transactionProofBuilds = new InFlightCap(8)
